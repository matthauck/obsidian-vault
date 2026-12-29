//! Admin CLI for vaultd. Run it on the NAS against the same data directory,
//! e.g. `docker exec vaultd vaultctl status`.

use anyhow::{bail, Context, Result};
use clap::{Parser, Subcommand};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use vaultd::store::{self, MirrorState, Registry};
use vaultd::Vault;
use vaultd_core::paths;
use vaultd_core::protocol::{FileDates, PushChange, PushRequest, Status, PROTOCOL_VERSION};

#[derive(Parser)]
#[command(version, about = "Admin CLI for vaultd")]
struct Cli {
    /// vaultd's data directory.
    #[arg(long, env = "VAULTD_DATA", default_value = "/data", global = true)]
    data: PathBuf,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Create an empty vault repo in the data directory.
    Init,
    /// Import a copy of a vault folder as one commit. Use a copy, never the
    /// live vault, and close Obsidian first.
    Import {
        folder: PathBuf,
        /// Name recorded as the commit's author.
        #[arg(long, default_value = "import")]
        device: String,
        /// Also take other plugins' settings (data.json), which often hold
        /// tokens. Matches the plugin's "Sync other plugins' settings".
        #[arg(long)]
        plugin_settings: bool,
        /// Go ahead although symbolic links are left out.
        #[arg(long)]
        skip_symlinks: bool,
        /// Import although the server already has notes. The folder's version
        /// then replaces the server's, also where a device wrote a newer one.
        #[arg(long)]
        overwrite: bool,
        /// A list of the notes' dates made on the Mac by
        /// scripts/list-dates.sh. Copying to another machine loses the dates
        /// files were created; this keeps them.
        #[arg(long)]
        dates: Option<PathBuf>,
    },
    /// Compare a folder with the server's files (after an import or a first
    /// sync). Exits non-zero on any difference.
    Verify {
        folder: PathBuf,
        #[arg(long, default_value = "main")]
        rev: String,
        /// Also compare other plugins' settings (data.json).
        #[arg(long)]
        plugin_settings: bool,
        /// Don't count symbolic links in the folder as differences.
        #[arg(long)]
        skip_symlinks: bool,
    },
    /// Write the files at a revision into a new folder (for restores).
    Export {
        dest: PathBuf,
        #[arg(long, default_value = "main")]
        rev: String,
    },
    /// Manage devices.
    #[command(subcommand)]
    Device(DeviceCmd),
    /// Show the last commit, devices, quarantine and mirror state.
    Status,
    /// Review pushes held back by the safety guards.
    #[command(subcommand)]
    Quarantine(QuarantineCmd),
    /// Let a stopped device sync again without changing anything.
    Resume { device: String },
    /// git fsck plus a hash check of every LFS object in use.
    Check,
}

#[derive(Subcommand)]
enum DeviceCmd {
    /// Add a device and print its token (shown once).
    Add {
        name: String,
    },
    List,
    Remove {
        name: String,
    },
}

