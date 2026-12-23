//! What happens to one file when a device pushes a change to it.
//!
//! The rules, in plain words:
//! - If the server still has what the device last saw, the change applies.
//! - If the device's content is already on the server, nothing changes.
//! - An edit beats a delete: a file edited on one device and deleted on the
//!   other stays.
//! - If both sides edited, text is merged three-way against the version the
//!   device started from. If that merge conflicts, or the file is binary, the
//!   version that reached the server first stays at the path and the
//!   device's version is saved beside it as a conflict file.
//!
//! These functions only decide; the caller does the merge and the writes.

/// A blob id. `None` means "no file at this path".
pub type Blob<'a> = Option<&'a str>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpsertPlan {
    /// The server already has the device's content.
    Unchanged,
    /// Write the device's content at the path.
    Apply,
    /// Both changed the file: try a three-way merge (text only). If the merge
    /// is not clean, keep the server's version and add a conflict copy.
    Merge,
    /// Both changed a binary file: keep the server's version and add a
    /// conflict copy with the device's.
    Conflict,
}

/// `cur`: blob on the server now. `base`: blob the device last saw.
/// `new`: blob of the device's content.
pub fn plan_upsert(cur: Blob, base: Blob, new: &str, mergeable: bool) -> UpsertPlan {
    match cur {
        Some(c) if c == new => UpsertPlan::Unchanged,
        _ if cur == base => UpsertPlan::Apply,
        // Deleted on the server, edited on the device: the edit wins.
        None => UpsertPlan::Apply,
        Some(_) if mergeable => UpsertPlan::Merge,
        Some(_) => UpsertPlan::Conflict,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeletePlan {
    /// Already gone.
    Unchanged,
    Remove,
    /// Edited elsewhere since the device saw it: keep the edit.
    Keep,
}

pub fn plan_delete(cur: Blob, base: &str) -> DeletePlan {
    match cur {
        None => DeletePlan::Unchanged,
        Some(c) if c == base => DeletePlan::Remove,
        Some(_) => DeletePlan::Keep,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenamePlan {
    /// Remove `from` (if present) and resolve `to` as an upsert with the
    /// given current/base blobs.
    Move {
        to_cur_is_from: bool,
        base_for_to: Option<String>,
    },
    /// `from` changed on the server and `to` is already taken: leave `from`
    /// alone (so its edit is not lost) and resolve `to` as a new file.
    KeepFromAndCreate,
}

/// `cur_from`: blob at the old path now. `cur_to`: blob at the new path now.
/// `base`: blob the device last saw at the old path.
pub fn plan_rename(cur_from: Blob, cur_to: Blob, base: &str) -> RenamePlan {
    match cur_from {
        // Nobody else touched the old path (or it is already gone): a plain
        // move. The new path is resolved as a new file, so a name collision
        // with another device's new file becomes a conflict copy.
        None => RenamePlan::Move {
            to_cur_is_from: false,
            base_for_to: None,
        },
        Some(c) if c == base => RenamePlan::Move {
            to_cur_is_from: false,
            base_for_to: None,
        },
        // Edited on the server, renamed (maybe also edited) on the device:
        // the edit follows the file to its new name via a three-way merge.
        Some(_) if cur_to.is_none() => RenamePlan::Move {
            to_cur_is_from: true,
            base_for_to: Some(base.to_string()),
        },
        Some(_) => RenamePlan::KeepFromAndCreate,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upsert_table() {
        use UpsertPlan::*;
        // new file
        assert_eq!(plan_upsert(None, None, "n", true), Apply);
        // ordinary edit
        assert_eq!(plan_upsert(Some("b"), Some("b"), "n", true), Apply);
        // same content already there
        assert_eq!(plan_upsert(Some("n"), Some("b"), "n", true), Unchanged);
        assert_eq!(plan_upsert(Some("n"), None, "n", true), Unchanged);
        // deleted on server, edited on device: edit wins
        assert_eq!(plan_upsert(None, Some("b"), "n", true), Apply);
        // both edited
        assert_eq!(plan_upsert(Some("x"), Some("b"), "n", true), Merge);
        assert_eq!(plan_upsert(Some("x"), Some("b"), "n", false), Conflict);
        // both created the same path
        assert_eq!(plan_upsert(Some("x"), None, "n", true), Merge);
    }

    #[test]
    fn delete_table() {
        assert_eq!(plan_delete(None, "b"), DeletePlan::Unchanged);
        assert_eq!(plan_delete(Some("b"), "b"), DeletePlan::Remove);
        assert_eq!(plan_delete(Some("x"), "b"), DeletePlan::Keep);
    }

    #[test]
    fn rename_table() {
        assert_eq!(
            plan_rename(Some("b"), None, "b"),
            RenamePlan::Move {
                to_cur_is_from: false,
                base_for_to: None
            }
        );
        assert_eq!(
            plan_rename(Some("x"), None, "b"),
            RenamePlan::Move {
                to_cur_is_from: true,
                base_for_to: Some("b".into())
            }
        );
        assert_eq!(
            plan_rename(Some("x"), Some("y"), "b"),
            RenamePlan::KeepFromAndCreate
        );
        assert_eq!(
            plan_rename(None, None, "b"),
            RenamePlan::Move {
                to_cur_is_from: false,
                base_for_to: None
            }
        );
    }
}
