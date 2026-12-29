//! The data directory and the small files vaultd keeps beside the repo.
//!
//! ```text
//! <data>/repo.git/                 bare git repo (the vault's history)
//! <data>/repo.git/lfs/objects/     git-lfs objects, where `git lfs push` looks
//! <data>/uploads/<sha256>          file bodies uploaded before a push
//! <data>/devices.json              device names and token hashes (vaultctl)
//! <data>/state/devices/<name>.json last seen / last push per device (vaultd)
//! <data>/state/receipts/<name>.json  outcome of the device's last push
//! <data>/state/mirror.json         last GitHub mirror result
//! <data>/stopped/<name>            present while a device is stopped
//! <data>/reset/<name>              device must start over on its next sync
//! <data>/quarantine/<id>.json      pushes held back by a safety guard
//! <data>/server-id                 random id of this repo
//! <data>/lock                      held while the repo is written
//! ```

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use vaultd_core::protocol::{LfsRef, PushRequest, PushResponse};

#[derive(Debug, Clone)]
pub struct Layout {
    pub root: PathBuf,
}

impl Layout {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }
    pub fn repo(&self) -> PathBuf {
        self.root.join("repo.git")
    }
    pub fn lfs_objects(&self) -> PathBuf {
        self.repo().join("lfs").join("objects")
    }
    pub fn lfs_object(&self, oid: &str) -> PathBuf {
        self.lfs_objects()
            .join(&oid[0..2])
            .join(&oid[2..4])
            .join(oid)
    }
    pub fn uploads(&self) -> PathBuf {
        self.root.join("uploads")
    }
    pub fn upload(&self, sha: &str) -> PathBuf {
        self.uploads().join(sha)
    }
    pub fn upload_tmp(&self) -> PathBuf {
        self.uploads().join("tmp")
    }
    pub fn devices_file(&self) -> PathBuf {
        self.root.join("devices.json")
    }
    pub fn device_state(&self, name: &str) -> PathBuf {
        self.root
            .join("state")
            .join("devices")
            .join(format!("{}.json", file_key(name)))
    }
    pub fn receipt(&self, name: &str) -> PathBuf {
        self.root
            .join("state")
            .join("receipts")
            .join(format!("{}.json", file_key(name)))
    }
    pub fn dates(&self) -> PathBuf {
        self.root.join("state").join("dates.json")
    }
    pub fn mirror_state(&self) -> PathBuf {
        self.root.join("state").join("mirror.json")
    }
    pub fn stopped(&self, name: &str) -> PathBuf {
        self.root.join("stopped").join(file_key(name))
    }
    pub fn reset(&self, name: &str) -> PathBuf {
        self.root.join("reset").join(file_key(name))
    }
    pub fn quarantine_dir(&self) -> PathBuf {
        self.root.join("quarantine")
    }
    pub fn quarantine(&self, id: &str) -> PathBuf {
        self.quarantine_dir().join(format!("{id}.json"))
    }
    pub fn server_id(&self) -> PathBuf {
        self.root.join("server-id")
    }
    pub fn lock(&self) -> PathBuf {
        self.root.join("lock")
    }

    pub fn create_dirs(&self) -> Result<()> {
        for d in [
            self.uploads(),
            self.upload_tmp(),
            self.root.join("state").join("devices"),
            self.root.join("stopped"),
            self.root.join("reset"),
            self.quarantine_dir(),
        ] {
            std::fs::create_dir_all(&d).with_context(|| format!("creating {}", d.display()))?;
        }
        Ok(())
    }
}

/// A device name as a file name.
pub fn file_key(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn is_git_oid(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64)
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn sha256_file(path: &Path) -> Result<(String, u64)> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    let mut n = 0u64;
    loop {
        let k = f.read(&mut buf)?;
        if k == 0 {
            break;
        }
        n += k as u64;
        h.update(&buf[..k]);
    }
    Ok((hex::encode(h.finalize()), n))
}

/// Write to a temp file in the same folder, then rename over the target.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path.parent().context("no parent dir")?;
    std::fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    std::io::Write::write_all(&mut tmp, bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    sync_dir(dir)
}

/// Makes a rename or a new file in `dir` survive a power cut.
pub fn sync_dir(dir: &Path) -> Result<()> {
    std::fs::File::open(dir)?.sync_all()?;
    Ok(())
}

pub fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    atomic_write(path, &serde_json::to_vec_pretty(value)?)
}

