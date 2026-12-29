//! The HTTP API. See docs/PROTOCOL.md.

use crate::mirror;
use crate::store::{self, Registry};
use crate::vault::{Vault, VaultError};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Extension, Json, Router};
use futures_util::StreamExt;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;
use tokio::io::AsyncWriteExt;
use tokio::sync::Notify;
use tower_http::cors::{AllowOrigin, CorsLayer};
use vaultd_core::protocol::*;

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub cors_origins: Vec<String>,
    pub max_upload_bytes: usize,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            // Obsidian desktop, Obsidian mobile (iOS and Android).
            cors_origins: vec![
                "app://obsidian.md".into(),
                "capacitor://localhost".into(),
                "http://localhost".into(),
            ],
            max_upload_bytes: 512 * 1024 * 1024,
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub vault: Arc<Vault>,
    /// Signalled after every commit so the mirror task can push.
    pub committed: Arc<Notify>,
    /// Largest file accepted, in bytes (from [`ServerConfig`]).
    max_upload: u64,
    /// Whether a mirror is configured, so its failures are worth reporting.
    pub mirrored: bool,
    registry: Arc<Mutex<(Option<SystemTime>, Registry)>>,
}

impl AppState {
    pub fn new(vault: Vault) -> Self {
        Self {
            vault: Arc::new(vault),
            committed: Arc::new(Notify::new()),
            max_upload: ServerConfig::default().max_upload_bytes as u64,
            mirrored: false,
            registry: Default::default(),
        }
    }

    /// Looks a token up, re-reading devices.json when vaultctl changed it.
    fn device_for(&self, token: &str) -> anyhow::Result<Option<String>> {
        let path = self.vault.layout.devices_file();
        let mtime = std::fs::metadata(&path).and_then(|m| m.modified()).ok();
        let mut g = self.registry.lock().unwrap();
        if g.0 != mtime || mtime.is_none() {
            *g = (mtime, Registry::load(&self.vault.layout)?);
        }
        Ok(g.1.find_by_token(token).map(|d| d.name.clone()))
    }
}

#[derive(Clone)]
struct Device(String);

pub struct ApiError(StatusCode, &'static str, String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        if self.0.is_server_error() {
            tracing::error!(error = %self.2, "request failed");
        }
        (
            self.0,
            Json(ErrorBody {
                error: self.1.into(),
                message: self.2,
            }),
        )
            .into_response()
    }
}

impl From<VaultError> for ApiError {
    fn from(e: VaultError) -> Self {
        let msg = e.to_string();
        match e {
            VaultError::BadRequest(_) => ApiError(StatusCode::BAD_REQUEST, "bad_request", msg),
            VaultError::MissingUpload(_) => ApiError(StatusCode::CONFLICT, "missing_upload", msg),
            VaultError::Stopped(_) => ApiError(StatusCode::LOCKED, "stopped", msg),
            VaultError::Quarantined { .. } => ApiError(StatusCode::CONFLICT, "quarantined", msg),
            VaultError::Internal(e) => ApiError(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                format!("{e:#}"),
            ),
        }
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        VaultError::Internal(e).into()
    }
}

type ApiResult<T> = Result<T, ApiError>;

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, VaultError> + Send + 'static,
) -> ApiResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string()))?
        .map_err(ApiError::from)
}

pub fn router(mut state: AppState, cfg: &ServerConfig) -> Router {
    state.max_upload = cfg.max_upload_bytes as u64;
    let origins: Vec<HeaderValue> = cfg
        .cors_origins
        .iter()
        .filter_map(|o| o.parse().ok())
        .collect();
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_methods([Method::GET, Method::POST, Method::PUT, Method::OPTIONS])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE])
        .max_age(std::time::Duration::from_secs(3600));

    let api = Router::new()
        .route("/hello", get(hello))
        .route("/changes", get(changes))
        .route("/blob/{oid}", get(blob))
        .route("/lfs/{oid}", get(lfs))
        .route("/upload/{sha256}", put(upload))
        .route("/missing", post(missing))
        .route("/dates", post(dates))
        .route("/push", post(push))
        .route("/push/{id}", get(push_result))
        .layer(DefaultBodyLimit::max(cfg.max_upload_bytes))
        .route_layer(middleware::from_fn_with_state(state.clone(), auth));

    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .nest("/api/v1", api)
        .layer(cors)
        .with_state(state)
}

async fn auth(State(st): State<AppState>, mut req: Request, next: Next) -> Response {
    let token = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim)
        .unwrap_or("");
    let device = match st.device_for(token) {
        Ok(Some(d)) if !token.is_empty() => d,
        Ok(_) => {
            return ApiError(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "unknown device token".into(),
            )
            .into_response()
        }
        Err(e) => return ApiError::from(e).into_response(),
    };
    // A stopped device may only say hello (to learn why it is stopped).
    if req.uri().path() != "/hello" {
        if let Some(reason) = st.vault.stopped_reason(&device) {
            return ApiError::from(VaultError::Stopped(reason)).into_response();
        }
    }
    req.extensions_mut().insert(Device(device));
    let mut resp = next.run(req).await;
    resp.headers_mut()
        .entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    resp
}

async fn hello(
    State(st): State<AppState>,
    Extension(Device(device)): Extension<Device>,
) -> ApiResult<Json<Hello>> {
    let v = st.vault.clone();
    blocking(move || {
        v.touch_device(&device, false)?;
        let warning = if st.mirrored {
            mirror::overdue(&v)?
        } else {
            None
        };
        let warning = [warning, v.silent_devices(&device)?]
            .into_iter()
            .flatten()
            .reduce(|a, b| format!("{a}\n{b}"));
        Ok(Json(Hello {
            protocol: PROTOCOL_VERSION,
            server_version: env!("CARGO_PKG_VERSION").into(),
            server_id: v.server_id()?,
            head: v.head()?,
            stopped: v.stopped_reason(&device),
            reset: v.needs_reset(&device),
            max_upload_bytes: Some(st.max_upload),
            warning,
            device,
        }))
    })
    .await
}