#[derive(Subcommand)]
enum QuarantineCmd {
    List,
    /// Show what a quarantined push would change.
    Show {
        id: String,
    },
    /// Apply it to main after all.
    Accept {
        id: String,
    },
    /// Drop it. The device is told to start over and gets its files back.
    Reject {
        id: String,
    },
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.cmd {
        Cmd::Init => {
            Vault::init(&cli.data)?;
            println!("Created a vault repo in {}", cli.data.display());
        }
        Cmd::Import {
            folder,
            device,
            plugin_settings,
            skip_symlinks,
            overwrite,
            dates,
        } => {
            let vault = Vault::open(&cli.data)?;
            if !overwrite && vault.tree()?.keys().any(|p| !paths::is_server_managed(p)) {
                bail!("the server already has notes, maybe newer than this folder; pass --overwrite to replace them with the folder's versions");
            }
            let files = vault_files(&folder, plugin_settings, skip_symlinks)?;
            let dates = dates.map(|p| read_dates(&p)).transpose()?;
            import(&vault, &folder, &device, files, dates)?
        }
        Cmd::Verify {
            folder,
            rev,
            plugin_settings,
            skip_symlinks,
        } => verify(
            &Vault::open(&cli.data)?,
            &rev,
            plugin_settings,
            vault_files(&folder, plugin_settings, skip_symlinks)?,
        )?,
        Cmd::Export { dest, rev } => {
            if dest.exists() && std::fs::read_dir(&dest)?.next().is_some() {
                bail!("{} is not empty", dest.display());
            }
            let n = Vault::open(&cli.data)?.export(&rev, &dest)?;
            println!("Wrote {n} files to {}", dest.display());
        }
        Cmd::Device(d) => device(&cli.data, d)?,
        Cmd::Status => status(&Vault::open(&cli.data)?)?,
        Cmd::Quarantine(q) => quarantine(&Vault::open(&cli.data)?, q)?,
        Cmd::Resume { device } => {
            if Vault::open(&cli.data)?.resume_device(&device)? {
                println!("{device} can sync again.");
            } else {
                println!("{device} was not stopped.");
            }
        }
        Cmd::Check => {
            let problems = Vault::open(&cli.data)?.check()?;
            if problems.is_empty() {
                println!("OK: repo and LFS objects are intact.");
            } else {
                for p in &problems {
                    eprintln!("PROBLEM: {p}");
                }
                std::process::exit(1);
            }
        }
    }
    Ok(())
}

/// Files of a vault folder that vaultd should hold, by the path the server
/// stores them under. Prints what is renamed or left out.
fn vault_files(
    folder: &Path,
    plugin_settings: bool,
    skip_symlinks: bool,
) -> Result<BTreeMap<String, PathBuf>> {
    let mut w = Walk {
        root: folder,
        plugin_settings,
        files: BTreeMap::new(),
        renamed: vec![],
        links: vec![],
        seen: BTreeMap::new(),
    };
    w.dir(folder)?;
    for (from, to) in &w.renamed {
        println!("stored as {to:?} (as Obsidian shows it): {from:?}");
    }
    for l in &w.links {
        println!("symbolic link, not followed: {l}");
    }
    if !w.links.is_empty() && !skip_symlinks {
        bail!(
            "{} symbolic links would be left out; replace them with the real files, or pass --skip-symlinks",
            w.links.len()
        );
    }
    Ok(w.files)
}

struct Walk<'a> {
    root: &'a Path,
    plugin_settings: bool,
    files: BTreeMap<String, PathBuf>,
    renamed: Vec<(String, String)>,
    links: Vec<String>,
    /// Folded path -> file, to find names that differ only in case.
    seen: BTreeMap<String, PathBuf>,
}

impl Walk<'_> {
    fn dir(&mut self, dir: &Path) -> Result<()> {
        for e in std::fs::read_dir(dir).with_context(|| format!("reading {}", dir.display()))? {
            let e = e?;
            let p = e.path();
            let raw = p
                .strip_prefix(self.root)?
                .to_str()
                .with_context(|| format!("{} is not valid UTF-8; rename it", p.display()))?
                .to_string();
            let rel = paths::canonical(&raw);
            if skip(&rel, self.plugin_settings) {
                continue;
            }
            let ft = e.file_type()?;
            if ft.is_dir() {
                self.dir(&p)?;
            } else if ft.is_file() {
                self.files.insert(rel.clone(), p.clone());
                if let Some(other) = self.seen.insert(paths::fold(&rel), p.clone()) {
                    bail!(
                        "{} and {} have the same name to a phone or a Mac; rename one",
                        other.display(),
                        p.display()
                    );
                }
                if rel != raw {
                    self.renamed.push((raw, rel));
                }
            } else if ft.is_symlink() {
                self.links.push(raw);
            }
        }
        Ok(())
    }
}