pub fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<Option<T>> {
    match std::fs::read(path) {
        Ok(b) => Ok(Some(
            serde_json::from_slice(&b).with_context(|| format!("parsing {}", path.display()))?,
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

// ---- git-lfs pointers -------------------------------------------------------

pub fn lfs_pointer(r: &LfsRef) -> String {
    format!(
        "version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize {}\n",
        r.oid, r.size
    )
}

pub fn parse_lfs_pointer(bytes: &[u8]) -> Option<LfsRef> {
    if bytes.len() > 1024 {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let mut lines = text.lines();
    if !lines
        .next()?
        .starts_with("version https://git-lfs.github.com/spec/")
    {
        return None;
    }
    let (mut oid, mut size) = (None, None);
    for l in lines {
        if let Some(o) = l.strip_prefix("oid sha256:") {
            oid = Some(o.trim().to_string());
        } else if let Some(s) = l.strip_prefix("size ") {
            size = s.trim().parse().ok();
        }
    }
    let oid = oid.filter(|o| is_sha256_hex(o))?;
    Some(LfsRef { oid, size: size? })
}

// ---- devices ----------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Registry {
    pub devices: Vec<DeviceRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceRecord {
    pub name: String,
    pub token_sha256: String,
    pub created: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DeviceState {
    pub last_seen: Option<String>,
    pub last_push: Option<String>,
    pub last_head: Option<String>,
}

impl Registry {
    pub fn load(layout: &Layout) -> Result<Self> {
        Ok(read_json(&layout.devices_file())?.unwrap_or_default())
    }

    pub fn save(&self, layout: &Layout) -> Result<()> {
        write_json(&layout.devices_file(), self)
    }

    pub fn find_by_token(&self, token: &str) -> Option<&DeviceRecord> {
        let h = sha256_hex(token.as_bytes());
        self.devices
            .iter()
            .find(|d| constant_time_eq(d.token_sha256.as_bytes(), h.as_bytes()))
    }

    /// Adds a device and returns its new token.
    pub fn add(&mut self, name: &str) -> Result<String> {
        let name = name.trim();
        if name.is_empty() || name.len() > 64 {
            bail!("device name must be 1 to 64 characters");
        }
        if self
            .devices
            .iter()
            // (Names that differ only in punctuation would share state files.)
            .any(|d| file_key(&d.name).eq_ignore_ascii_case(&file_key(name)))
        {
            bail!("a device named {name:?} (or too much like it) already exists");
        }
        let token = new_token();
        self.devices.push(DeviceRecord {
            name: name.to_string(),
            token_sha256: sha256_hex(token.as_bytes()),
            created: now_rfc3339(),
        });
        Ok(token)
    }

    pub fn remove(&mut self, name: &str) -> bool {
        let before = self.devices.len();
        self.devices.retain(|d| d.name != name);
        before != self.devices.len()
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn new_token() -> String {
    let bytes: [u8; 32] = rand::random();
    format!("vs_{}", hex::encode(bytes))
}

pub fn now_rfc3339() -> String {
    chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, false)
}

/// What a device's last push did, kept so the device can ask again when the
/// response never reached it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Receipt {
    pub id: String,
    pub response: PushResponse,
}

// ---- quarantine -------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuarantineRecord {
    pub id: String,
    pub device: String,
    pub created: String,
    pub reason: String,
    /// The push as a commit on refs/quarantine/<id>, for review with git.
    pub commit: Option<String>,
    pub request: PushRequest,
}

impl QuarantineRecord {
    pub fn refname(&self) -> String {
        format!("refs/quarantine/{}", self.id)
    }
}

pub fn list_quarantine(layout: &Layout) -> Result<Vec<QuarantineRecord>> {
    let mut out = Vec::new();
    let dir = layout.quarantine_dir();
    if !dir.exists() {
        return Ok(out);
    }
    for e in std::fs::read_dir(dir)? {
        let p = e?.path();
        if p.extension().is_some_and(|x| x == "json") {
            if let Some(r) = read_json::<QuarantineRecord>(&p)? {
                out.push(r);
            }
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MirrorState {
    pub last_attempt: Option<String>,
    pub last_ok: Option<String>,
    pub last_ok_head: Option<String>,
    pub last_error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pointer_roundtrip() {
        let r = LfsRef {
            oid: "a".repeat(64),
            size: 12,
        };
        assert_eq!(parse_lfs_pointer(lfs_pointer(&r).as_bytes()), Some(r));
        assert_eq!(parse_lfs_pointer(b"hello"), None);
    }

    #[test]
    fn tokens() {
        let mut reg = Registry::default();
        let t = reg.add("iPhone").unwrap();
        assert!(reg.add("iphone").is_err());
        reg.add("My Mac").unwrap();
        assert!(reg.add("my_mac").is_err());
        assert_eq!(reg.find_by_token(&t).unwrap().name, "iPhone");
        assert!(reg.find_by_token("nope").is_none());
    }
}
