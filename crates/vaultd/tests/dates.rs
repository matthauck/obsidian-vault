//! What the server keeps of the dates of files (see "File dates" in
//! docs/PROTOCOL.md).

use axum::body::{to_bytes, Body};
use axum::http::Request;
use axum::Router;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tower::ServiceExt;
use vaultd::server::{router, AppState, ServerConfig};
use vaultd::store::Registry;
use vaultd::Vault;

struct Fixture {
    _tmp: tempfile::TempDir,
    vault: Vault,
    app: Router,
    token: String,
}

fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let vault = Vault::init(tmp.path().join("data")).unwrap();
    let mut reg = Registry::default();
    let token = reg.add("Mac").unwrap();
    reg.save(&vault.layout).unwrap();
    let app = router(AppState::new(vault.clone()), &ServerConfig::default());
    Fixture {
        _tmp: tmp,
        vault,
        app,
        token,
    }
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl Fixture {
    async fn call(&self, method: &str, uri: &str, body: impl Into<Body>) -> Value {
        let req = Request::builder()
            .method(method)
            .uri(format!("/api/v1/{uri}"))
            .header("authorization", format!("Bearer {}", self.token))
            .header("content-type", "application/json")
            .body(body.into())
            .unwrap();
        let resp = self.app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let body = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        assert!(status.is_success(), "{uri}: {status} {body:?}");
        serde_json::from_slice(&body).unwrap_or(Value::Null)
    }

    /// Pushes `text` with the other fields given in `change`.
    async fn push(&self, mut change: Value, text: &str) -> Value {
        let sha = hex::encode(Sha256::digest(text));
        self.call("PUT", &format!("upload/{sha}"), text.to_string())
            .await;
        change["sha256"] = json!(sha);
        change["size"] = json!(text.len());
        let body = json!({"protocol": 1, "changes": [change]}).to_string();
        self.call("POST", "push", body).await
    }

    async fn put(&self, path: &str, base: Option<&str>, text: &str, m: i64, c: i64) -> Value {
        self.push(
            json!({"op": "upsert", "path": path, "base": base, "mtime": m, "ctime": c}),
            text,
        )
        .await
    }

    /// (modified, created) as a device hears them.
    async fn dates(&self, path: &str) -> (Option<i64>, Option<i64>) {
        let all = self.call("GET", "changes", Body::empty()).await;
        let list = all["changes"].as_array().unwrap();
        let c = list.iter().find(|c| c["path"] == path).unwrap();
        (c["mtime"].as_i64(), c["ctime"].as_i64())
    }

    fn blob(&self, path: &str) -> String {
        self.vault.tree().unwrap()[path].oid.clone()
    }
}

#[tokio::test]
async fn dates_follow_edits_and_renames() {
    let f = fixture();
    f.put("a.md", None, "one\n", 2000, 1000).await;
    assert_eq!(f.dates("a.md").await, (Some(2000), Some(1000)));
    // The other device only knows when it downloaded the file.
    f.put("a.md", Some(&f.blob("a.md")), "two\n", 5000, 4000)
        .await;
    assert_eq!(f.dates("a.md").await, (Some(5000), Some(1000)));
    let base = f.blob("a.md");
    f.push(
        json!({"op": "rename", "from": "a.md", "path": "b.md", "base": base, "mtime": 5000, "ctime": 4500}),
        "two\n",
    )
    .await;
    assert_eq!(f.dates("b.md").await, (Some(5000), Some(1000)));
    // Another note under the old name is not that note.
    f.put("a.md", None, "new\n", 9000, 8000).await;
    assert_eq!(f.dates("a.md").await, (Some(9000), Some(8000)));
}

#[tokio::test]
async fn a_merge_is_new_and_a_conflict_copy_keeps_its_date() {
    let f = fixture();
    let start = now();
    f.put("n.md", None, "1\n\n2\n\n3\n", 2000, 1000).await;
    let base = f.blob("n.md");
    f.put("n.md", Some(&base), "1a\n\n2\n\n3\n", 3000, 1000)
        .await;
    f.put("n.md", Some(&base), "1\n\n2\n\n3b\n", 2500, 900)
        .await;
    let (m, c) = f.dates("n.md").await;
    assert!(m.unwrap() >= start && m.unwrap() <= now());
    assert_eq!(c, Some(900));

    f.put("p.png", None, "\u{0}one", 2000, 1000).await;
    let base = f.blob("p.png");
    f.put("p.png", Some(&base), "\u{0}two", 7000, 1000).await;
    let r = f.put("p.png", Some(&base), "\u{0}three", 6000, 1000).await;
    let copy = r["results"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["status"] == "conflict_copy")
        .unwrap()["path"]
        .as_str()
        .unwrap()
        .to_string();
    // The older of the two dates doesn't lose, and each stays with its version.
    assert_eq!(f.dates("p.png").await, (Some(7000), Some(1000)));
    assert_eq!(f.dates(&copy).await, (Some(6000), Some(1000)));
}