/// The same default ignore rules the plugin uses (plugin/src/core/ignore.ts).
fn skip(rel: &str, plugin_settings: bool) -> bool {
    if let Some((id, "data.json")) = rel
        .strip_prefix(".obsidian/plugins/")
        .and_then(|r| r.split_once('/'))
    {
        // BRAT's settings hold a GitHub token.
        if !plugin_settings || id == "obsidian42-brat" {
            return true;
        }
    }
    let name = rel.rsplit('/').next().unwrap_or(rel);
    if matches!(name, ".DS_Store" | "Thumbs.db" | ".git" | ".trash") || name.ends_with(".icloud") {
        return true;
    }
    if rel.starts_with(".trash/") || rel == ".gitattributes" {
        return true;
    }
    // Hidden folders other than .obsidian are not part of the vault.
    if rel.starts_with('.') && !(rel == ".obsidian" || rel.starts_with(".obsidian/")) {
        return true;
    }
    matches!(
        rel,
        ".obsidian/workspace.json"
            | ".obsidian/workspace-mobile.json"
            | ".obsidian/workspaces.json"
            | ".obsidian/cache"
            | ".obsidian/community-plugins.json"
    ) || rel == ".obsidian/plugins/vaultsync"
        || rel.starts_with(".obsidian/plugins/vaultsync/")
}

fn file_dates(path: &Path) -> Result<FileDates> {
    let m = std::fs::metadata(path)?;
    let ms = |t: std::io::Result<std::time::SystemTime>| {
        let since = t.ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
        Some(since.as_millis() as i64)
    };
    let mtime = ms(m.modified());
    // A copy is created later than the original was last changed.
    let ctime = ms(m.created()).into_iter().chain(mtime).min();
    Ok(FileDates { mtime, ctime })
}

/// Reads what scripts/list-dates.sh wrote: `created TAB changed TAB ./path`,
/// in seconds. Other lines are left out (a name with a line break in, say,
/// the trash); `import` tells if that leaves a file without dates.
fn read_dates(list: &Path) -> Result<BTreeMap<String, FileDates>> {
    let text =
        std::fs::read_to_string(list).with_context(|| format!("reading {}", list.display()))?;
    let mut out = BTreeMap::new();
    for line in text.split('\n') {
        let mut parts = line.splitn(3, '\t');
        let mut time = || {
            let s = parts.next()?.parse::<f64>().ok()?;
            s.is_finite().then(|| (s * 1000.0).round() as i64)
        };
        let (ctime, mtime) = (time(), time());
        let (Some(ctime), Some(mtime), Some(path)) = (ctime, mtime, parts.next()) else {
            continue;
        };
        out.insert(
            paths::canonical(path.strip_prefix("./").unwrap_or(path)),
            FileDates {
                mtime: Some(mtime),
                ctime: Some(ctime),
            },
        );
    }
    Ok(out)
}

fn import(
    vault: &Vault,
    folder: &Path,
    device: &str,
    files: BTreeMap<String, PathBuf>,
    dates: Option<BTreeMap<String, FileDates>>,
) -> Result<()> {
    for rel in files.keys() {
        paths::validate(rel).map_err(|e| anyhow::anyhow!(e.0))?;
    }
    if let Some(d) = &dates {
        let without: Vec<_> = files.keys().filter(|p| !d.contains_key(*p)).collect();
        if !without.is_empty() {
            for p in without.iter().take(10) {
                println!("not in the list of dates: {p}");
            }
            bail!(
                "{} files are not in the list of dates; make it anew from the same folder",
                without.len()
            );
        }
    }
    let tree = vault.tree()?;
    let mut changes = Vec::new();
    for (rel, path) in &files {
        let (sha256, size) = vault.stage_upload_file(path)?;
        changes.push(PushChange::Upsert {
            path: rel.clone(),
            base: tree.get(rel).map(|e| e.oid.clone()),
            prev: vec![],
            sha256,
            size,
            dates: match dates.as_ref().and_then(|d| d.get(rel)) {
                Some(d) => *d,
                None => file_dates(path)?,
            },
        });
    }
    let req = PushRequest {
        protocol: PROTOCOL_VERSION,
        id: None,
        changes,
        message: Some(format!(
            "Import {} files from {}",
            files.len(),
            folder.display()
        )),
    };
    let _lock = vault.lock()?;
    let resp = vault
        .apply(device, &req, true)
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    let mut left_out = 0;
    for r in &resp.results {
        if r.status == Status::Blocked {
            left_out += 1;
            println!(
                "NOT IMPORTED {}: {}",
                r.path,
                r.reason.as_deref().unwrap_or("")
            );
        }
    }
    let lfs = resp.results.iter().filter(|r| r.lfs.is_some()).count();
    println!(
        "Imported {} files ({lfs} in LFS). Head is now {}.",
        files.len() - left_out,
        resp.head.unwrap_or_default()
    );
    if left_out > 0 {
        bail!("{left_out} files were not imported (listed above)");
    }
    println!("Run `vaultctl verify {}` to compare.", folder.display());
    Ok(())
}