#[derive(Deserialize)]
struct ChangesQuery {
    since: Option<String>,
}

async fn changes(
    State(st): State<AppState>,
    Extension(Device(device)): Extension<Device>,
    Query(q): Query<ChangesQuery>,
) -> ApiResult<Json<ChangesResponse>> {
    let v = st.vault.clone();
    blocking(move || {
        let since = q.since.filter(|s| !s.is_empty());
        let resp = v.changes(since.as_deref())?;
        // A device starting over asks for everything; that ends its reset.
        if since.is_none() {
            v.clear_reset(&device)?;
        }
        Ok(Json(resp))
    })
    .await
}

fn octets(bytes: Body) -> Response {
    Response::builder()
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(
            header::CACHE_CONTROL,
            "private, max-age=31536000, immutable",
        )
        .body(bytes)
        .unwrap()
}

async fn blob(State(st): State<AppState>, Path(oid): Path<String>) -> ApiResult<Response> {
    let v = st.vault.clone();
    match blocking(move || Ok(v.read_blob(&oid)?)).await? {
        Some(bytes) => Ok(octets(Body::from(bytes))),
        None => Err(ApiError(
            StatusCode::NOT_FOUND,
            "not_found",
            "no such blob".into(),
        )),
    }
}

async fn lfs(State(st): State<AppState>, Path(oid): Path<String>) -> ApiResult<Response> {
    let Some(path) = st.vault.lfs_object(&oid) else {
        return Err(ApiError(
            StatusCode::NOT_FOUND,
            "not_found",
            "no such LFS object".into(),
        ));
    };
    let file = tokio::fs::File::open(path)
        .await
        .map_err(anyhow::Error::from)?;
    let len = file.metadata().await.map_err(anyhow::Error::from)?.len();
    let mut resp = octets(Body::from_stream(tokio_util::io::ReaderStream::new(file)));
    resp.headers_mut()
        .insert(header::CONTENT_LENGTH, len.into());
    Ok(resp)
}

async fn upload(
    State(st): State<AppState>,
    Path(sha): Path<String>,
    body: Body,
) -> ApiResult<StatusCode> {
    if !store::is_sha256_hex(&sha) {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "upload path must be a lowercase sha256".into(),
        ));
    }
    let layout = &st.vault.layout;
    let dest = layout.upload(&sha);
    let tmp = layout
        .upload_tmp()
        .join(format!("{sha}.{}", hex::encode(rand::random::<[u8; 6]>())));
    let mut file = tokio::fs::File::create(&tmp)
        .await
        .map_err(anyhow::Error::from)?;
    let mut hasher = Sha256::new();
    let mut size = 0u64;
    let mut stream = body.into_data_stream();
    let result: ApiResult<()> = async {
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| {
                ApiError(
                    StatusCode::BAD_REQUEST,
                    "bad_request",
                    format!("upload interrupted: {e}"),
                )
            })?;
            size += chunk.len() as u64;
            // (DefaultBodyLimit doesn't cover a body read as a stream.)
            if size > st.max_upload {
                return Err(ApiError(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "too_large",
                    format!("larger than the server's limit of {} bytes", st.max_upload),
                ));
            }
            hasher.update(&chunk);
            file.write_all(&chunk).await.map_err(anyhow::Error::from)?;
        }
        file.sync_all().await.map_err(anyhow::Error::from)?;
        Ok(())
    }
    .await;
    if let Err(e) = result {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e);
    }
    let got = hex::encode(hasher.finalize());
    if got != sha {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!("content hashes to {got}, not {sha}"),
        ));
    }
    tokio::fs::rename(&tmp, &dest)
        .await
        .map_err(anyhow::Error::from)?;
    let dir = layout.uploads();
    blocking(move || Ok(store::sync_dir(&dir)?)).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn missing(
    State(st): State<AppState>,
    Json(req): Json<MissingRequest>,
) -> Json<MissingResponse> {
    Json(MissingResponse {
        missing: st.vault.missing_uploads(&req.sha256),
    })
}

async fn dates(
    State(st): State<AppState>,
    Json(req): Json<DatesRequest>,
) -> ApiResult<Json<serde_json::Value>> {
    let v = st.vault.clone();
    blocking(move || {
        v.fill_dates(&req.files)?;
        Ok(Json(serde_json::json!({})))
    })
    .await
}

async fn push(
    State(st): State<AppState>,
    Extension(Device(device)): Extension<Device>,
    Json(req): Json<PushRequest>,
) -> ApiResult<Json<PushResponse>> {
    let v = st.vault.clone();
    let before = v.head().map_err(ApiError::from)?;
    let resp = blocking(move || v.push(&device, &req)).await?;
    if resp.head != before {
        st.committed.notify_one();
    }
    Ok(Json(resp))
}

/// The outcome of a push whose response the device never got.
async fn push_result(
    State(st): State<AppState>,
    Extension(Device(device)): Extension<Device>,
    Path(id): Path<String>,
) -> ApiResult<Json<PushResponse>> {
    let v = st.vault.clone();
    match blocking(move || Ok(v.push_result(&device, &id)?)).await? {
        Some(r) => Ok(Json(r)),
        None => Err(ApiError(
            StatusCode::NOT_FOUND,
            "not_found",
            "no such push".into(),
        )),
    }
}
