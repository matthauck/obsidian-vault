//! The vault: everything vaultd does to the repo, independent of HTTP.

use crate::dates::{self, Dates};
use crate::git::{Author, DiffEntry, Entry, Git, MergeOutcome, Tree, MAIN_REF};
use crate::store::{self, Layout, QuarantineRecord};
use anyhow::{anyhow, Context, Result};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::path::PathBuf;
use vaultd_core::conflict::conflict_path;
use vaultd_core::guard::{self, GuardConfig};
use vaultd_core::paths::{self, LfsRules};
use vaultd_core::protocol::*;
use vaultd_core::rules::{
    plan_delete, plan_rename, plan_upsert, DeletePlan, RenamePlan, UpsertPlan,
};

#[derive(Debug, thiserror::Error)]
pub enum VaultError {
    #[error("{0}")]
    BadRequest(String),
    #[error("upload {0} is missing; upload it before pushing")]
    MissingUpload(String),
    #[error("device stopped: {0}")]
    Stopped(String),
    #[error("push quarantined ({id}): {reason}")]
    Quarantined { id: String, reason: String },
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

pub type VResult<T> = std::result::Result<T, VaultError>;

#[derive(Debug, Clone)]
pub struct Vault {
    pub layout: Layout,
    pub git: Git,
    pub lfs: LfsRules,
    pub guard: GuardConfig,
}

/// Holds the repo write lock (a file lock, shared with vaultctl).
pub struct WriteLock(#[allow(dead_code)] File);

const NEW_FILE_MODE: &str = "100644";

/// Largest file kept in git itself. GitHub refuses files over 100 MB, which
/// would break the mirror for good; attachments (in LFS) may be larger.
const MAX_GIT_FILE: u64 = 95 * 1024 * 1024;

/// A device's content after it has been stored in git or LFS.
struct Ingested {
    oid: String,
    lfs: Option<LfsRef>,
    /// Content, when it is text that can be merged (never for LFS files).
    text: Option<Vec<u8>>,
}

impl Vault {
    pub fn open(root: impl Into<PathBuf>) -> Result<Self> {
        let layout = Layout::new(root);
        if !layout.repo().join("HEAD").exists() {
            anyhow::bail!(
                "no vault repo at {} (run `vaultctl init`)",
                layout.repo().display()
            );
        }
        layout.create_dirs()?;
        let v = Self::with_layout(layout);
        // A repo restored from a mirror has no id yet: give it a new one, so
        // devices notice and start over safely.
        if !v.layout.server_id().exists() {
            store::atomic_write(&v.layout.server_id(), &store::new_token().as_bytes()[3..19])?;
        }
        std::fs::create_dir_all(v.layout.lfs_objects())?;
        Ok(v)
    }

    fn with_layout(layout: Layout) -> Self {
        let git = Git::new(layout.repo());
        Self {
            layout,
            git,
            lfs: LfsRules::default(),
            guard: GuardConfig::default(),
        }
    }

    pub fn is_initialized(root: impl Into<PathBuf>) -> bool {
        Layout::new(root).repo().join("HEAD").exists()
    }

    /// Creates the data directory, the bare repo and a first commit holding
    /// `.gitattributes` (so GitHub clones fetch attachments from LFS).
    pub fn init(root: impl Into<PathBuf>) -> Result<Self> {
        let layout = Layout::new(root);
        if layout.repo().join("HEAD").exists() {
            anyhow::bail!("{} already holds a vault", layout.root.display());
        }
        std::fs::create_dir_all(&layout.root)?;
        layout.create_dirs()?;
        let v = Self::with_layout(layout);
        v.git.init_bare()?;
        std::fs::create_dir_all(v.layout.lfs_objects())?;
        store::atomic_write(&v.layout.server_id(), &store::new_token().as_bytes()[3..19])?;
        let attrs = v.git.hash_bytes(v.lfs.gitattributes().as_bytes())?;
        let commit = v
            .git
            .commit_changes(
                None,
                &[(
                    ".gitattributes".into(),
                    Entry {
                        mode: NEW_FILE_MODE.into(),
                        oid: attrs,
                    },
                )],
                &[],
                "Initialize vault",
                &Author {
                    name: "vaultd",
                    email: "vaultd@localhost",
                },
            )?
            .ok_or_else(|| anyhow!("empty first commit"))?;
        v.git.update_ref(MAIN_REF, &commit, None)?;
        Ok(v)
    }

    pub fn lock(&self) -> Result<WriteLock> {
        let f = File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(self.layout.lock())?;
        f.lock().context("locking the vault")?;
        Ok(WriteLock(f))
    }

    pub fn server_id(&self) -> Result<String> {
        Ok(std::fs::read_to_string(self.layout.server_id())?
            .trim()
            .to_string())
    }

    pub fn head(&self) -> Result<Option<String>> {
        self.git.head()
    }

    /// Files on the server at HEAD, without server-managed ones.
    pub fn tree(&self) -> Result<Tree> {
        let mut t = self.git.ls_tree(self.head()?.as_deref())?;
        t.retain(|p, _| !paths::is_server_managed(p));
        Ok(t)
    }

    // ---- reading ------------------------------------------------------------

    pub fn changes(&self, since: Option<&str>) -> Result<ChangesResponse> {
        let head = self.head()?;
        let Some(head_oid) = head.clone() else {
            return Ok(ChangesResponse {
                head: None,
                full: true,
                changes: vec![],
            });
        };
        let known_since = match since {
            Some(s)
                if store::is_git_oid(s) && self.git.is_ancestor(s, &head_oid).unwrap_or(false) =>
            {
                Some(s)
            }
            _ => None,
        };
        let entries: Vec<(String, Option<String>)> = match known_since {
            Some(s) => self
                .git
                .diff(s, &head_oid)?
                .into_iter()
                .map(|d| match d {
                    DiffEntry::Upsert { path, oid } => (path, Some(oid)),
                    DiffEntry::Delete { path } => (path, None),
                })
                .collect(),
            None => self
                .tree()?
                .into_iter()
                .map(|(p, e)| (p, Some(e.oid)))
                .collect(),
        };
        let entries: Vec<_> = entries
            .into_iter()
            .filter(|(p, _)| !paths::is_server_managed(p))
            .collect();
        let oids: Vec<&str> = entries.iter().filter_map(|(_, o)| o.as_deref()).collect();
        let mut sizes = self.git.blob_sizes(&oids)?.into_iter();
        let mut lfs_refs = self.lfs_refs(
            entries
                .iter()
                .filter_map(|(p, o)| o.as_deref().map(|o| (p.as_str(), o))),
        )?;
        let dates = Dates::load(&self.layout);
        let mut changes = Vec::with_capacity(entries.len());
        for (path, oid) in entries {
            match oid {
                None => changes.push(RemoteChange::Delete { path }),
                Some(blob) => {
                    let size = sizes.next().unwrap_or(0);
                    let lfs = lfs_refs.remove(&path);
                    let size = lfs.as_ref().map(|l| l.size).unwrap_or(size);
                    let dates = dates.get(&path, &blob);
                    changes.push(RemoteChange::Upsert {
                        path,
                        blob,
                        size,
                        lfs,
                        dates,
                    });
                }
            }
        }
        Ok(ChangesResponse {
            head,
            full: known_since.is_none(),
            changes,
        })
    }

    /// Dates a device knows for files the server listed without any.
    pub fn fill_dates(&self, known: &[KnownDates]) -> Result<()> {
        let _lock = self.lock()?;
        dates::fill(&self.layout, &self.tree()?, known)
    }

    /// The LFS object behind a blob, if the path is LFS-tracked.
    pub fn lfs_ref(&self, path: &str, oid: &str) -> Result<Option<LfsRef>> {
        if !self.lfs.is_lfs(path) {
            return Ok(None);
        }
        Ok(store::parse_lfs_pointer(&self.git.cat_blob(oid)?))
    }

    /// [`Self::lfs_ref`] for many files at once, by path.
    fn lfs_refs<'a>(
        &self,
        files: impl Iterator<Item = (&'a str, &'a str)>,
    ) -> Result<BTreeMap<String, LfsRef>> {
        let files: Vec<_> = files.filter(|(p, _)| self.lfs.is_lfs(p)).collect();
        let oids: Vec<&str> = files.iter().map(|(_, o)| *o).collect();
        Ok(files
            .iter()
            .zip(self.git.cat_blobs(&oids)?)
            .filter_map(|((p, _), b)| Some((p.to_string(), store::parse_lfs_pointer(&b)?)))
            .collect())
    }

    pub fn read_blob(&self, oid: &str) -> Result<Option<Vec<u8>>> {
        if !store::is_git_oid(oid) || !self.git.blob_exists(oid)? {
            return Ok(None);
        }
        Ok(Some(self.git.cat_blob(oid)?))
    }

    pub fn lfs_object(&self, oid: &str) -> Option<PathBuf> {
        if !store::is_sha256_hex(oid) {
            return None;
        }
        let p = self.layout.lfs_object(oid);
        p.exists().then_some(p)
    }

    pub fn missing_uploads(&self, shas: &[String]) -> Vec<String> {
        shas.iter()
            .filter(|s| !store::is_sha256_hex(s) || !self.layout.upload(s).exists())
            .cloned()
            .collect()
    }

    // ---- devices ------------------------------------------------------------

    pub fn stopped_reason(&self, device: &str) -> Option<String> {
        std::fs::read_to_string(self.layout.stopped(device)).ok()
    }

    pub fn stop_device(&self, device: &str, reason: &str) -> Result<()> {
        store::atomic_write(&self.layout.stopped(device), reason.as_bytes())
    }

    pub fn resume_device(&self, device: &str) -> Result<bool> {
        match std::fs::remove_file(self.layout.stopped(device)) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }

    pub fn needs_reset(&self, device: &str) -> bool {
        self.layout.reset(device).exists()
    }

    pub fn clear_reset(&self, device: &str) -> Result<()> {
        match std::fs::remove_file(self.layout.reset(device)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }

    /// Names other devices that haven't been heard from for a week. A phone
    /// whose plugin got switched off can't say so itself.
    pub fn silent_devices(&self, except: &str) -> Result<Option<String>> {
        let mut silent = vec![];
        for d in store::Registry::load(&self.layout)?.devices {
            if d.name == except {
                continue;
            }
            let st: Option<store::DeviceState> =
                store::read_json(&self.layout.device_state(&d.name))?;
            let days = st
                .and_then(|s| s.last_seen)
                .and_then(|t| chrono::DateTime::parse_from_rfc3339(&t).ok())
                .map(|t| chrono::Local::now().signed_duration_since(t).num_days());
            if let Some(n) = days.filter(|n| *n >= 7) {
                silent.push(format!(
                    "{} hasn't synced for {n} days. Open Obsidian there and check Vault Sync (or, if it is gone: vaultctl device remove).",
                    d.name
                ));
            }
        }
        Ok((!silent.is_empty()).then(|| silent.join("\n")))
    }

    pub fn touch_device(&self, device: &str, pushed: bool) -> Result<()> {
        let p = self.layout.device_state(device);
        let mut st: store::DeviceState = store::read_json(&p)?.unwrap_or_default();
        let now = store::now_rfc3339();
        st.last_seen = Some(now.clone());
        if pushed {
            st.last_push = Some(now);
            st.last_head = self.head()?;
        }
        store::write_json(&p, &st)
    }

    // ---- pushing ------------------------------------------------------------

    /// Applies a device's push. Takes the write lock itself.
    pub fn push(&self, device: &str, req: &PushRequest) -> VResult<PushResponse> {
        if req.protocol != PROTOCOL_VERSION {
            return Err(VaultError::BadRequest(format!(
                "protocol {} not supported (server speaks {PROTOCOL_VERSION})",
                req.protocol
            )));
        }
        if let Some(reason) = self.stopped_reason(device) {
            return Err(VaultError::Stopped(reason));
        }
        let _lock = self.lock()?;
        if let Some(id) = &req.id {
            if let Some(done) = self.receipt(device, id)? {
                return Ok(done); // the same push sent twice
            }
        }
        let resp = self.apply(device, req, false)?;
        self.touch_device(device, true)?;
        Ok(resp)
    }

    /// The response to push `id`, if that was the device's last push and it
    /// is on main. Waits for a push still being applied.
    pub fn push_result(&self, device: &str, id: &str) -> Result<Option<PushResponse>> {
        let _lock = self.lock()?;
        self.receipt(device, id)
    }

    fn receipt(&self, device: &str, id: &str) -> Result<Option<PushResponse>> {
        let rec: Option<store::Receipt> = store::read_json(&self.layout.receipt(device))?;
        let (Some(rec), Some(head)) = (rec.filter(|r| r.id == id), self.head()?) else {
            return Ok(None);
        };
        // The receipt is written just before main moves, so it only counts
        // once its commit is really there.
        match &rec.response.head {
            Some(h) if self.git.is_ancestor(h, &head).unwrap_or(false) => Ok(Some(rec.response)),
            _ => Ok(None),
        }
    }

    fn validate(&self, req: &PushRequest) -> VResult<()> {
        let check = |p: &str| paths::validate(p).map_err(|e| VaultError::BadRequest(e.0));
        let mut seen = BTreeSet::new();
        for c in &req.changes {
            let ps: Vec<&str> = match c {
                PushChange::Upsert { path, .. } | PushChange::Delete { path, .. } => vec![path],
                PushChange::Rename { from, path, .. } => vec![from, path],
            };
            for p in ps {
                check(p)?;
                if !seen.insert(p.to_string()) {
                    return Err(VaultError::BadRequest(format!(
                        "path {p:?} appears twice in one push"
                    )));
                }
            }
            if let PushChange::Upsert { sha256, .. } | PushChange::Rename { sha256, .. } = c {
                if !store::is_sha256_hex(sha256) {
                    return Err(VaultError::BadRequest(format!("bad sha256 {sha256:?}")));
                }
            }
        }
        Ok(())
    }

    /// Stores uploaded content in git (or LFS) and returns its blob id.
    fn ingest(&self, path: &str, sha: &str) -> VResult<Ingested> {
        let upload = self.layout.upload(sha);
        if !upload.exists() {
            return Err(VaultError::MissingUpload(sha.to_string()));
        }
        if self.lfs.is_lfs(path) {
            let size = std::fs::metadata(&upload).context("upload")?.len();
            let r = LfsRef {
                oid: sha.to_string(),
                size,
            };
            self.store_lfs(&upload, &r)?;
            let oid = self.git.hash_bytes(store::lfs_pointer(&r).as_bytes())?;
            return Ok(Ingested {
                oid,
                lfs: Some(r),
                text: None,
            });
        }
        let bytes = std::fs::read(&upload).context("reading upload")?;
        let oid = self.git.hash_bytes(&bytes)?;
        let text = (paths::looks_like_text(&bytes) && !paths::is_drawing(path)).then_some(bytes);
        Ok(Ingested {
            oid,
            lfs: None,
            text,
        })
    }

    /// Copies a file into LFS storage, on disk for good before returning
    /// (the upload is deleted afterwards). Replaces a damaged object.
    fn store_lfs(&self, src: &std::path::Path, r: &LfsRef) -> Result<()> {
        let dest = self.layout.lfs_object(&r.oid);
        if dest.exists() && store::sha256_file(&dest)? == (r.oid.clone(), r.size) {
            return Ok(());
        }
        let dir = dest.parent().context("lfs dir")?;
        std::fs::create_dir_all(dir)?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        std::io::copy(&mut File::open(src)?, &mut tmp).context("copy to lfs")?;
        tmp.as_file().sync_all()?;
        tmp.persist(&dest).context("rename into lfs")?;
        // The object's folder and the two above it may be new.
        for d in dir.ancestors().take(3) {
            store::sync_dir(d)?;
        }
        Ok(())
    }

    /// The blob for `from`'s content at `to`: when only one of the two is an
    /// LFS path, the pointer and the real bytes have to be exchanged. None
    /// if the content is gone.
    fn recast(&self, from: &str, to: &str, oid: &str) -> Result<Option<String>> {
        if self.lfs.is_lfs(from) == self.lfs.is_lfs(to) || !self.git.blob_exists(oid)? {
            return Ok(Some(oid.to_string()));
        }
        if let Some(r) = self.lfs_ref(from, oid)? {
            return match self.lfs_object(&r.oid) {
                Some(p) => Ok(Some(self.git.hash_file(&p)?)),
                None => Ok(None),
            };
        }
        let bytes = self.content_of(oid)?;
        let r = LfsRef {
            oid: store::sha256_hex(&bytes),
            size: bytes.len() as u64,
        };
        let mut tmp = tempfile::NamedTempFile::new()?;
        std::io::Write::write_all(&mut tmp, &bytes)?;
        self.store_lfs(tmp.path(), &r)?;
        Ok(Some(
            self.git.hash_bytes(store::lfs_pointer(&r).as_bytes())?,
        ))
    }

    /// Why a file can't be stored at `path`, if it can't. `from`: the path it
    /// is being renamed from.
    fn blocked(
        &self,
        work: &Work,
        path: &str,
        from: Option<&str>,
        sha: &str,
    ) -> Result<Option<String>> {
        let folded = paths::fold(path);
        let mut parent = folded.as_str();
        while let Some((dir, _)) = parent.rsplit_once('/') {
            if work.names.get(dir).is_some_and(|n| other(n, from)) {
                return Ok(Some(format!(
                    "there is a file named {dir:?} where this needs a folder; rename one of them"
                )));
            }
            parent = dir;
        }
        let inside = format!("{folded}/");
        if work
            .names
            .range(inside.clone()..)
            .take_while(|(p, _)| p.starts_with(&inside))
            .any(|(_, n)| other(n, from))
        {
            return Ok(Some(
                "there is a folder with the same name; rename one of them".into(),
            ));
        }
        let size = std::fs::metadata(self.layout.upload(sha)).map(|m| m.len());
        if !self.lfs.is_lfs(path) && size.is_ok_and(|n| n > MAX_GIT_FILE) {
            return Ok(Some(format!(
                "it is over {} MB and not a known attachment type; zip it to sync it",
                MAX_GIT_FILE >> 20
            )));
        }
        Ok(None)
    }

    fn content_of(&self, oid: &str) -> Result<Vec<u8>> {
        self.git.cat_blob(oid)
    }

    /// The core of a push. Caller holds the write lock.
    pub fn apply(
        &self,
        device: &str,
        req: &PushRequest,
        bypass_guard: bool,
    ) -> VResult<PushResponse> {
        self.validate(req)?;
        let head = self.head()?;
        let before = self.tree()?;
        let mut work = Work::new(before.clone());
        let mut deletes = 0usize;
        let mut truncated = Vec::new();
        let stamp = chrono::Local::now().format("%Y-%m-%d %H%M").to_string();

        for change in &req.changes {
            match change {
                PushChange::Upsert {
                    path,
                    base,
                    prev,
                    sha256,
                    ..
                } => {
                    let asked = path;
                    let path = &work.same_file(asked, None);
                    if let Some(why) = self.blocked(&work, path, None, sha256)? {
                        work.block(asked, why);
                        continue;
                    }
                    let ing = self.ingest(path, sha256)?;
                    let base = &match base {
                        Some(b) => Some(self.nearest_base(b, prev, &ing)?),
                        None => None,
                    };
                    let (was, sent) = (work.oid(path), ing.oid.clone());
                    self.resolve_upsert(&mut work, device, &stamp, path, base.as_deref(), ing)?;
                    work.finish(asked, path, sent);
                    if self.emptied(path, was.as_deref(), &work)? {
                        truncated.push(path.clone());
                    }
                }
                PushChange::Delete { path, base } => {
                    let cur = work.oid(path);
                    match plan_delete(cur.as_deref(), base) {
                        DeletePlan::Unchanged => {
                            work.result(path, Status::Applied, None, None, true)
                        }
                        DeletePlan::Remove => {
                            deletes += 1;
                            work.remove(path);
                            work.log.push(format!("D {path}"));
                            work.result(path, Status::Applied, None, None, true);
                        }
                        DeletePlan::Keep => {
                            let lfs = self.lfs_ref(path, cur.as_ref().unwrap())?;
                            work.log
                                .push(format!("K {path} (edited elsewhere, delete ignored)"));
                            work.result(path, Status::Kept, cur, lfs, false);
                        }
                    }
                }
                PushChange::Rename {
                    from,
                    path,
                    base,
                    prev,
                    sha256,
                    ..
                } => {
                    let asked = path;
                    let path = &work.same_file(asked, Some(from));
                    if let Some(why) = self.blocked(&work, path, Some(from), sha256)? {
                        work.block(asked, why);
                        continue;
                    }
                    let ing = self.ingest(path, sha256)?;
                    let base = &self.nearest_base(base, prev, &ing)?;
                    let sent = ing.oid.clone();
                    let cur_from = work.oid(from);
                    let cur_to = work.oid(path);
                    match plan_rename(cur_from.as_deref(), cur_to.as_deref(), base) {
                        RenamePlan::Move {
                            to_cur_is_from,
                            base_for_to,
                        } => {
                            let from_entry = work.remove(from);
                            work.log.push(format!("R {from} -> {path}"));
                            work.result(from, Status::Applied, None, None, true);
                            let mut base_for_to = base_for_to;
                            if to_cur_is_from {
                                // The old path was edited elsewhere: carry that
                                // version to the new path, then merge.
                                let mut entry = from_entry.expect("cur_from is some");
                                entry.oid =
                                    self.recast(from, path, &entry.oid)?.ok_or_else(|| {
                                        anyhow!("the attachment behind {from} is missing")
                                    })?;
                                work.insert(path, entry);
                                base_for_to = match base_for_to {
                                    Some(b) => self.recast(from, path, &b)?,
                                    None => None,
                                };
                            }
                            self.resolve_upsert(
                                &mut work,
                                device,
                                &stamp,
                                path,
                                base_for_to.as_deref(),
                                ing,
                            )?;
                        }
                        RenamePlan::KeepFromAndCreate => {
                            let lfs = self.lfs_ref(from, cur_from.as_ref().unwrap())?;
                            work.log
                                .push(format!("K {from} (edited elsewhere, rename kept a copy)"));
                            work.result(from, Status::Kept, cur_from.clone(), lfs, false);
                            self.resolve_upsert(&mut work, device, &stamp, path, None, ing)?;
                        }
                    }
                    work.finish(asked, path, sent);
                    if self.emptied(path, cur_from.as_deref(), &work)? {
                        truncated.push(path.clone());
                    }
                }
            }
        }

        if !bypass_guard {
            if let Some(trip) = guard::check(&self.guard, before.len(), deletes, truncated) {
                return Err(self.quarantine(
                    device,
                    req,
                    head.as_deref(),
                    &before,
                    &work,
                    &trip.to_string(),
                )?);
            }
        }

        let new_head = self.commit(head.as_deref(), &before, &work, device, req)?;
        let resp = PushResponse {
            head: new_head.clone().or(head.clone()),
            results: work.results,
        };
        if let Some(id) = &req.id {
            store::write_json(
                &self.layout.receipt(device),
                &store::Receipt {
                    id: id.clone(),
                    response: resp.clone(),
                },
            )?;
        }
        // Before the new head is there for others to ask about.
        dates::record(&self.layout, &before, &work.tree, req, &resp.results);
        if let Some(h) = &new_head {
            self.git.update_ref(MAIN_REF, h, head.as_deref())?;
        }
        self.cleanup_uploads(req)?;
        Ok(resp)
    }

    /// Which version the device's text was made from. Right after a download
    /// (`base`), an open editor may still save what it had before (one of
    /// `prev`) plus some typing; taken for an edit of `base`, that would undo
    /// the other device's edit. The text is nearest to the one it came from.
    /// If that is unclear it is the oldest: merging then keeps both sides.
    fn nearest_base(&self, base: &str, prev: &[String], ing: &Ingested) -> Result<String> {
        let Some(text) = ing.text.as_deref() else {
            return Ok(base.to_string());
        };
        let mut nearest: Option<(usize, &str)> = None;
        let mut oldest = None;
        for b in prev.iter().map(String::as_str).chain([base]) {
            if prev.is_empty() || !store::is_git_oid(b) || !self.git.blob_exists(b)? {
                continue;
            }
            oldest = oldest.or(Some(b));
            let max = nearest.map_or(MAX_DISTANCE, |(d, _)| d);
            if let Some(d) = edit_distance(&self.content_of(b)?, text, max) {
                if nearest.is_none_or(|(n, _)| d < n) {
                    nearest = Some((d, b));
                }
            }
        }
        Ok(nearest
            .map(|(_, b)| b)
            .or(oldest)
            .unwrap_or(base)
            .to_string())
    }

    /// True if a note that held `was` is now blank at `path`.
    fn emptied(&self, path: &str, was: Option<&str>, work: &Work) -> Result<bool> {
        let (Some(was), Some(now)) = (was, work.oid(path)) else {
            return Ok(false);
        };
        Ok(paths::is_note(path)
            && was != now
            && guard::is_blank(&self.content_of(&now)?)
            && !guard::is_blank(&self.content_of(was)?))
    }

    fn resolve_upsert(
        &self,
        work: &mut Work,
        device: &str,
        stamp: &str,
        path: &str,
        base: Option<&str>,
        ing: Ingested,
    ) -> Result<()> {
        let cur = work.oid(path);
        if cur.is_none() {
            if let Some(b) = base {
                if let Some(moved_to) = self.renamed_to(work, path, b)? {
                    // Renamed elsewhere, edited here: the edit follows the file.
                    work.log
                        .push(format!("F {path} -> {moved_to} (edit followed a rename)"));
                    self.resolve_upsert(work, device, stamp, &moved_to, Some(b), ing)?;
                    work.result(path, Status::Moved, None, None, false);
                    return Ok(());
                }
            }
        }
        let mergeable = ing.text.is_some();
        match plan_upsert(cur.as_deref(), base, &ing.oid, mergeable) {
            UpsertPlan::Unchanged => {
                work.result(path, Status::Unchanged, Some(ing.oid), ing.lfs, true)
            }
            UpsertPlan::Apply => {
                work.set(path, &ing.oid);
                work.log
                    .push(format!("{} {path}", if cur.is_some() { "M" } else { "A" }));
                work.result(path, Status::Applied, Some(ing.oid), ing.lfs, true);
            }
            UpsertPlan::Merge => {
                let cur = cur.unwrap();
                let ours = self.content_of(&cur)?;
                let known_base = match base {
                    Some(b) if store::is_git_oid(b) && self.git.blob_exists(b)? => {
                        Some(self.content_of(b)?)
                    }
                    _ => None,
                };
                let has_base = known_base.is_some();
                let base_bytes = known_base.unwrap_or_default();
                let theirs = ing.text.as_deref().unwrap();
                let outcome =
                    if !paths::looks_like_text(&ours) || !paths::looks_like_text(&base_bytes) {
                        MergeOutcome::Conflict(None)
                    } else if let Some(merged) = append_merge(&base_bytes, &ours, theirs) {
                        MergeOutcome::Clean(merged)
                    } else if let Some(fuller) = (!has_base && paths::takes_conflict_markers(path))
                        .then(|| fuller_version(&ours, theirs))
                        .flatten()
                    {
                        MergeOutcome::Clean(fuller)
                    } else {
                        // Label each side with the device it came from.
                        let ours_label = self
                            .git
                            .last_author(path)?
                            .unwrap_or_else(|| "server".into());
                        let ours_label = if ours_label == device {
                            format!("{ours_label} (earlier)")
                        } else {
                            ours_label
                        };
                        self.git
                            .merge_file(&base_bytes, &ours, theirs, &ours_label, device)?
                    };
                match outcome {
                    MergeOutcome::Clean(merged) => {
                        let oid = self.git.hash_bytes(&merged)?;
                        let accepted = oid == ing.oid;
                        work.set(path, &oid);
                        work.log.push(format!("M {path} (merged)"));
                        work.result(path, Status::Merged, Some(oid), None, accepted);
                    }
                    MergeOutcome::Conflict(Some(marked)) if paths::takes_conflict_markers(path) => {
                        let oid = self.git.hash_bytes(&marked)?;
                        work.set(path, &oid);
                        work.log.push(format!("X {path} (conflict markers)"));
                        work.result(path, Status::Marked, Some(oid), None, false);
                    }
                    MergeOutcome::Conflict(_) => {
                        self.add_conflict(work, device, stamp, path, cur, ing)?
                    }
                }
            }
            UpsertPlan::Conflict => {
                self.add_conflict(work, device, stamp, path, cur.unwrap(), ing)?
            }
        }
        Ok(())
    }

    /// If `path` (last seen by the device as blob `base`) is gone because a
    /// commit renamed it, unchanged, to another path that still holds that
    /// blob, returns the new path.
    fn renamed_to(&self, work: &Work, path: &str, base: &str) -> Result<Option<String>> {
        let holders: Vec<&String> = work
            .tree
            .iter()
            .filter(|(_, e)| e.oid == base)
            .map(|(p, _)| p)
            .collect();
        if holders.len() != 1 || guard::is_blank(&self.content_of(base)?) {
            return Ok(None);
        }
        let candidate = holders[0].clone();
        if work.results.iter().any(|r| r.path == candidate) {
            return Ok(None);
        }
        let Some(commit) = self.git.last_commit_touching(path)? else {
            return Ok(None);
        };
        let Some(parent) = self.git.resolve(&format!("{commit}^"))? else {
            return Ok(None);
        };
        let diff = self.git.diff(&parent, &commit)?;
        let deleted_here = diff
            .iter()
            .any(|d| matches!(d, DiffEntry::Delete { path: p } if p == path));
        let added_there = diff.iter().any(
            |d| matches!(d, DiffEntry::Upsert { path: p, oid } if *p == candidate && oid == base),
        );
        Ok((deleted_here && added_there).then_some(candidate))
    }

    /// Keep the server's version at `path`; save the device's beside it.
    fn add_conflict(
        &self,
        work: &mut Work,
        device: &str,
        stamp: &str,
        path: &str,
        cur: String,
        ing: Ingested,
    ) -> Result<()> {
        let cp = conflict_path(path, device, stamp, |p| {
            work.names.contains_key(&paths::fold(p))
        });
        work.set(&cp, &ing.oid);
        work.log.push(format!("C {path} -> {cp}"));
        let cur_lfs = self.lfs_ref(path, &cur)?;
        work.result(path, Status::Conflict, Some(cur), cur_lfs, false);
        // The copy holds the device's own bytes, but under a new name the
        // device doesn't have yet, so it is reported as not accepted.
        work.result(&cp, Status::ConflictCopy, Some(ing.oid), ing.lfs, false);
        Ok(())
    }

    fn commit(
        &self,
        head: Option<&str>,
        before: &Tree,
        work: &Work,
        device: &str,
        req: &PushRequest,
    ) -> Result<Option<String>> {
        let mut set = Vec::new();
        let mut remove = Vec::new();
        for (p, e) in &work.tree {
            if before.get(p) != Some(e) {
                set.push((p.clone(), e.clone()));
            }
        }
        for p in before.keys() {
            if !work.tree.contains_key(p) {
                remove.push(p.clone());
            }
        }
        if set.is_empty() && remove.is_empty() {
            return Ok(None);
        }
        let summary = req.message.clone().unwrap_or_else(|| {
            let count = |prefix: &str| work.log.iter().filter(|l| l.starts_with(prefix)).count();
            let mut parts = vec![];
            for (prefix, word) in [
                ("A ", "added"),
                ("M ", "changed"),
                ("D ", "deleted"),
                ("R ", "renamed"),
                ("C ", "conflict copies"),
                ("X ", "conflicts marked"),
            ] {
                let n = count(prefix);
                if n > 0 {
                    parts.push(format!("{n} {word}"));
                }
            }
            format!("{device}: {}", parts.join(", "))
        });
        let message = format!("{summary}\n\n{}\n", work.log.join("\n"));
        let email = format!("{}@vaultsync", store::file_key(device).to_lowercase());
        self.git.commit_changes(
            head,
            &set,
            &remove,
            &message,
            &Author {
                name: device,
                email: &email,
            },
        )
    }

    // ---- quarantine ---------------------------------------------------------

    fn quarantine(
        &self,
        device: &str,
        req: &PushRequest,
        head: Option<&str>,
        before: &Tree,
        work: &Work,
        reason: &str,
    ) -> Result<VaultError> {
        let id = format!(
            "{}-{}",
            chrono::Local::now().format("%Y%m%d-%H%M%S"),
            store::file_key(device)
        );
        let mut req = req.clone();
        req.message = Some(format!("{device}: accepted quarantined push {id}"));
        let commit = self.commit(head, before, work, device, &req)?;
        let rec = QuarantineRecord {
            id: id.clone(),
            device: device.to_string(),
            created: store::now_rfc3339(),
            reason: reason.to_string(),
            commit: commit.clone(),
            request: req,
        };
        if let Some(c) = &commit {
            self.git.update_ref(&rec.refname(), c, None)?;
        }
        store::write_json(&self.layout.quarantine(&id), &rec)?;
        self.stop_device(
            device,
            &format!("{reason}. Review with `vaultctl quarantine show {id}`."),
        )?;
        tracing::warn!(device, id, reason, "push quarantined");
        Ok(VaultError::Quarantined {
            id,
            reason: reason.to_string(),
        })
    }

    pub fn quarantined(&self) -> Result<Vec<QuarantineRecord>> {
        store::list_quarantine(&self.layout)
    }

    pub fn quarantine_record(&self, id: &str) -> Result<QuarantineRecord> {
        store::read_json(&self.layout.quarantine(id))?
            .ok_or_else(|| anyhow!("no quarantined push {id:?}"))
    }

    /// Applies a quarantined push to main as if the guard had not tripped.
    pub fn accept_quarantine(&self, id: &str) -> VResult<PushResponse> {
        let _lock = self.lock()?;
        let rec = self.quarantine_record(id)?;
        let resp = self.apply(&rec.device, &rec.request, true)?;
        self.finish_quarantine(&rec, false)?;
        Ok(resp)
    }

    /// Drops a quarantined push. The commit stays reachable at
    /// refs/rejected/<id>, and the device is told to start over so it gets
    /// back what it deleted.
    pub fn reject_quarantine(&self, id: &str) -> Result<()> {
        let _lock = self.lock()?;
        let rec = self.quarantine_record(id)?;
        if let Some(c) = &rec.commit {
            self.git
                .update_ref(&format!("refs/rejected/{id}"), c, None)?;
        }
        store::atomic_write(&self.layout.reset(&rec.device), id.as_bytes())?;
        self.finish_quarantine(&rec, true)
    }

    fn finish_quarantine(&self, rec: &QuarantineRecord, remove_uploads: bool) -> Result<()> {
        if rec.commit.is_some() {
            self.git.delete_ref(&rec.refname())?;
        }
        std::fs::remove_file(self.layout.quarantine(&rec.id))?;
        if remove_uploads {
            self.cleanup_uploads(&rec.request)?;
        }
        if !self.quarantined()?.iter().any(|q| q.device == rec.device) {
            self.resume_device(&rec.device)?;
        }
        Ok(())
    }

    // ---- uploads ------------------------------------------------------------

    fn quarantined_shas(&self) -> Result<BTreeSet<String>> {
        let mut s = BTreeSet::new();
        for q in self.quarantined()? {
            for c in q.request.changes {
                if let PushChange::Upsert { sha256, .. } | PushChange::Rename { sha256, .. } = c {
                    s.insert(sha256);
                }
            }
        }
        Ok(s)
    }

    fn cleanup_uploads(&self, req: &PushRequest) -> Result<()> {
        let keep = self.quarantined_shas()?;
        for c in &req.changes {
            if let PushChange::Upsert { sha256, .. } | PushChange::Rename { sha256, .. } = c {
                if !keep.contains(sha256) {
                    let _ = std::fs::remove_file(self.layout.upload(sha256));
                }
            }
        }
        Ok(())
    }

    /// Removes uploads older than `max_age` that no quarantined push needs.
    pub fn prune_uploads(&self, max_age: std::time::Duration) -> Result<usize> {
        let keep = self.quarantined_shas()?;
        let mut n = 0;
        for dir in [self.layout.uploads(), self.layout.upload_tmp()] {
            for e in std::fs::read_dir(&dir)? {
                let e = e?;
                let meta = e.metadata()?;
                if !meta.is_file() {
                    continue;
                }
                let name = e.file_name().to_string_lossy().to_string();
                let old = meta
                    .modified()?
                    .elapsed()
                    .map(|a| a > max_age)
                    .unwrap_or(false);
                if old && !keep.contains(&name) {
                    std::fs::remove_file(e.path())?;
                    n += 1;
                }
            }
        }
        Ok(n)
    }

    // ---- import, export, checks ---------------------------------------------

    /// Puts a file's bytes in the upload area and returns its sha256.
    pub fn stage_upload_file(&self, src: &std::path::Path) -> Result<(String, u64)> {
        let (sha, size) = store::sha256_file(src)?;
        let dest = self.layout.upload(&sha);
        if !dest.exists() {
            let tmp = tempfile::NamedTempFile::new_in(self.layout.upload_tmp())?;
            std::fs::copy(src, tmp.path())?;
            tmp.persist(&dest)?;
        }
        Ok((sha, size))
    }

    /// Writes the tree at `rev` into `dest`, with attachments resolved from
    /// LFS. Used for restores and for comparing against a vault copy.
    pub fn export(&self, rev: &str, dest: &std::path::Path) -> Result<usize> {
        let commit = self
            .git
            .resolve(rev)?
            .ok_or_else(|| anyhow!("unknown revision {rev}"))?;
        let mut tree = self.git.ls_tree(Some(&commit))?;
        tree.retain(|p, _| !paths::is_server_managed(p));
        let dates = Dates::load(&self.layout);
        for (path, e) in &tree {
            let out = dest.join(path);
            std::fs::create_dir_all(out.parent().unwrap())?;
            match self.lfs_ref(path, &e.oid)? {
                Some(r) => {
                    let obj = self
                        .lfs_object(&r.oid)
                        .ok_or_else(|| anyhow!("LFS object for {path} is missing"))?;
                    std::fs::copy(obj, &out)?;
                }
                None => std::fs::write(&out, self.git.cat_blob(&e.oid)?)?,
            }
            if let Some(ms) = dates.get(path, &e.oid).mtime {
                let at = std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms as u64);
                // (Not every disk can; the content is what counts.)
                let _ = std::fs::File::options()
                    .write(true)
                    .open(&out)
                    .and_then(|f| f.set_modified(at));
            }
        }
        Ok(tree.len())
    }

    /// Checks repo integrity and that every LFS object HEAD needs is present
    /// and matches its hash. Returns a list of problems.
    pub fn check(&self) -> Result<Vec<String>> {
        let mut problems = Vec::new();
        if let Err(e) = self.git.fsck() {
            problems.push(e.to_string());
        }
        let tree = self.tree()?;
        let files = tree.iter().map(|(p, e)| (p.as_str(), e.oid.as_str()));
        for (path, r) in self.lfs_refs(files)? {
            match self.lfs_object(&r.oid) {
                None => problems.push(format!("{path}: LFS object {} missing", r.oid)),
                Some(p) => {
                    let (sha, size) = store::sha256_file(&p)?;
                    if sha != r.oid || size != r.size {
                        problems.push(format!("{path}: LFS object {} is corrupt", r.oid));
                    }
                }
            }
        }
        Ok(problems)
    }
}

/// Whether any of `names` is not `from`.
fn other(names: &BTreeSet<String>, from: Option<&str>) -> bool {
    names.iter().any(|n| Some(n.as_str()) != from)
}

struct Work {
    tree: Tree,
    /// Folded path (see [`paths::fold`]) -> the paths in `tree`.
    names: BTreeMap<String, BTreeSet<String>>,
    results: Vec<PushResult>,
    log: Vec<String>,
}

impl Work {
    fn new(tree: Tree) -> Self {
        let mut names: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for p in tree.keys() {
            names.entry(paths::fold(p)).or_default().insert(p.clone());
        }
        Work {
            tree,
            names,
            results: vec![],
            log: vec![],
        }
    }