fn verify(
    vault: &Vault,
    rev: &str,
    plugin_settings: bool,
    local: BTreeMap<String, PathBuf>,
) -> Result<()> {
    let tmp = tempfile_dir()?;
    vault.export(rev, &tmp)?;
    let server = vault_files(&tmp, plugin_settings, false)?;
    let mut bad = 0;
    for (rel, p) in &local {
        match server.get(rel) {
            None => {
                println!("only in folder: {rel}");
                bad += 1;
            }
            Some(s) if store::sha256_file(s)?.0 != store::sha256_file(p)?.0 => {
                println!("different: {rel}");
                bad += 1;
            }
            _ => {}
        }
    }
    for rel in server.keys().filter(|r| !local.contains_key(*r)) {
        println!("only on server: {rel}");
        bad += 1;
    }
    let _ = std::fs::remove_dir_all(&tmp);
    if bad > 0 {
        bail!("{bad} differences");
    }
    println!("OK: {} files match.", local.len());
    Ok(())
}

fn tempfile_dir() -> Result<PathBuf> {
    let p = std::env::temp_dir().join(format!("vaultctl-verify-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p)?;
    Ok(p)
}

fn device(data: &Path, cmd: DeviceCmd) -> Result<()> {
    let vault = Vault::open(data)?;
    let layout = &vault.layout;
    let _lock = vault.lock()?;
    let mut reg = Registry::load(layout)?;
    match cmd {
        DeviceCmd::Add { name } => {
            let token = reg.add(&name)?;
            reg.save(layout)?;
            println!("Added {name}. Its token (shown only once):\n\n{token}\n");
            println!("Paste it into the Vault Sync plugin settings on that device.");
        }
        DeviceCmd::List => {
            for d in &reg.devices {
                let st: store::DeviceState =
                    store::read_json(&layout.device_state(&d.name))?.unwrap_or_default();
                println!(
                    "{:<16} last seen {:<26} last push {}",
                    d.name,
                    st.last_seen.unwrap_or_else(|| "never".into()),
                    st.last_push.unwrap_or_else(|| "never".into())
                );
            }
        }
        DeviceCmd::Remove { name } => {
            if !reg.remove(&name) {
                bail!("no device named {name:?}");
            }
            reg.save(layout)?;
            println!("Removed {name}; its token no longer works.");
        }
    }
    Ok(())
}

fn status(vault: &Vault) -> Result<()> {
    let layout = &vault.layout;
    match vault.head()? {
        Some(h) => println!("Last commit: {}", vault.git.log_line(&h)?),
        None => println!("Last commit: none"),
    }
    println!("Files: {}", vault.tree()?.len());
    println!("\nDevices:");
    for d in Registry::load(layout)?.devices {
        let st: store::DeviceState =
            store::read_json(&layout.device_state(&d.name))?.unwrap_or_default();
        let stopped = vault
            .stopped_reason(&d.name)
            .map(|r| format!("  STOPPED: {r}"))
            .unwrap_or_default();
        println!(
            "  {:<16} last seen {}, last push {}{stopped}",
            d.name,
            st.last_seen.unwrap_or_else(|| "never".into()),
            st.last_push.unwrap_or_else(|| "never".into())
        );
    }
    let q = vault.quarantined()?;
    println!("\nQuarantined pushes: {}", q.len());
    for r in q {
        println!("  {}  {}  {}", r.id, r.device, r.reason);
    }
    let m: Option<MirrorState> = store::read_json(&layout.mirror_state())?;
    match m {
        None => println!("\nMirror: not run yet (or not configured)"),
        Some(m) => {
            println!(
                "\nMirror: last ok {}",
                m.last_ok.unwrap_or_else(|| "never".into())
            );
            if let Some(e) = m.last_error {
                println!("  last error: {e}");
            }
        }
    }
    Ok(())
}

fn quarantine(vault: &Vault, cmd: QuarantineCmd) -> Result<()> {
    match cmd {
        QuarantineCmd::List => {
            let q = vault.quarantined()?;
            if q.is_empty() {
                println!("Nothing quarantined.");
            }
            for r in q {
                println!("{}  {}  {}  {}", r.id, r.created, r.device, r.reason);
            }
        }
        QuarantineCmd::Show { id } => {
            let r = vault.quarantine_record(&id)?;
            println!(
                "{} from {} at {}\nReason: {}\n",
                r.id, r.device, r.created, r.reason
            );
            for c in &r.request.changes {
                match c {
                    PushChange::Upsert { path, base, .. } => {
                        println!("{} {path}", if base.is_some() { "M" } else { "A" })
                    }
                    PushChange::Delete { path, .. } => println!("D {path}"),
                    PushChange::Rename { from, path, .. } => println!("R {from} -> {path}"),
                }
            }
            if let Some(c) = &r.commit {
                println!(
                    "\nFull diff: git --git-dir {} show --stat {c}",
                    vault.layout.repo().display()
                );
            }
        }
        QuarantineCmd::Accept { id } => {
            let resp = vault
                .accept_quarantine(&id)
                .map_err(|e| anyhow::anyhow!(e.to_string()))?;
            println!(
                "Applied. Head is now {}. The device can sync again.",
                resp.head.unwrap_or_default()
            );
        }
        QuarantineCmd::Reject { id } => {
            vault.reject_quarantine(&id)?;
            println!(
                "Rejected. The device will start over on its next sync and get its files back."
            );
        }
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod walk_tests {
    use super::*;

    #[test]
    fn names_are_stored_as_obsidian_shows_them() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("shot 1\u{202f}PM.png"), "x").unwrap();
        std::fs::create_dir(d.path().join(".obsidian")).unwrap();
        for f in ["app.json", "community-plugins.json"] {
            std::fs::write(d.path().join(".obsidian").join(f), "{}").unwrap();
        }
        let files = vault_files(d.path(), false, false).unwrap();
        let names: Vec<_> = files.keys().map(String::as_str).collect();
        assert_eq!(names, [".obsidian/app.json", "shot 1 PM.png"]);
    }

    #[test]
    fn symlinks_and_equal_names_stop_an_import() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("a b.md"), "x").unwrap();
        std::os::unix::fs::symlink("/nowhere", d.path().join("link.md")).unwrap();
        assert!(vault_files(d.path(), false, false).is_err());
        assert_eq!(vault_files(d.path(), false, true).unwrap().len(), 1);
        // Another file to the disk, the same name to Obsidian.
        std::fs::write(d.path().join("A\u{a0}b.md"), "y").unwrap();
        assert!(vault_files(d.path(), false, true).is_err());
    }

    #[test]
    fn a_list_of_dates_is_read() {
        let d = tempfile::tempdir().unwrap();
        let list = d.path().join("dates.tsv");
        std::fs::write(
            &list,
            "10.5\t20\t./a\tb.md\n0\t30\t./shot 1\u{202f}PM.png\n",
        )
        .unwrap();
        let dates = read_dates(&list).unwrap();
        assert_eq!(dates["a\tb.md"].ctime, Some(10_500));
        assert_eq!(dates["a\tb.md"].mtime, Some(20_000));
        assert_eq!(dates["shot 1 PM.png"].mtime, Some(30_000));
        std::fs::write(&list, "10\t20\nx\t20\ta.md\n1\t2\t./Icon\r\nb.md\n").unwrap();
        let names: Vec<_> = read_dates(&list).unwrap().into_keys().collect();
        assert_eq!(names, ["Icon\r"]);
    }
}
