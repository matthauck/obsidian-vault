//! JSON types exchanged between the plugin and vaultd. See docs/PROTOCOL.md.
//!
//! The TypeScript mirror of these types lives in plugin/src/core/protocol.ts;
//! the plugin's end-to-end tests run it against a real vaultd.

use serde::{Deserialize, Serialize};

/// Bumped on any incompatible change. Client and server refuse to sync
/// with a different version instead of guessing.
pub const PROTOCOL_VERSION: u32 = 1;

/// `GET /api/v1/hello`
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Hello {
    pub protocol: u32,
    pub server_version: String,
    /// Random id created when the repo was initialised. A client that sees a
    /// different id than the one it last synced with starts over safely.
    pub server_id: String,
    pub device: String,
    pub head: Option<String>,
    /// Set when this device has been stopped by a safety guard.
    pub stopped: Option<String>,
    /// The device must forget what it knows and start over with a full
    /// listing (set after a quarantined push is rejected, so the device gets
    /// back what it deleted).
    #[serde(default)]
    pub reset: bool,
    /// Largest file the server accepts, so a device can leave out a bigger
    /// one instead of failing the whole sync on it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_upload_bytes: Option<u64>,
    /// Something the owner should look at (the mirror keeps failing).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

/// A git-lfs object: sha256 of the content and its size.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LfsRef {
    pub oid: String,
    pub size: u64,
}

/// When a file was last changed and created (ms since 1970), as far as known.
/// Only for show: no version of a file is ever chosen by its date.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileDates {
    #[serde(
        default,
        deserialize_with = "date",
        skip_serializing_if = "Option::is_none"
    )]
    pub mtime: Option<i64>,
    #[serde(
        default,
        deserialize_with = "date",
        skip_serializing_if = "Option::is_none"
    )]
    pub ctime: Option<i64>,
}

/// A date that makes no sense is no date, not a reason to refuse a push.
fn date<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
    Ok(serde_json::Value::deserialize(d)?.as_i64())
}

/// `POST /api/v1/dates`: dates of files the server listed without any.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DatesRequest {
    pub files: Vec<KnownDates>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnownDates {
    pub path: String,
    pub blob: String,
    #[serde(flatten)]
    pub dates: FileDates,
}

/// One entry of `GET /api/v1/changes`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum RemoteChange {
    Upsert {
        path: String,
        /// git blob id at this path (for LFS files, the pointer's blob id).
        blob: String,
        /// Size of the file content (for LFS files, the real file size).
        size: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lfs: Option<LfsRef>,
        #[serde(flatten)]
        dates: FileDates,
    },
    Delete {
        path: String,
    },
}

impl RemoteChange {
    pub fn path(&self) -> &str {
        match self {
            RemoteChange::Upsert { path, .. } | RemoteChange::Delete { path } => path,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChangesResponse {
    pub head: Option<String>,
    /// True when this is a full listing (no `since`, or `since` unknown):
    /// any file the client tracks that is not listed is gone on the server.
    pub full: bool,
    pub changes: Vec<RemoteChange>,
}

/// One change in a push. File bodies are uploaded first with
/// `PUT /api/v1/upload/{sha256}`, then referenced here by sha256.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum PushChange {
    Upsert {
        path: String,
        /// Server blob the device last saw at this path; None for a new file.
        base: Option<String>,
        /// Blobs the device had until a moment ago (oldest first), when it
        /// downloaded `base`. An open editor may have saved text made from one
        /// (see `nearest_base` in vaultd).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        prev: Vec<String>,
        sha256: String,
        size: u64,
        #[serde(flatten)]
        dates: FileDates,
    },
    Delete {
        path: String,
        base: String,
    },
    Rename {
        from: String,
        path: String,
        /// Server blob the device last saw at `from`.
        base: String,
        /// As for `Upsert`.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        prev: Vec<String>,
        sha256: String,
        size: u64,
        #[serde(flatten)]
        dates: FileDates,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PushRequest {
    pub protocol: u32,
    /// Random id chosen by the device. If the response gets lost, the device
    /// asks for it again with `GET /api/v1/push/{id}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub changes: Vec<PushChange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    /// The device's change is now on the server as sent.
    Applied,
    /// The server already had exactly this.
    Unchanged,
    /// Merged with changes from another device; the device must download.
    Merged,
    /// The device deleted the file but another device edited it, so the edit
    /// was kept. The device must download it again.
    Kept,
    /// Real conflict in a note: both versions are in the note between
    /// git-style markers. The device must download it.
    Marked,
    /// Real conflict in any other file: the server's version stays at this
    /// path.
    Conflict,
    /// The device's version, saved beside the conflicting file.
    ConflictCopy,
    /// Another device renamed this file; the device's edit was applied at
    /// the new name, and this path is gone.
    Moved,
    /// Not stored; `reason` says why. The device keeps its file, and nothing
    /// about it changed on the server.
    Blocked,
}

/// What is at a path on the server after the push.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PushResult {
    pub path: String,
    pub status: Status,
    /// Blob now at the path; None if the path is absent.
    pub blob: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lfs: Option<LfsRef>,
    /// True when the server's content at this path is exactly what the
    /// device sent (or, for a delete, the path is gone as asked).
    pub accepted: bool,
    /// Blob id of what the device sent for this path. If the device's file
    /// moved on before it could take the server's version, this is the right
    /// merge base for its next push.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PushResponse {
    pub head: Option<String>,
    pub results: Vec<PushResult>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MissingRequest {
    pub sha256: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MissingResponse {
    pub missing: Vec<String>,
}

/// Body of every non-2xx response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorBody {
    /// Machine-readable: bad_request, unauthorized, stopped, quarantined,
    /// missing_upload, not_found, too_large, internal.
    pub error: String,
    pub message: String,
}
