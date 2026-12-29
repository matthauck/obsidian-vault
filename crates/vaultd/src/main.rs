use anyhow::{bail, Context, Result};
use clap::Parser;
use std::path::{Path, PathBuf};
use std::time::Duration;
use vaultd::mirror::{self, MirrorConfig};
use vaultd::server::{self, AppState, ServerConfig};
use vaultd::Vault;

/// Sync server that keeps an Obsidian vault in git.
#[derive(Parser, Debug)]
#[command(version)]
struct Args {
    /// Data directory (repo, uploads, device list).
    #[arg(long, env = "VAULTD_DATA", default_value = "/data")]
    data: PathBuf,
    /// Address to listen on. Keep it on your private network or VPN.
    #[arg(long, env = "VAULTD_LISTEN", default_value = "0.0.0.0:8384")]
    listen: String,
    /// Create the vault repo if the data directory is empty.
    #[arg(long, env = "VAULTD_INIT", default_value_t = true, action = clap::ArgAction::Set)]
    init: bool,
    /// Git remote to mirror main to, e.g. git@github.com:you/notes.git.
    #[arg(long, env = "VAULTD_MIRROR_REMOTE")]
    mirror_remote: Option<String>,
    /// SSH key for the mirror (a GitHub deploy key with write access).
    #[arg(long, env = "VAULTD_MIRROR_SSH_KEY")]
    mirror_ssh_key: Option<PathBuf>,
    /// Wait this long after a commit before mirroring, to batch edits.
    #[arg(long, env = "VAULTD_MIRROR_DELAY_SECS", default_value_t = 60)]
    mirror_delay_secs: u64,
    /// Allowed browser origins (comma separated). Defaults cover Obsidian.
    #[arg(long, env = "VAULTD_CORS_ORIGINS", value_delimiter = ',')]
    cors_origins: Vec<String>,
    /// Largest file accepted, in MB.
    #[arg(long, env = "VAULTD_MAX_UPLOAD_MB", default_value_t = 512)]
    max_upload_mb: usize,
    /// A push deleting more files than this is quarantined.
    #[arg(long, env = "VAULTD_MAX_DELETES", default_value_t = 20)]
    max_deletes: usize,
    /// ...as is one deleting more than this fraction of the vault.
    #[arg(long, env = "VAULTD_MAX_DELETE_FRACTION", default_value_t = 0.05)]
    max_delete_fraction: f64,
    /// A push emptying more notes than this is quarantined.
    #[arg(long, env = "VAULTD_MAX_EMPTIED", default_value_t = 2)]
    max_emptied: usize,
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "vaultd=info,tower_http=warn".into()),
        )
        .init();
    let args = Args::parse();
    check_writable(&args.data)?;

    let mut vault = if !Vault::is_initialized(&args.data) && args.init {
        tracing::info!(data = %args.data.display(), "creating a new vault repo");
        Vault::init(&args.data)?
    } else {
        Vault::open(&args.data)?
    };
    vault.guard.max_deletes = args.max_deletes;
    vault.guard.max_delete_fraction = args.max_delete_fraction;
    vault.guard.max_emptied = args.max_emptied;

    {
        let _lock = vault.lock()?;
        let n = vault.git.clear_stale_locks()?;
        if n > 0 {
            tracing::warn!(n, "removed lock files left by an interrupted git");
        }
    }

    let mut cfg = ServerConfig {
        max_upload_bytes: args.max_upload_mb * 1024 * 1024,
        ..Default::default()
    };
    if !args.cors_origins.is_empty() {
        cfg.cors_origins = args.cors_origins.clone();
    }
    let mut state = AppState::new(vault);
    state.mirrored = args.mirror_remote.is_some();
    tokio::spawn(housekeeping(state.clone()));

    if let Some(remote) = args.mirror_remote.clone() {
        let mcfg = MirrorConfig {
            remote,
            ssh_key: args.mirror_ssh_key.clone(),
        };
        tokio::spawn(mirror_loop(
            state.clone(),
            mcfg,
            Duration::from_secs(args.mirror_delay_secs),
        ));
    }

    let listener = tokio::net::TcpListener::bind(&args.listen).await?;
    let addr = listener.local_addr()?;
    // Tests read this line to find the port.
    println!("vaultd listening on {addr}");
    tracing::info!(%addr, data = %args.data.display(), "vaultd started");
    axum::serve(listener, server::router(state, &cfg))
        .with_graceful_shutdown(stop_signal())
        .await?;
    Ok(())
}

/// Says what to do if the data folder belongs to someone else, such as root
/// from when the image still ran as root.
fn check_writable(data: &Path) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    std::fs::create_dir_all(data).with_context(|| format!("creating {}", data.display()))?;
    let probe = tempfile::NamedTempFile::new_in(data);
    if let Err(e) = &probe {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            let owner = std::fs::metadata(data)?.uid();
            bail!(
                "can't write to {}: it belongs to user id {owner}. In Docker, vaultd runs as \
                 user id 10001: run `chown -R 10001:10001` on the data folder (docs/INSTALL.md)",
                data.display()
            );
        }
    }
    probe.with_context(|| format!("writing to {}", data.display()))?;
    Ok(())
}

/// Ctrl-C, or the SIGTERM that `docker stop` sends. As a container's first
/// process, vaultd would otherwise ignore SIGTERM and be killed mid-request.
async fn stop_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
    tracing::info!("stopping");
}

/// At startup and daily: drop stale uploads and pack the repo.
async fn housekeeping(state: AppState) {
    loop {
        let v = state.vault.clone();
        let _ = tokio::task::spawn_blocking(move || {
            match v.prune_uploads(Duration::from_secs(7 * 24 * 3600)) {
                Ok(n) if n > 0 => tracing::info!(n, "removed stale uploads"),
                Ok(_) => {}
                Err(e) => tracing::warn!(error = %e, "could not prune uploads"),
            }
            if let Err(e) = v.git.maintain() {
                tracing::warn!(error = %e, "could not pack the repo");
            }
        })
        .await;
        tokio::time::sleep(Duration::from_secs(24 * 3600)).await;
    }
}

/// Mirrors after commits settle, and retries every 10 minutes after a failure.
async fn mirror_loop(state: AppState, cfg: MirrorConfig, delay: Duration) {
    let mut pending = true; // mirror once at startup
    loop {
        while !pending {
            // Look now and then too: vaultctl's commits don't signal us.
            tokio::select! {
                _ = state.committed.notified() => pending = true,
                _ = tokio::time::sleep(Duration::from_secs(300)) => {
                    pending = mirror::behind(&state.vault).unwrap_or(true);
                }
            }
        }
        tokio::time::sleep(delay).await;
        let (v, c) = (state.vault.clone(), cfg.clone());
        let ok = match tokio::task::spawn_blocking(move || mirror::push(&v, &c)).await {
            Ok(Ok(())) => {
                tracing::info!("mirrored to {}", cfg.remote);
                true
            }
            Ok(Err(e)) => {
                tracing::warn!(error = %e, "mirror push failed");
                false
            }
            Err(e) => {
                tracing::warn!(error = %e, "mirror task panicked");
                false
            }
        };
        pending = !ok;
        if !ok {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(600)) => {}
                _ = state.committed.notified() => {}
            }
        }
    }
}
