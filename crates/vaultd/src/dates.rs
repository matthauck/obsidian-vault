//! When files were created and last changed, for sorting in Obsidian.
//!
//! Only extra information, kept outside git in `state/dates.json`: nothing
//! about it decides which version of a file wins, and losing it, or failing
//! to write it, never stops a sync.

use crate::git::Tree;
use crate::store::{self, Layout};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use vaultd_core::paths;
use vaultd_core::protocol::{FileDates, PushChange, PushRequest, PushResult};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Entry {
    /// The version `mtime` belongs to.
    blob: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mtime: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ctime: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Dates(BTreeMap<String, Entry>);

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// A date that can be true: a device's clock may be ahead, and a disk that
/// doesn't know when a file was created says 0.
fn sane(t: Option<i64>) -> Option<i64> {
    t.filter(|t| *t > 0).map(|t| t.min(now()))
}

fn oldest(dates: impl IntoIterator<Item = Option<i64>>) -> Option<i64> {
    dates.into_iter().flatten().min()
}

impl Dates {
    /// Never fails: without them, files are listed without dates.
    pub fn load(layout: &Layout) -> Self {
        store::read_json(&layout.dates())
            .unwrap_or_else(|e| {
                tracing::warn!(error = %e, "the file dates can't be read");
                None
            })
            .unwrap_or_default()
    }

    /// To change and save. A damaged file is put aside and dates start over;
    /// one that can't be read just now is left alone.
    fn load_to_change(layout: &Layout) -> Result<Self> {
        let path = layout.dates();
        match store::read_json(&path) {
            Ok(d) => Ok(d.unwrap_or_default()),
            Err(e) if e.downcast_ref::<serde_json::Error>().is_some() => {
                tracing::warn!(error = %e, "the file dates are damaged; starting over");
                std::fs::rename(&path, path.with_extension("json.bad"))?;
                Ok(Self::default())
            }
            Err(e) => Err(e),
        }
    }

    fn save(&self, layout: &Layout) -> Result<()> {
        store::atomic_write(&layout.dates(), &serde_json::to_vec(self)?)
    }

    pub fn get(&self, path: &str, blob: &str) -> FileDates {
        match self.0.get(path) {
            Some(e) => FileDates {
                mtime: e.mtime.filter(|_| e.blob == blob),
                ctime: e.ctime,
            },
            None => FileDates::default(),
        }
    }

    /// Takes over the dates in a push that turned `before` into `after`.
    fn record(&mut self, before: &Tree, after: &Tree, req: &PushRequest, results: &[PushResult]) {
        struct Sent<'a> {
            path: &'a str,
            from: Option<&'a str>,
            blob: &'a str,
            dates: FileDates,
        }
        let blobs: BTreeMap<&str, &str> = results
            .iter()
            .filter_map(|r| Some((r.path.as_str(), r.sent.as_deref()?)))
            .collect();
        let mut by_blob: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
        let mut by_path = BTreeMap::new();
        let mut sent = Vec::new();
        for c in &req.changes {
            let (path, from, dates) = match c {
                PushChange::Upsert { path, dates, .. } => (path, None, dates),
                PushChange::Rename {
                    path, from, dates, ..
                } => (path, Some(from.as_str()), dates),
                PushChange::Delete { .. } => continue,
            };
            let Some(blob) = blobs.get(path.as_str()) else {
                continue; // blocked
            };
            by_blob.entry(blob).or_default().push(sent.len());
            by_path.insert(path.as_str(), sent.len());
            sent.push(Sent {
                path,
                from,
                blob,
                dates: *dates,
            });
        }
        let old = self.0.clone();
        let created = |p: &str| old.get(p).and_then(|e| e.ctime);
        for (path, e) in after {
            if paths::is_server_managed(path) {
                continue;
            }
            let changed = before.get(path).map(|b| &b.oid) != Some(&e.oid);
            if !changed && old.get(path).is_some_and(|d| d.blob == e.oid) {
                continue;
            }
            // The change that brought exactly this content (also to a
            // conflict copy), or one that was merged into it.
            let exact = by_blob.get(e.oid.as_str()).map(|v| {
                let i = v.iter().find(|i| sent[**i].path == path);
                &sent[*i.unwrap_or(&v[0])]
            });
            if !changed && exact.is_none_or(|s| s.path != path) {
                continue;
            }
            let source = exact.or_else(|| by_path.get(path.as_str()).map(|i| &sent[*i]));
            let (sent_ctime, was) = match source {
                Some(s) => (sane(s.dates.ctime), s.from.unwrap_or(s.path)),
                None => (None, path.as_str()),
            };
            // An edit can land on the name the file has by now.
            let here = match source {
                Some(s) if s.from.is_some() => None,
                _ => created(path).filter(|_| before.contains_key(path)),
            };
            let entry = Entry {
                blob: e.oid.clone(),
                // Merged just now, or sent without a date.
                mtime: exact.and_then(|s| sane(s.dates.mtime)).or(Some(now())),
                ctime: oldest([sent_ctime, created(was), here]),
            };
            debug_assert_eq!(exact.map_or(e.oid.as_str(), |s| s.blob), e.oid);
            self.0.insert(path.clone(), entry);
        }
        self.0.retain(|p, _| after.contains_key(p));
    }
}

/// [`Dates::record`], saved. A failure is only logged.
pub fn record(
    layout: &Layout,
    before: &Tree,
    after: &Tree,
    req: &PushRequest,
    results: &[PushResult],
) {
    let saved = Dates::load_to_change(layout).and_then(|old| {
        let mut new = old.clone();
        new.record(before, after, req, results);
        if new != old {
            new.save(layout)?;
        }
        Ok(())
    });
    if let Err(e) = saved {
        tracing::warn!(error = %e, "the file dates can't be saved");
    }
}

/// Dates a device knows and the server doesn't (say, after it was rebuilt
/// from the mirror). What is known already stays.
pub fn fill(
    layout: &Layout,
    tree: &Tree,
    known: &[vaultd_core::protocol::KnownDates],
) -> Result<()> {
    let old = Dates::load_to_change(layout)?;
    let mut new = old.clone();
    for k in known {
        if tree.get(&k.path).map(|e| &e.oid) != Some(&k.blob)
            || old.0.get(&k.path).is_some_and(|e| e.blob == k.blob)
        {
            continue;
        }
        let ctime = old.0.get(&k.path).and_then(|e| e.ctime);
        new.0.insert(
            k.path.clone(),
            Entry {
                blob: k.blob.clone(),
                mtime: sane(k.dates.mtime),
                ctime: oldest([sane(k.dates.ctime), ctime]),
            },
        );
    }
    if new != old {
        new.save(layout)?;
    }
    Ok(())
}