    fn insert(&mut self, path: &str, entry: Entry) {
        self.names
            .entry(paths::fold(path))
            .or_default()
            .insert(path.to_string());
        self.tree.insert(path.to_string(), entry);
    }

    fn remove(&mut self, path: &str) -> Option<Entry> {
        let key = paths::fold(path);
        if let Some(n) = self.names.get_mut(&key) {
            n.remove(path);
            if n.is_empty() {
                self.names.remove(&key);
            }
        }
        self.tree.remove(path)
    }

    /// The path under which the vault already holds this file. Phones and
    /// Macs can't keep `Trips/a.md` and `trips/a.md` apart, so two devices
    /// that each made one made the same file. `from`: the path it is being
    /// renamed from, which may well differ only in case.
    fn same_file(&self, path: &str, from: Option<&str>) -> String {
        if self.tree.contains_key(path) {
            return path.to_string();
        }
        self.names
            .get(&paths::fold(path))
            .and_then(|n| n.iter().find(|n| Some(n.as_str()) != from))
            .cloned()
            .unwrap_or_else(|| path.to_string())
    }

    /// Records what the device sent for `asked`, which was stored at `path`.
    fn finish(&mut self, asked: &str, path: &str, oid: String) {
        if asked != path {
            self.log
                .push(format!("F {asked} -> {path} (same name but for case)"));
            self.result(asked, Status::Moved, None, None, false);
        }
        self.mark_sent(asked, oid);
    }

