//! End-to-end tests of the HTTP API against a real git repo in a temp dir.
//! One test per row of the conflict table in docs/PROTOCOL.md, plus guards,
//! LFS, auth and the mirror.

use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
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
    phone: String,
    mac: String,
}

fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let vault = Vault::init(tmp.path().join("data")).unwrap();
    let mut reg = Registry::default();
    let phone = reg.add("iPhone").unwrap();
    let mac = reg.add("laptop").unwrap();
    reg.save(&vault.layout).unwrap();
    let app = router(AppState::new(vault.clone()), &ServerConfig::default());
    Fixture {
        _tmp: tmp,
        vault,
        app,
        phone,
        mac,
    }
}

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

impl Fixture {
    async fn call(
        &self,
        token: &str,
        method: &str,
        uri: &str,
        body: Body,
    ) -> (StatusCode, Vec<u8>) {
        let req = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(body)
            .unwrap();
        let resp = self.app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        (
            status,
            to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap()
                .to_vec(),
        )
    }

    async fn json(&self, token: &str, method: &str, uri: &str, body: Value) -> (StatusCode, Value) {
        let (s, b) = self
            .call(token, method, uri, Body::from(body.to_string()))
            .await;
        (s, serde_json::from_slice(&b).unwrap_or(Value::Null))
    }

    async fn upload(&self, token: &str, bytes: &[u8]) -> String {
        let h = sha(bytes);
        let (s, b) = self
            .call(
                token,
                "PUT",
                &format!("/api/v1/upload/{h}"),
                Body::from(bytes.to_vec()),
            )
            .await;
        assert_eq!(s, StatusCode::NO_CONTENT, "{}", String::from_utf8_lossy(&b));
        h
    }

    async fn changes(&self, token: &str, since: Option<&str>) -> Value {
        let uri = match since {
            Some(s) => format!("/api/v1/changes?since={s}"),
            None => "/api/v1/changes".into(),
        };
        let (s, v) = self.json(token, "GET", &uri, Value::Null).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        v
    }

    async fn push(&self, token: &str, changes: Value) -> (StatusCode, Value) {
        self.json(
            token,
            "POST",
            "/api/v1/push",
            json!({"protocol": 1, "changes": changes}),
        )
        .await
    }

    /// Uploads and pushes one file; returns the response.
    async fn put(&self, token: &str, path: &str, base: Option<&str>, bytes: &[u8]) -> Value {
        let h = self.upload(token, bytes).await;
        let (s, v) = self
            .push(
                token,
                json!([{"op":"upsert","path":path,"base":base,"sha256":h,"size":bytes.len()}]),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{v}");
        v
    }

    async fn content(&self, path: &str) -> Option<Vec<u8>> {
        let tree = self.vault.tree().unwrap();
        let e = tree.get(path)?;
        match self.vault.lfs_ref(path, &e.oid).unwrap() {
            Some(r) => Some(std::fs::read(self.vault.lfs_object(&r.oid).unwrap()).unwrap()),
            None => Some(self.vault.git.cat_blob(&e.oid).unwrap()),
        }
    }

    fn blob(&self, path: &str) -> String {
        self.vault.tree().unwrap()[path].oid.clone()
    }

    fn paths(&self) -> Vec<String> {
        self.vault.tree().unwrap().keys().cloned().collect()
    }
}

fn result<'a>(resp: &'a Value, path: &str) -> &'a Value {
    resp["results"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["path"] == path)
        .unwrap_or_else(|| panic!("no result for {path} in {resp}"))
}

