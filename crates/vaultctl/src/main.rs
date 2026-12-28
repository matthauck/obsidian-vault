//! Admin CLI for vaultd. Run it on the NAS against the same data directory,
//! e.g. `docker exec vaultd vaultctl status`.

use anyhow::{bail, Context, Result};
use clap::{Parser, Subcommand};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use vaultd::store::{self, MirrorState, Registry};
use vaultd::Vault;
use vaultd_core::paths;
use vaultd_core::protocol::{PushChange, PushRequest, PROTOCOL_VERSION};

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
        } => import(&Vault::open(&cli.data)?, &folder, &device, plugin_settings)?,
        Cmd::Verify {
            folder,
            rev,
            plugin_settings,
        } => verify(&Vault::open(&cli.data)?, &folder, &rev, plugin_settings)?,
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

/// Files of a vault folder that vaultd should hold, as relative paths.
fn vault_files(folder: &Path, plugin_settings: bool) -> Result<BTreeMap<String, PathBuf>> {
    fn walk(root: &Path, dir: &Path, ps: bool, out: &mut BTreeMap<String, PathBuf>) -> Result<()> {
        for e in std::fs::read_dir(dir).with_context(|| format!("reading {}", dir.display()))? {
            let e = e?;
            let p = e.path();
            let rel = p.strip_prefix(root)?.to_string_lossy().replace('\\', "/");
            if skip(&rel, ps) {
                continue;
            }
            let ft = e.file_type()?;
            if ft.is_dir() {
                walk(root, &p, ps, out)?;
            } else if ft.is_file() {
                out.insert(rel, p);
            }
        }
        Ok(())
    }
    let mut out = BTreeMap::new();
    walk(folder, folder, plugin_settings, &mut out)?;
    Ok(out)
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
    ) || rel == ".obsidian/plugins/vaultsync"
        || rel.starts_with(".obsidian/plugins/vaultsync/")
}

fn import(vault: &Vault, folder: &Path, device: &str, plugin_settings: bool) -> Result<()> {
    let files = vault_files(folder, plugin_settings)?;
    let tree = vault.tree()?;
    let mut changes = Vec::new();
    for (rel, path) in &files {
        paths::validate(rel).map_err(|e| anyhow::anyhow!(e.0))?;
        let (sha256, size) = vault.stage_upload_file(path)?;
        changes.push(PushChange::Upsert {
            path: rel.clone(),
            base: tree.get(rel).map(|e| e.oid.clone()),
            sha256,
            size,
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
    let lfs = resp.results.iter().filter(|r| r.lfs.is_some()).count();
    println!(
        "Imported {} files ({lfs} in LFS). Head is now {}.",
        files.len(),
        resp.head.unwrap_or_default()
    );
    println!("Run `vaultctl verify {}` to compare.", folder.display());
    Ok(())
}

fn verify(vault: &Vault, folder: &Path, rev: &str, plugin_settings: bool) -> Result<()> {
    let tmp = tempfile_dir()?;
    vault.export(rev, &tmp)?;
    let server = vault_files(&tmp, plugin_settings)?;
    let local = vault_files(folder, plugin_settings)?;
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