    fn oid(&self, path: &str) -> Option<String> {
        self.tree.get(path).map(|e| e.oid.clone())
    }

    fn set(&mut self, path: &str, oid: &str) {
        let mode = self
            .tree
            .get(path)
            .map(|e| e.mode.clone())
            .unwrap_or_else(|| NEW_FILE_MODE.into());
        self.insert(
            path,
            Entry {
                mode,
                oid: oid.to_string(),
            },
        );
    }

    fn result(
        &mut self,
        path: &str,
        status: Status,
        blob: Option<String>,
        lfs: Option<LfsRef>,
        accepted: bool,
    ) {
        // A later step can change the same path (a rename's old path, a
        // conflict copy): keep only the last word on each path.
        // (What the device sent for it stays true.)
        let sent = self
            .results
            .iter()
            .find(|r| r.path == path)
            .and_then(|r| r.sent.clone());
        self.results.retain(|r| r.path != path);
        self.results.push(PushResult {
            path: path.to_string(),
            status,
            blob,
            lfs,
            accepted,
            sent,
            reason: None,
        });
    }

    fn block(&mut self, path: &str, why: String) {
        self.result(path, Status::Blocked, None, None, false);
        if let Some(r) = self.results.last_mut() {
            r.reason = Some(why);
        }
    }