#[tokio::test]
async fn hello_and_auth() {
    let f = fixture();
    let (s, v) = f.json(&f.phone, "GET", "/api/v1/hello", Value::Null).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["device"], "iPhone");
    assert_eq!(v["protocol"], 1);
    assert_eq!(v["reset"], false);
    let (s, v) = f.json("nope", "GET", "/api/v1/hello", Value::Null).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    assert_eq!(v["error"], "unauthorized");
    let (s, _) = f.json("", "GET", "/api/v1/changes", Value::Null).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn new_file_reaches_other_device() {
    let f = fixture();
    let start = f.changes(&f.mac, None).await;
    assert_eq!(
        start["changes"].as_array().unwrap().len(),
        0,
        ".gitattributes stays server-side"
    );
    let head0 = start["head"].as_str().unwrap().to_string();

    let r = f.put(&f.phone, "Inbox/Idea.md", None, b"# Idea\n").await;
    assert_eq!(result(&r, "Inbox/Idea.md")["status"], "applied");
    assert_eq!(result(&r, "Inbox/Idea.md")["accepted"], true);

    let c = f.changes(&f.mac, Some(&head0)).await;
    assert_eq!(c["full"], false);
    let ch = &c["changes"][0];
    assert_eq!(ch["op"], "upsert");
    assert_eq!(ch["path"], "Inbox/Idea.md");
    assert_eq!(ch["size"], 7);
    let (s, body) = f
        .call(
            &f.mac,
            "GET",
            &format!("/api/v1/blob/{}", ch["blob"].as_str().unwrap()),
            Body::empty(),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(body, b"# Idea\n");

    // The commit is authored by the device.
    let log = f.vault.git.log_line("main").unwrap();
    assert!(log.contains("iPhone: 1 added"), "{log}");
}

#[tokio::test]
async fn same_note_different_parts_merges() {
    let f = fixture();
    f.put(&f.phone, "n.md", None, b"one\ntwo\nthree\nfour\nfive\n")
        .await;
    let base = f.blob("n.md");
    f.put(
        &f.phone,
        "n.md",
        Some(&base),
        b"ONE\ntwo\nthree\nfour\nfive\n",
    )
    .await;
    let r = f
        .put(
            &f.mac,
            "n.md",
            Some(&base),
            b"one\ntwo\nthree\nfour\nFIVE\n",
        )
        .await;
    let res = result(&r, "n.md");
    assert_eq!(res["status"], "merged");
    assert_eq!(res["accepted"], false);
    assert_eq!(
        f.content("n.md").await.unwrap(),
        b"ONE\ntwo\nthree\nfour\nFIVE\n"
    );
    assert_eq!(f.paths(), vec!["n.md"]);
}

#[tokio::test]
async fn same_lines_in_a_note_get_conflict_markers() {
    let f = fixture();
    f.put(
        &f.phone,
        "Daily/today.md",
        None,
        b"# Today\n\nplan\n\nend\n",
    )
    .await;
    let base = f.blob("Daily/today.md");
    f.put(
        &f.phone,
        "Daily/today.md",
        Some(&base),
        b"# Today\n\nplan from phone\n\nend\n",
    )
    .await;
    let r = f
        .put(
            &f.mac,
            "Daily/today.md",
            Some(&base),
            b"# Today\n\nplan from mac\n\nend\n",
        )
        .await;
    let res = result(&r, "Daily/today.md");
    assert_eq!(res["status"], "marked");
    assert_eq!(res["accepted"], false);
    // Only the clashing lines are marked, labelled with each device; no copy.
    assert_eq!(
        String::from_utf8(f.content("Daily/today.md").await.unwrap()).unwrap(),
        "# Today\n\n<<<<<<< iPhone\nplan from phone\n=======\nplan from mac\n>>>>>>> laptop\n\nend\n"
    );
    assert_eq!(f.paths(), vec!["Daily/today.md"]);
    assert!(f
        .vault
        .git
        .log_line("main")
        .unwrap()
        .contains("1 conflicts marked"));
}

#[tokio::test]
async fn same_device_label_is_told_apart() {
    let f = fixture();
    f.put(&f.phone, "a.md", None, b"x\n").await;
    let base = f.blob("a.md");
    f.put(&f.phone, "a.md", Some(&base), b"y\n").await;
    // The same device pushing from a stale base (e.g. a restored state).
    f.put(&f.phone, "a.md", Some(&base), b"z\n").await;
    let text = String::from_utf8(f.content("a.md").await.unwrap()).unwrap();
    assert!(
        text.contains("<<<<<<< iPhone (earlier)") && text.contains(">>>>>>> iPhone"),
        "{text}"
    );
}

#[tokio::test]
async fn settings_files_get_a_conflict_copy_not_markers() {
    let f = fixture();
    f.put(&f.phone, ".obsidian/app.json", None, b"{\"a\": 1}\n")
        .await;
    let base = f.blob(".obsidian/app.json");
    f.put(&f.phone, ".obsidian/app.json", Some(&base), b"{\"a\": 2}\n")
        .await;
    let r = f
        .put(&f.mac, ".obsidian/app.json", Some(&base), b"{\"a\": 3}\n")
        .await;
    assert_eq!(result(&r, ".obsidian/app.json")["status"], "conflict");
    // First to the server keeps the path; the other is beside it.
    assert_eq!(
        f.content(".obsidian/app.json").await.unwrap(),
        b"{\"a\": 2}\n"
    );
    let copy = r["results"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["status"] == "conflict_copy")
        .unwrap();
    let cp = copy["path"].as_str().unwrap();
    assert!(
        cp.starts_with(".obsidian/app (conflict laptop ") && cp.ends_with(").json"),
        "{cp}"
    );
    assert_eq!(f.content(cp).await.unwrap(), b"{\"a\": 3}\n");
}

#[tokio::test]
async fn both_create_same_path() {
    let f = fixture();
    f.put(&f.phone, "x.md", None, b"phone\n").await;
    let r = f.put(&f.mac, "x.md", None, b"mac\n").await;
    assert_eq!(result(&r, "x.md")["status"], "marked");
    assert_eq!(
        f.content("x.md").await.unwrap(),
        b"<<<<<<< iPhone\nphone\n=======\nmac\n>>>>>>> laptop\n"
    );
    // Same new file on both: nothing to do.
    f.put(&f.phone, "y.md", None, b"same\n").await;
    let r = f.put(&f.mac, "y.md", None, b"same\n").await;
    assert_eq!(result(&r, "y.md")["status"], "unchanged");
    assert_eq!(result(&r, "y.md")["accepted"], true);
}

#[tokio::test]
async fn edit_beats_delete_both_ways() {
    let f = fixture();
    f.put(&f.phone, "a.md", None, b"v1\n").await;
    let base = f.blob("a.md");

    // Phone edits first, then the Mac deletes from the old base: edit stays.
    f.put(&f.phone, "a.md", Some(&base), b"v2\n").await;
    let (_, r) = f
        .push(&f.mac, json!([{"op":"delete","path":"a.md","base":base}]))
        .await;
    let res = result(&r, "a.md");
    assert_eq!(res["status"], "kept");
    assert_eq!(res["accepted"], false);
    assert_eq!(f.content("a.md").await.unwrap(), b"v2\n");

    // Mac deletes first, then the phone edits from the old base: edit comes back.
    let base2 = f.blob("a.md");
    let (_, r) = f
        .push(&f.mac, json!([{"op":"delete","path":"a.md","base":base2}]))
        .await;
    assert_eq!(result(&r, "a.md")["status"], "applied");
    assert!(f.content("a.md").await.is_none());
    let r = f.put(&f.phone, "a.md", Some(&base2), b"v3\n").await;
    assert_eq!(result(&r, "a.md")["status"], "applied");
    assert_eq!(f.content("a.md").await.unwrap(), b"v3\n");
}

#[tokio::test]
async fn edit_follows_a_rename() {
    let f = fixture();
    f.put(&f.phone, "old.md", None, b"title\n\nbody\n\nend\n")
        .await;
    let base = f.blob("old.md");
    // Phone edits the old name.
    f.put(
        &f.phone,
        "old.md",
        Some(&base),
        b"title\n\nbody edited on phone\n\nend\n",
    )
    .await;
    // Mac renames it (and adds a line) without having seen that edit.
    let new = b"title\n\nbody\n\nend\nadded on mac\n";
    let h = f.upload(&f.mac, new).await;
    let (s, r) = f
        .push(&f.mac, json!([{"op":"rename","from":"old.md","path":"Archive/new.md","base":base,"sha256":h,"size":new.len()}]))
        .await;
    assert_eq!(s, StatusCode::OK, "{r}");
    assert_eq!(result(&r, "old.md")["blob"], Value::Null);
    assert_eq!(result(&r, "Archive/new.md")["status"], "merged");
    assert_eq!(f.paths(), vec!["Archive/new.md"]);
    assert_eq!(
        f.content("Archive/new.md").await.unwrap(),
        b"title\n\nbody edited on phone\n\nend\nadded on mac\n"
    );
}

#[tokio::test]
async fn plain_rename_is_a_move() {
    let f = fixture();
    f.put(&f.phone, "a.md", None, b"x\n").await;
    let base = f.blob("a.md");
    let h = f.upload(&f.phone, b"x\n").await;
    let (_, r) = f
        .push(
            &f.phone,
            json!([{"op":"rename","from":"a.md","path":"b.md","base":base,"sha256":h,"size":2}]),
        )
        .await;
    assert_eq!(result(&r, "b.md")["status"], "applied");
    assert_eq!(result(&r, "b.md")["accepted"], true);
    assert_eq!(f.paths(), vec!["b.md"]);
    assert!(f.vault.git.log_line("main").unwrap().contains("1 renamed"));
}

#[tokio::test]
async fn attachments_go_to_lfs_and_conflict_as_copies() {
    let f = fixture();
    let img1: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
    let r = f.put(&f.phone, "Attachments/IMG_1.HEIC", None, &img1).await;
    let res = result(&r, "Attachments/IMG_1.HEIC");
    assert_eq!(res["lfs"]["oid"], sha(&img1));
    assert_eq!(res["lfs"]["size"], img1.len());
    // Stored as a pointer in git.
    let pointer = f
        .vault
        .git
        .cat_blob(&f.blob("Attachments/IMG_1.HEIC"))
        .unwrap();
    assert!(
        String::from_utf8_lossy(&pointer).starts_with("version https://git-lfs.github.com/spec/v1")
    );
    // Listed with its LFS ref and real size, downloadable through /lfs.
    let c = f.changes(&f.mac, None).await;
    let ch = &c["changes"][0];
    assert_eq!(ch["size"], img1.len());
    let (s, body) = f
        .call(
            &f.mac,
            "GET",
            &format!("/api/v1/lfs/{}", sha(&img1)),
            Body::empty(),
        )
        .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(body, img1);

    // Both change it: the first stays, the second is a copy. No merge.
    let base = f.blob("Attachments/IMG_1.HEIC");
    let mut img2 = img1.clone();
    img2[0] = 7;
    let mut img3 = img1.clone();
    img3[1] = 9;
    f.put(&f.phone, "Attachments/IMG_1.HEIC", Some(&base), &img2)
        .await;
    let r = f
        .put(&f.mac, "Attachments/IMG_1.HEIC", Some(&base), &img3)
        .await;
    assert_eq!(result(&r, "Attachments/IMG_1.HEIC")["status"], "conflict");
    assert_eq!(f.content("Attachments/IMG_1.HEIC").await.unwrap(), img2);
    let copy = r["results"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["status"] == "conflict_copy")
        .unwrap();
    assert!(copy["path"].as_str().unwrap().ends_with(").HEIC"));
    assert_eq!(
        f.content(copy["path"].as_str().unwrap()).await.unwrap(),
        img3
    );
    assert!(f.vault.check().unwrap().is_empty());
}

#[tokio::test]
async fn binary_without_lfs_extension_is_not_merged() {
    let f = fixture();
    f.put(&f.phone, "data.bin", None, b"\0\x01\x02").await;
    let base = f.blob("data.bin");
    f.put(&f.phone, "data.bin", Some(&base), b"\0\x01\x03")
        .await;
    let r = f.put(&f.mac, "data.bin", Some(&base), b"\0\x01\x04").await;
    assert_eq!(result(&r, "data.bin")["status"], "conflict");
}

#[tokio::test]
async fn mass_delete_is_quarantined_then_rejected() {
    let f = fixture();
    let mut changes = vec![];
    for i in 0..30 {
        let body = format!("note {i}\n");
        let h = f.upload(&f.phone, body.as_bytes()).await;
        changes.push(json!({"op":"upsert","path":format!("n{i:02}.md"),"base":null,"sha256":h,"size":body.len()}));
    }
    let (s, _) = f.push(&f.phone, json!(changes)).await;
    assert_eq!(s, StatusCode::OK);
    let head = f.vault.head().unwrap();

    let deletes: Vec<Value> = f
        .vault
        .tree()
        .unwrap()
        .iter()
        .take(25)
        .map(|(p, e)| json!({"op":"delete","path":p,"base":e.oid}))
        .collect();
    let (s, v) = f.push(&f.mac, json!(deletes)).await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"], "quarantined");
    assert_eq!(f.vault.head().unwrap(), head, "main did not move");
    assert_eq!(f.paths().len(), 30);

    // The Mac is stopped: hello explains, everything else is refused.
    let (s, h) = f.json(&f.mac, "GET", "/api/v1/hello", Value::Null).await;
    assert_eq!(s, StatusCode::OK);
    assert!(h["stopped"].as_str().unwrap().contains("delete 25 of 30"));
    let (s, v) = f.json(&f.mac, "GET", "/api/v1/changes", Value::Null).await;
    assert_eq!(s, StatusCode::LOCKED);
    assert_eq!(v["error"], "stopped");
    // Other devices carry on.
    assert_eq!(
        f.json(&f.phone, "GET", "/api/v1/changes", Value::Null)
            .await
            .0,
        StatusCode::OK
    );

    let q = f.vault.quarantined().unwrap();
    assert_eq!(q.len(), 1);
    assert!(f.vault.git.resolve(&q[0].refname()).unwrap().is_some());
    f.vault.reject_quarantine(&q[0].id).unwrap();
    assert!(f.vault.quarantined().unwrap().is_empty());
    let (_, h) = f.json(&f.mac, "GET", "/api/v1/hello", Value::Null).await;
    assert_eq!(h["stopped"], Value::Null);
    assert_eq!(h["reset"], true);
    // A full listing ends the reset.
    let c = f.changes(&f.mac, None).await;
    assert_eq!(c["changes"].as_array().unwrap().len(), 30);
    let (_, h) = f.json(&f.mac, "GET", "/api/v1/hello", Value::Null).await;
    assert_eq!(h["reset"], false);
    assert!(f
        .vault
        .git
        .resolve(&format!("refs/rejected/{}", q[0].id))
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn quarantine_accept_applies_it() {
    let f = fixture();
    for i in 0..22 {
        f.put(
            &f.phone,
            &format!("n{i}.md"),
            None,
            format!("{i}\n").as_bytes(),
        )
        .await;
    }
    let deletes: Vec<Value> = f
        .vault
        .tree()
        .unwrap()
        .iter()
        .map(|(p, e)| json!({"op":"delete","path":p,"base":e.oid}))
        .collect();
    let (s, _) = f.push(&f.phone, json!(deletes)).await;
    assert_eq!(s, StatusCode::CONFLICT);
    let id = f.vault.quarantined().unwrap()[0].id.clone();
    f.vault.accept_quarantine(&id).unwrap();
    assert!(f.paths().is_empty());
    assert!(f.vault.stopped_reason("iPhone").is_none());
}

#[tokio::test]
async fn emptying_several_notes_is_quarantined() {
    let f = fixture();
    let empty = f.upload(&f.phone, b"").await;
    let mut changes = vec![];
    for p in ["a.md", "b.md", "c.md"] {
        f.put(&f.phone, p, None, format!("words in {p}\n").as_bytes())
            .await;
        changes.push(json!({"op":"upsert","path":p,"base":f.blob(p),"sha256":empty,"size":0}));
    }
    f.upload(&f.phone, b"").await;
    let (s, v) = f.push(&f.phone, json!(changes)).await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert!(v["message"].as_str().unwrap().contains("empty notes"));
    // Clearing one note is an ordinary edit, and so is an empty new note.
    let base = f.blob("a.md");
    let r = f.put(&f.mac, "a.md", Some(&base), b"").await;
    assert_eq!(result(&r, "a.md")["status"], "applied");
    let r = f.put(&f.mac, "blank.md", None, b"").await;
    assert_eq!(result(&r, "blank.md")["status"], "applied");
    // A blank note from a device that knows no base never wins.
    let r = f.put(&f.mac, "b.md", None, b"\n").await;
    assert_eq!(result(&r, "b.md")["accepted"], false);
    assert_eq!(f.content("b.md").await.unwrap(), b"words in b.md\n");
}

#[tokio::test]
async fn a_push_can_be_asked_for_again() {
    let f = fixture();
    let h = f.upload(&f.phone, b"hi\n").await;
    let req = json!({"protocol": 1, "id": "abc", "changes":
        [{"op":"upsert","path":"a.md","base":null,"sha256":h,"size":3}]});
    let (s, first) = f.json(&f.phone, "POST", "/api/v1/push", req.clone()).await;
    assert_eq!(s, StatusCode::OK, "{first}");
    let get = |tok: String, id: &'static str| {
        let f = &f;
        async move {
            f.json(&tok, "GET", &format!("/api/v1/push/{id}"), json!(null))
                .await
        }
    };
    assert_eq!(
        get(f.phone.clone(), "abc").await,
        (StatusCode::OK, first.clone())
    );
    assert_eq!(get(f.phone.clone(), "other").await.0, StatusCode::NOT_FOUND);
    // Another device's pushes are not its business.
    assert_eq!(get(f.mac.clone(), "abc").await.0, StatusCode::NOT_FOUND);
    // Sent twice, applied once (the upload is gone by now).
    let (s, again) = f.json(&f.phone, "POST", "/api/v1/push", req).await;
    assert_eq!((s, again), (StatusCode::OK, first));
}

#[test]
fn fuller_version_rules() {
    use vaultd::vault::fuller_version;
    let v = |a: &[u8], b: &[u8]| fuller_version(a, b);
    assert_eq!(v(b"a\nb\n", b"a\nx\nb\n").unwrap(), b"a\nx\nb\n");
    assert_eq!(v(b"a\nx\nb\n", b"a\nb").unwrap(), b"a\nx\nb\n");
    assert_eq!(v(b"text\n", b"").unwrap(), b"text\n");
    assert_eq!(v(b"", b"text\n").unwrap(), b"text\n");
    assert!(v(b"a\nb\n", b"b\na\n").is_none());
    assert!(v(b"a\n", b"b\n").is_none());
}

#[test]
fn cat_blobs_and_maintenance_keep_every_object() {
    let f = fixture();
    let git = &f.vault.git;
    let bodies: [&[u8]; 4] = [b"one\n", b"", b"no newline", b"\n\nblob 3\n\0x"];
    let oids: Vec<String> = bodies.iter().map(|b| git.hash_bytes(b).unwrap()).collect();
    let refs: Vec<&str> = oids.iter().map(String::as_str).collect();
    // Unreachable objects survive (gc.auto=1 forces packing).
    git.config_set("gc.auto", "1").unwrap();
    git.maintain().unwrap();
    assert_eq!(git.cat_blobs(&refs).unwrap(), bodies);
}

#[tokio::test]
async fn a_failing_mirror_is_reported() {
    use vaultd::mirror::{behind, overdue, push, MirrorConfig};
    let f = fixture();
    assert!(overdue(&f.vault).unwrap().is_none());
    let bad = MirrorConfig {
        remote: "/nonexistent/repo.git".into(),
        ssh_key: None,
    };
    assert!(push(&f.vault, &bad).is_err());
    assert!(overdue(&f.vault).unwrap().unwrap().contains("never"));
    assert!(behind(&f.vault).unwrap());
}

#[tokio::test]
async fn upload_rules() {
    let f = fixture();
    let (s, _) = f
        .call(
            &f.phone,
            "PUT",
            &format!("/api/v1/upload/{}", sha(b"x")),
            Body::from("y"),
        )
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = f
        .call(&f.phone, "PUT", "/api/v1/upload/..%2Fetc", Body::from("y"))
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (_, v) = f
        .json(
            &f.phone,
            "POST",
            "/api/v1/missing",
            json!({"sha256": [sha(b"abc")]}),
        )
        .await;
    assert_eq!(v["missing"][0], sha(b"abc"));
    f.upload(&f.phone, b"abc").await;
    let (_, v) = f
        .json(
            &f.phone,
            "POST",
            "/api/v1/missing",
            json!({"sha256": [sha(b"abc")]}),
        )
        .await;
    assert_eq!(v["missing"].as_array().unwrap().len(), 0);
    // The size limit holds for streamed bodies.
    let small = ServerConfig {
        max_upload_bytes: 10,
        ..Default::default()
    };
    let app = router(AppState::new(f.vault.clone()), &small);
    let resp = app
        .oneshot(
            Request::builder()
                .method("PUT")
                .uri(format!("/api/v1/upload/{}", sha(b"eleven byte")))
                .header("authorization", format!("Bearer {}", f.phone))
                .body(Body::from("eleven byte"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    // Push without upload.
    let (s, v) = f
        .push(
            &f.phone,
            json!([{"op":"upsert","path":"a.md","base":null,"sha256":sha(b"zzz"),"size":3}]),
        )
        .await;
    assert_eq!(s, StatusCode::CONFLICT);
    assert_eq!(v["error"], "missing_upload");
    // Bad paths.
    for p in ["../x.md", ".git/config", ".gitattributes", "/abs.md"] {
        let (s, _) = f
            .push(
                &f.phone,
                json!([{"op":"upsert","path":p,"base":null,"sha256":sha(b"abc"),"size":3}]),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{p}");
    }
    // Wrong protocol.
    let (s, _) = f
        .json(
            &f.phone,
            "POST",
            "/api/v1/push",
            json!({"protocol": 99, "changes": []}),
        )
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn unknown_since_gives_a_full_listing() {
    let f = fixture();
    f.put(&f.phone, "a.md", None, b"a\n").await;
    let c = f.changes(&f.mac, Some(&"0".repeat(40))).await;
    assert_eq!(c["full"], true);
    assert_eq!(c["changes"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn cors_allows_obsidian_origins() {
    let f = fixture();
    let req = Request::builder()
        .method("OPTIONS")
        .uri("/api/v1/blob/abc")
        .header("origin", "capacitor://localhost")
        .header("access-control-request-method", "GET")
        .header("access-control-request-headers", "authorization")
        .body(Body::empty())
        .unwrap();
    let resp = f.app.clone().oneshot(req).await.unwrap();
    assert_eq!(
        resp.headers()["access-control-allow-origin"],
        "capacitor://localhost"
    );
    let req = Request::builder()
        .method("OPTIONS")
        .uri("/api/v1/blob/abc")
        .header("origin", "https://evil.example")
        .header("access-control-request-method", "GET")
        .body(Body::empty())
        .unwrap();
    let resp = f.app.clone().oneshot(req).await.unwrap();
    assert!(resp.headers().get("access-control-allow-origin").is_none());
}

#[tokio::test]
async fn mirror_pushes_commits_and_lfs_objects() {
    let f = fixture();
    let img: Vec<u8> = (0..50_000u32).map(|i| (i * 7 % 256) as u8).collect();
    f.put(&f.phone, "note.md", None, b"hi\n").await;
    f.put(&f.phone, "pic.png", None, &img).await;

    let remote = f._tmp.path().join("mirror.git");
    vaultd::git::Git::new(&remote).init_bare().unwrap();
    let cfg = vaultd::mirror::MirrorConfig {
        remote: format!("file://{}", remote.display()),
        ssh_key: None,
    };
    vaultd::mirror::push(&f.vault, &cfg).unwrap();

    // A normal clone of the mirror (as Claude would make one) has the note
    // and the real image, fetched from LFS.
    let work = f._tmp.path().join("clone");
    let st = std::process::Command::new("git")
        // Same as having run `git lfs install`, without touching global config.
        .args([
            "-c",
            "filter.lfs.process=git-lfs filter-process",
            "-c",
            "filter.lfs.required=true",
        ])
        .args([
            "-c",
            "filter.lfs.smudge=git-lfs smudge -- %f",
            "-c",
            "filter.lfs.clean=git-lfs clean -- %f",
        ])
        .args(["clone", "--quiet"])
        .arg(format!("file://{}", remote.display()))
        .arg(&work)
        .status()
        .unwrap();
    assert!(st.success());
    assert_eq!(std::fs::read(work.join("note.md")).unwrap(), b"hi\n");
    assert!(
        std::fs::read(work.join("pic.png")).unwrap() == img,
        "image came back as an LFS pointer, not the file"
    );
    // The NAS-died restore in docs/RESTORE.md: a bare clone of the mirror
    // plus its LFS objects is a working vault again.
    let restored = f._tmp.path().join("restored");
    std::fs::create_dir_all(&restored).unwrap();
    let st = std::process::Command::new("git")
        .args(["clone", "--bare", "--quiet"])
        .arg(format!("file://{}", remote.display()))
        .arg(restored.join("repo.git"))
        .status()
        .unwrap();
    assert!(st.success());
    let st = std::process::Command::new("git")
        .arg("--git-dir")
        .arg(restored.join("repo.git"))
        .args(["lfs", "fetch", "--all"])
        .output()
        .unwrap();
    assert!(
        st.status.success(),
        "{}",
        String::from_utf8_lossy(&st.stderr)
    );
    let back = Vault::open(&restored).unwrap();
    assert!(back.check().unwrap().is_empty());
    assert_ne!(back.server_id().unwrap(), f.vault.server_id().unwrap());
    assert_eq!(back.tree().unwrap(), f.vault.tree().unwrap());

    let st: vaultd::store::MirrorState = vaultd::store::read_json(&f.vault.layout.mirror_state())
        .unwrap()
        .unwrap();
    assert!(st.last_error.is_none());
    assert_eq!(st.last_ok_head, f.vault.head().unwrap());
}

#[tokio::test]
async fn export_restores_files() {
    let f = fixture();
    f.put(&f.phone, "a/b.md", None, b"b\n").await;
    f.put(&f.phone, "c.pdf", None, b"%PDF-1.4 fake").await;
    let out = f._tmp.path().join("restore");
    assert_eq!(f.vault.export("main", &out).unwrap(), 2);
    assert_eq!(std::fs::read(out.join("a/b.md")).unwrap(), b"b\n");
    assert_eq!(std::fs::read(out.join("c.pdf")).unwrap(), b"%PDF-1.4 fake");
    assert!(!out.join(".gitattributes").exists());
}

#[tokio::test]
async fn edit_follows_a_rename_made_first_elsewhere() {
    let f = fixture();
    f.put(&f.phone, "old.md", None, b"title\n\nbody\n").await;
    let base = f.blob("old.md");
    // Phone renames first.
    let h = f.upload(&f.phone, b"title\n\nbody\n").await;
    f.push(
        &f.phone,
        json!([{"op":"rename","from":"old.md","path":"new.md","base":base,"sha256":h,"size":12}]),
    )
    .await;
    // Mac, still on the old name, edits it.
    let r = f
        .put(
            &f.mac,
            "old.md",
            Some(&base),
            b"title\n\nbody\nmore from mac\n",
        )
        .await;
    assert_eq!(result(&r, "old.md")["status"], "moved");
    assert_eq!(result(&r, "old.md")["blob"], Value::Null);
    assert_eq!(result(&r, "new.md")["status"], "applied");
    assert_eq!(f.paths(), vec!["new.md"]);
    assert_eq!(
        f.content("new.md").await.unwrap(),
        b"title\n\nbody\nmore from mac\n"
    );
}

#[tokio::test]
async fn edit_recreates_a_note_deleted_elsewhere_even_if_a_copy_exists() {
    let f = fixture();
    f.put(&f.phone, "a.md", None, b"same\n").await;
    f.put(&f.phone, "copy.md", None, b"same\n").await;
    let base = f.blob("a.md");
    let (_, _) = f
        .push(&f.phone, json!([{"op":"delete","path":"a.md","base":base}]))
        .await;
    let r = f.put(&f.mac, "a.md", Some(&base), b"same\nedited\n").await;
    assert_eq!(result(&r, "a.md")["status"], "applied");
    assert_eq!(f.content("copy.md").await.unwrap(), b"same\n");
}

#[tokio::test]
async fn appends_on_two_devices_merge() {
    let f = fixture();
    f.put(&f.phone, "Daily/2026-12-23.md", None, b"# Wed\n- woke up\n")
        .await;
    let base = f.blob("Daily/2026-12-23.md");
    f.put(
        &f.phone,
        "Daily/2026-12-23.md",
        Some(&base),
        b"# Wed\n- woke up\n- coffee (phone)\n",
    )
    .await;
    let r = f
        .put(
            &f.mac,
            "Daily/2026-12-23.md",
            Some(&base),
            b"# Wed\n- woke up\n- standup (mac)\n",
        )
        .await;
    assert_eq!(result(&r, "Daily/2026-12-23.md")["status"], "merged");
    assert_eq!(
        f.content("Daily/2026-12-23.md").await.unwrap(),
        b"# Wed\n- woke up\n- coffee (phone)\n- standup (mac)\n"
    );
}

#[test]
fn append_merge_rules() {
    use vaultd::vault::append_merge;
    assert_eq!(append_merge(b"a", b"a\nb", b"a\nc").unwrap(), b"a\nb\nc");
    assert!(append_merge(b"", b"x\n", b"y\n").is_none());
    assert_eq!(
        append_merge(b"a\n", b"a\nb", b"a\nc\n").unwrap(),
        b"a\nb\nc\n"
    );
    // One side already includes the other.
    assert_eq!(
        append_merge(b"a\n", b"a\nb\n", b"a\nb\nc\n").unwrap(),
        b"a\nb\nc\n"
    );
    assert_eq!(
        append_merge(b"a\n", b"a\nb\nc\n", b"a\nb\n").unwrap(),
        b"a\nb\nc\n"
    );
    // Lines that both added first are kept once.
    assert_eq!(
        append_merge(b"a\n", b"a\nb\nc\n", b"a\nb\nd\n").unwrap(),
        b"a\nb\nc\nd\n"
    );
    assert_eq!(
        append_merge(b"a\n", b"a\nbc\n", b"a\nbd\n").unwrap(),
        b"a\nbc\nbd\n"
    );
    assert!(append_merge(b"a\n", b"x\n", b"a\nc\n").is_none());
    assert!(append_merge(b"a\n", b"a\n", b"a\nc\n").is_none());
}

#[tokio::test]
async fn names_that_differ_only_in_case_are_one_file() {
    let f = fixture();
    let up = |t: &str| json!([{"op": "upsert", "path": "Trips/a.md", "base": null, "sha256": sha(t.as_bytes()), "size": t.len()}]);
    f.upload(&f.phone, b"phone\n").await;
    f.push(&f.phone, up("phone\n")).await;
    // The Mac made the same note in a folder spelled differently.
    let h = f.upload(&f.mac, b"mac\n").await;
    let (s, v) = f
        .push(
            &f.mac,
            json!([{"op": "upsert", "path": "trips/A.md", "base": null, "sha256": h, "size": 4}]),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let r = result(&v, "trips/A.md");
    assert_eq!(r["status"], "moved");
    assert_eq!(r["accepted"], false);
    assert!(r["sent"].is_string());
    assert_eq!(f.paths(), ["Trips/a.md"]);
    let oid = f.blob("Trips/a.md");
    let text = String::from_utf8(f.vault.read_blob(&oid).unwrap().unwrap()).unwrap();
    assert!(text.contains("phone\n") && text.contains("mac\n"), "{text}");

    // A rename that only changes case is still a rename.
    let base = result(&v, "Trips/a.md")["blob"].clone();
    let h = f.upload(&f.mac, text.as_bytes()).await;
    let (_, v) = f
        .push(&f.mac, json!([{"op": "rename", "from": "Trips/a.md", "path": "trips/a.md", "base": base, "sha256": h, "size": text.len()}]))
        .await;
    assert_eq!(result(&v, "trips/a.md")["accepted"], true);
    assert_eq!(f.paths(), ["trips/a.md"]);

    // A file where another spelling of the name is a folder.
    let h = f.upload(&f.mac, b"x").await;
    let (_, v) = f
        .push(
            &f.mac,
            json!([{"op": "upsert", "path": "TRIPS", "base": null, "sha256": h, "size": 1}]),
        )
        .await;
    assert_eq!(result(&v, "TRIPS")["status"], "blocked");
}

#[tokio::test]
async fn a_file_that_cannot_be_stored_does_not_hold_up_the_rest() {
    let f = fixture();
    let h = f.upload(&f.mac, b"x\n").await;
    let up = |p: &str| json!({"op": "upsert", "path": p, "base": null, "sha256": h, "size": 2});
    f.push(&f.mac, json!([up("plan")])).await;
    f.upload(&f.phone, b"x\n").await;
    let (s, v) = f
        .push(&f.phone, json!([up("plan/a.md"), up("good.md")]))
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let r = result(&v, "plan/a.md");
    assert_eq!(r["status"], "blocked");
    assert!(r["reason"].as_str().unwrap().contains("folder"));
    assert_eq!(f.paths(), ["good.md", "plan"]);
    f.upload(&f.phone, b"x\n").await;
    let (_, v) = f.push(&f.phone, json!([up("good.md/b.md")])).await;
    assert_eq!(result(&v, "good.md/b.md")["status"], "blocked");
}

#[tokio::test]
async fn a_file_too_big_for_the_mirror_is_refused() {
    let f = fixture();
    // (Refused by its size alone, so the content needn't be real.)
    let (h, size) = (sha(b"big"), 96u64 << 20);
    let file = std::fs::File::create(f.vault.layout.upload(&h)).unwrap();
    file.set_len(size).unwrap();
    let (s, v) = f
        .push(
            &f.mac,
            json!([{"op": "upsert", "path": "dump.csv", "base": null, "sha256": h, "size": size}]),
        )
        .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let r = result(&v, "dump.csv");
    assert_eq!(r["status"], "blocked");
    assert!(r["reason"].as_str().unwrap().contains("95 MB"));
    assert!(f.paths().is_empty());
}

#[tokio::test]
async fn sending_an_attachment_again_repairs_a_damaged_copy() {
    let f = fixture();
    let h = f.upload(&f.mac, b"\x00picture").await;
    let put = |p: &str| json!([{"op": "upsert", "path": p, "base": null, "sha256": h, "size": 8}]);
    f.push(&f.mac, put("a.png")).await;
    let obj = f.vault.lfs_object(&h).unwrap();
    std::fs::remove_file(&obj).unwrap();
    std::fs::write(&obj, b"rot").unwrap();
    assert!(!f.vault.check().unwrap().is_empty());
    f.upload(&f.mac, b"\x00picture").await;
    f.push(&f.mac, put("b.png")).await;
    assert_eq!(std::fs::read(&obj).unwrap(), b"\x00picture");
    assert!(f.vault.check().unwrap().is_empty());
}

#[tokio::test]
async fn an_edit_follows_a_rename_between_note_and_attachment_names() {
    let f = fixture();
    let v1 = f.upload(&f.mac, b"one\n").await;
    let (_, v) = f
        .push(
            &f.mac,
            json!([{"op": "upsert", "path": "a.txt", "base": null, "sha256": v1, "size": 4}]),
        )
        .await;
    let base = result(&v, "a.txt")["blob"].clone();
    let v2 = f.upload(&f.mac, b"two\n").await;
    f.push(
        &f.mac,
        json!([{"op": "upsert", "path": "a.txt", "base": base, "sha256": v2, "size": 4}]),
    )
    .await;
    // Renamed on the phone, which hasn't seen the edit: the server's text
    // has to become an attachment.
    f.upload(&f.phone, b"one\n").await;
    let (s, v) = f.push(&f.phone, json!([{"op": "rename", "from": "a.txt", "path": "a.pdf", "base": base, "sha256": v1, "size": 4}])).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert!(f.paths().contains(&"a.pdf".to_string()));
    assert!(f.vault.check().unwrap().is_empty());
    for p in f.paths() {
        let tree = f.vault.tree().unwrap();
        let r = f.vault.lfs_ref(&p, &tree[&p].oid).unwrap();
        let r = r.unwrap_or_else(|| panic!("{p} is not a pointer"));
        assert!(f.vault.lfs_object(&r.oid).is_some());
    }
}

#[test]
fn locks_left_by_a_crash_are_cleared() {
    let f = fixture();
    let repo = f.vault.layout.repo();
    for l in ["refs/heads/main.lock", "packed-refs.lock"] {
        std::fs::write(repo.join(l), b"").unwrap();
    }
    assert_eq!(f.vault.git.clear_stale_locks().unwrap(), 2);
    assert!(!repo.join("refs/heads/main.lock").exists());
    assert!(repo.join("HEAD").exists());
}

#[tokio::test]
async fn a_new_or_recreated_mirror_gets_every_attachment() {
    use vaultd::mirror::{push, MirrorConfig};
    let f = fixture();
    let h = f.upload(&f.mac, b"\x00picture").await;
    f.push(
        &f.mac,
        json!([{"op": "upsert", "path": "a.png", "base": null, "sha256": h, "size": 8}]),
    )
    .await;
    let at = |name: &str| f._tmp.path().join(name);
    let object = |name: &str| {
        at(name)
            .join("lfs/objects")
            .join(&h[..2])
            .join(&h[2..4])
            .join(&h)
    };
    let init = |name: &str| {
        let out = std::process::Command::new("git")
            .args(["init", "-q", "--bare", "-b", "main"])
            .arg(at(name))
            .output()
            .unwrap();
        assert!(out.status.success());
    };
    let cfg = |name: &str| MirrorConfig {
        remote: format!("file://{}", at(name).display()),
        ssh_key: None,
    };
    init("one.git");
    push(&f.vault, &cfg("one.git")).unwrap();
    assert!(object("one.git").exists());
    // Another remote.
    init("two.git");
    push(&f.vault, &cfg("two.git")).unwrap();
    assert!(object("two.git").exists());
    // The same one, made anew.
    std::fs::remove_dir_all(at("two.git")).unwrap();
    init("two.git");
    push(&f.vault, &cfg("two.git")).unwrap();
    assert!(object("two.git").exists());
}

#[test]
fn a_name_git_skips_is_never_reported_as_stored() {
    use vaultd::git::{Author, Entry};
    let f = fixture();
    let oid = f.vault.git.hash_bytes(b"x").unwrap();
    let entry = Entry {
        mode: "100644".into(),
        oid,
    };
    let head = f.vault.head().unwrap();
    let r = f.vault.git.commit_changes(
        head.as_deref(),
        &[("GIT~1/a.md".into(), entry)],
        &[],
        "m",
        &Author {
            name: "t",
            email: "t@t",
        },
    );
    assert!(r.unwrap_err().to_string().contains("did not store"));
}

#[tokio::test]
async fn a_device_that_went_silent_is_named_on_the_others() {
    let f = fixture();
    let hello = |t: String| {
        let f = &f;
        async move { f.json(&t, "GET", "/api/v1/hello", Value::Null).await.1 }
    };
    hello(f.phone.clone()).await;
    assert!(hello(f.mac.clone()).await["warning"].is_null());
    let p = f.vault.layout.device_state("iPhone");
    let mut st: Value = serde_json::from_slice(&std::fs::read(&p).unwrap()).unwrap();
    st["last_seen"] = json!((chrono::Local::now() - chrono::Duration::days(9)).to_rfc3339());
    std::fs::write(&p, st.to_string()).unwrap();
    let w = hello(f.mac.clone()).await["warning"].to_string();
    assert!(w.contains("iPhone hasn't synced for 9 days"), "{w}");
}

#[tokio::test]
async fn drawings_are_never_merged_line_by_line() {
    let f = fixture();
    let put = |base: Value, t: &str| json!([{"op": "upsert", "path": "d.excalidraw.md", "base": base, "sha256": sha(t.as_bytes()), "size": t.len()}]);
    f.upload(&f.mac, b"1\n2\n3\n4\n").await;
    let (_, v) = f.push(&f.mac, put(Value::Null, "1\n2\n3\n4\n")).await;
    let base = result(&v, "d.excalidraw.md")["blob"].clone();
    f.upload(&f.mac, b"1a\n2\n3\n4\n").await;
    f.push(&f.mac, put(base.clone(), "1a\n2\n3\n4\n")).await;
    f.upload(&f.phone, b"1\n2\n3\n4b\n").await;
    let (_, v) = f.push(&f.phone, put(base, "1\n2\n3\n4b\n")).await;
    assert_eq!(result(&v, "d.excalidraw.md")["status"], "conflict");
    assert_eq!(f.paths().len(), 2);
}

#[test]
fn edit_distances() {
    use vaultd::vault::edit_distance;
    let d = |a: &str, b: &str| edit_distance(a.as_bytes(), b.as_bytes(), 100);
    assert_eq!(d("", ""), Some(0));
    assert_eq!(d("same", "same"), Some(0));
    assert_eq!(d("", "abc"), Some(3));
    assert_eq!(d("abc", ""), Some(3));
    assert_eq!(d("abcabba", "cbabac"), Some(5));
    assert_eq!(d("aa", "aaa"), Some(1));
    assert_eq!(d("one two three", "one 2 three 4"), Some(6));
    assert_eq!(edit_distance(b"abc", b"xyz", 5), None);
    assert_eq!(edit_distance(b"abc", b"xyz", 6), Some(6));
}

#[tokio::test]
async fn a_save_right_after_a_download_is_an_edit_of_what_it_was_made_from() {
    // (v1, v2 from the other device, saved here, result)
    for (v1, v2, saved, want) in [
        // The editor had not seen v2 yet.
        (
            "a\nb\nc\nd\n",
            "A2\nb\nc\nd\n",
            "a\nb\nc\nd typed\n",
            "A2\nb\nc\nd typed\n",
        ),
        (
            "a\nb\nc\nd\n",
            "A2\nb\nc\nd\n",
            "a\nb\nc\nd\n",
            "A2\nb\nc\nd\n",
        ),
        // It had: going on in the very line that just arrived.
        (
            "a\nb\nc\n",
            "a\nb from mac\nc\n",
            "a\nb from mac, phone\nc\n",
            "a\nb from mac, phone\nc\n",
        ),
    ] {
        let f = fixture();
        let put = |base: Value, prev: Value, t: &str| json!([{"op": "upsert", "path": "n.md", "base": base, "prev": prev, "sha256": sha(t.as_bytes()), "size": t.len()}]);
        f.upload(&f.mac, v1.as_bytes()).await;
        let (_, v) = f.push(&f.mac, put(Value::Null, json!([]), v1)).await;
        let one = result(&v, "n.md")["blob"].clone();
        f.upload(&f.mac, v2.as_bytes()).await;
        let (_, v) = f.push(&f.mac, put(one.clone(), json!([]), v2)).await;
        let two = result(&v, "n.md")["blob"].clone();
        f.upload(&f.phone, saved.as_bytes()).await;
        let (s, v) = f.push(&f.phone, put(two, json!([one]), saved)).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        let now = f.vault.read_blob(&f.blob("n.md")).unwrap().unwrap();
        assert_eq!(String::from_utf8(now).unwrap(), want);
    }
}

#[tokio::test]
async fn a_save_made_from_the_middle_one_of_several_downloads() {
    let f = fixture();
    let put = |base: Value, prev: Value, t: &str| json!([{"op": "upsert", "path": "n.md", "base": base, "prev": prev, "sha256": sha(t.as_bytes()), "size": t.len()}]);
    let mut blobs = vec![Value::Null];
    for t in ["a\nb\nc\n", "a mac1\nb\nc\n", "a mac1 mac2\nb\nc\n"] {
        f.upload(&f.mac, t.as_bytes()).await;
        let base = blobs.last().unwrap().clone();
        let (_, v) = f.push(&f.mac, put(base, json!([]), t)).await;
        blobs.push(result(&v, "n.md")["blob"].clone());
    }
    // The editor had seen the first download, not the second.
    let saved = "a mac1\nb\nc typed\n";
    f.upload(&f.phone, saved.as_bytes()).await;
    f.push(
        &f.phone,
        put(blobs[3].clone(), json!([blobs[1], blobs[2]]), saved),
    )
    .await;
    let now = f.vault.read_blob(&f.blob("n.md")).unwrap().unwrap();
    assert_eq!(String::from_utf8(now).unwrap(), "a mac1 mac2\nb\nc typed\n");
}