#[tokio::test]
async fn impossible_and_missing_dates_do_no_harm() {
    let f = fixture();
    let start = now();
    f.put("a.md", None, "a\n", start + 86_400_000, 0).await;
    let (m, c) = f.dates("a.md").await;
    assert!(m.unwrap() >= start && m.unwrap() <= now());
    assert_eq!(c, None);
    f.put("b.md", None, "b\n", i64::MIN, i64::MAX).await;
    // A device from before dates were sent.
    f.push(json!({"op": "upsert", "path": "c.md", "base": null}), "c\n")
        .await;
    for p in ["b.md", "c.md"] {
        let m = f.dates(p).await.0.unwrap();
        assert!(m >= start && m <= now(), "{p}: {m}");
    }
}

#[tokio::test]
async fn devices_fill_in_only_what_the_server_lacks() {
    let f = fixture();
    f.put("a.md", None, "a\n", 2000, 1000).await;
    f.put("b.md", None, "b\n", 2000, 1000).await;
    let send = |p: &str, blob: String| {
        json!({"files": [{"path": p, "blob": blob, "mtime": 7000, "ctime": 6000}]}).to_string()
    };
    f.call("POST", "dates", send("a.md", f.blob("a.md"))).await;
    assert_eq!(f.dates("a.md").await, (Some(2000), Some(1000)));

    std::fs::write(f.vault.layout.dates(), "{ damaged").unwrap();
    assert_eq!(f.dates("a.md").await, (None, None));
    f.call("POST", "dates", send("a.md", f.blob("a.md"))).await;
    assert_eq!(f.dates("a.md").await, (Some(7000), Some(6000)));
    // Not for another version, nor for a file that isn't there.
    f.call("POST", "dates", send("b.md", f.blob("a.md"))).await;
    f.call("POST", "dates", send("gone.md", f.blob("a.md")))
        .await;
    assert_eq!(f.dates("b.md").await, (None, None));
    let kept = std::fs::read_to_string(f.vault.layout.dates()).unwrap();
    assert!(!kept.contains("gone.md"));
}

#[tokio::test]
async fn an_edit_that_lands_on_another_name_keeps_the_creation_date() {
    let f = fixture();
    f.put("a.md", None, "one\n", 2000, 1000).await;
    let base = f.blob("a.md");
    f.push(
        json!({"op": "rename", "from": "a.md", "path": "b.md", "base": base}),
        "one\n",
    )
    .await;
    f.put("a.md", Some(&base), "one\ntwo\n", 9000, 8000).await;
    assert_eq!(f.dates("b.md").await, (Some(9000), Some(1000)));
    f.put("Trips/x.md", None, "x\n", 2000, 1000).await;
    let base = f.blob("Trips/x.md");
    f.put("trips/x.md", Some(&base), "x2\n", 9000, 8000).await;
    assert_eq!(f.dates("Trips/x.md").await, (Some(9000), Some(1000)));
}

#[tokio::test]
async fn nonsense_for_a_date_does_not_refuse_the_push() {
    let f = fixture();
    let start = now();
    for (i, odd) in [
        "1.5",
        "1e300",
        "\"x\"",
        "null",
        "99999999999999999999",
        "[]",
    ]
    .into_iter()
    .enumerate()
    {
        let p = format!("{i}.md");
        let odd: Value = serde_json::from_str(odd).unwrap();
        f.push(
            json!({"op": "upsert", "path": p, "base": null, "mtime": odd, "ctime": odd}),
            "a\n",
        )
        .await;
        let (m, c) = f.dates(&p).await;
        assert!(m.unwrap() >= start && c.is_none(), "{odd}");
    }
}

#[tokio::test]
async fn dates_that_cannot_be_read_for_a_moment_are_not_replaced() {
    let f = fixture();
    f.put("a.md", None, "a\n", 2000, 1000).await;
    let (path, away) = (
        f.vault.layout.dates(),
        f.vault.layout.dates().with_extension("x"),
    );
    // A folder can't be read as a file, whoever runs this.
    std::fs::rename(&path, &away).unwrap();
    std::fs::create_dir(&path).unwrap();
    f.put("b.md", None, "b\n", 2000, 1000).await;
    std::fs::remove_dir(&path).unwrap();
    std::fs::rename(&away, &path).unwrap();
    assert_eq!(f.dates("a.md").await, (Some(2000), Some(1000)));
    std::fs::write(&path, "{ damaged").unwrap();
    f.put("c.md", None, "c\n", 2000, 1000).await;
    assert!(path.with_extension("json.bad").exists());
}