    /// Records what the device sent for `path` (see [`PushResult::sent`]).
    fn mark_sent(&mut self, path: &str, oid: String) {
        if let Some(r) = self.results.iter_mut().find(|r| r.path == path) {
            r.sent = Some(oid);
        }
    }
}

/// Texts further apart than this count as unrelated.
const MAX_DISTANCE: usize = 4000;

/// How many bytes have to be removed and added to turn `a` into `b` (Myers'
/// greedy algorithm), or None if more than `max`.
pub fn edit_distance(a: &[u8], b: &[u8], max: usize) -> Option<usize> {
    let start = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let (a, b) = (&a[start..], &b[start..]);
    let end = a
        .iter()
        .rev()
        .zip(b.iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let (a, b) = (&a[..a.len() - end], &b[..b.len() - end]);
    let (n, m) = (a.len() as isize, b.len() as isize);
    let max = max.min(a.len() + b.len()) as isize;
    // far[k]: how far into `a` one gets on diagonal k = x - y.
    let mid = max + 1;
    let mut far = vec![0isize; 2 * max as usize + 3];
    for d in 0..=max {
        for k in (-d..=d).step_by(2) {
            let at = (mid + k) as usize;
            let mut x = if k == -d || (k != d && far[at - 1] < far[at + 1]) {
                far[at + 1]
            } else {
                far[at - 1] + 1
            };
            while x < n && x - k < m && a[x as usize] == b[(x - k) as usize] {
                x += 1;
            }
            far[at] = x;
            if x >= n && x - k >= m {
                return Some(d as usize);
            }
        }
    }
    None
}

/// Both sides only added text at the end (a daily note or a log written
/// on two devices): keep the base, then the server's addition, then the
/// device's. git's merge would call this a conflict. Not used when the
/// base is empty, or when they went on typing its unfinished last line:
/// then the additions are no lines of their own.
pub fn append_merge(base: &[u8], ours: &[u8], theirs: &[u8]) -> Option<Vec<u8>> {
    // Two devices creating the same note (say, from a template) is not an
    // append; that stays a conflict copy.
    if base.is_empty()
        || !ours.starts_with(base)
        || !theirs.starts_with(base)
        || ours.len() == base.len()
        || theirs.len() == base.len()
    {
        return None;
    }
    // One side already has all of the other's text: nothing to add.
    if theirs.starts_with(ours) {
        return Some(theirs.to_vec());
    }
    if ours.starts_with(theirs) {
        return Some(ours.to_vec());
    }
    let own_line = |text: &[u8]| {
        let added = &text[base.len()..];
        base.ends_with(b"\n") || added.starts_with(b"\n") || added.starts_with(b"\r\n")
    };
    if !own_line(ours) || !own_line(theirs) {
        return None;
    }
    let mut out = ours.to_vec();
    if !out.ends_with(b"\n") {
        out.push(b'\n');
    }
    // Lines both added first are kept once, as git does. A device killed
    // right after writing a download still names the version before it as its
    // base, so what it downloaded looks like its own addition.
    let same = ours.iter().zip(theirs).take_while(|(a, b)| a == b).count();
    let lines = ours[..same]
        .iter()
        .rposition(|&c| c == b'\n')
        .map_or(0, |i| i + 1);
    let tail = &theirs[lines.max(base.len())..];
    out.extend_from_slice(tail);
    Some(out)
}

/// For two versions of a note with no common base (a device that started
/// over, or a restored server): if every line of one is in the other, in
/// order, the fuller one loses nothing, so no conflict is needed.
pub fn fuller_version(ours: &[u8], theirs: &[u8]) -> Option<Vec<u8>> {
    fn contains(all: &[u8], part: &[u8]) -> bool {
        let part = part.strip_suffix(b"\n").unwrap_or(part);
        let mut lines = all.split(|b| *b == b'\n');
        guard::is_blank(part)
            || part
                .split(|b| *b == b'\n')
                .all(|want| lines.any(|have| have == want))
    }
    if contains(ours, theirs) {
        Some(ours.to_vec())
    } else if contains(theirs, ours) {
        Some(theirs.to_vec())
    } else {
        None
    }
}

/// For tests and tools: the server's view of the files as path -> blob.
pub fn tree_oids(tree: &Tree) -> BTreeMap<String, String> {
    tree.iter()
        .map(|(p, e)| (p.clone(), e.oid.clone()))
        .collect()
}
