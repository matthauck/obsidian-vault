//! Pushes `main` (and its LFS objects) to a mirror remote such as a private
//! GitHub repo. The mirror is a copy: vaultd never pulls from it.

use crate::store::{self, MirrorState};
use crate::vault::Vault;
use anyhow::{bail, Result};
use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct MirrorConfig {
    /// e.g. git@github.com:you/notes.git
    pub remote: String,
    /// SSH private key with write access (a GitHub deploy key).
    pub ssh_key: Option<PathBuf>,
}

const REMOTE_NAME: &str = "mirror";

impl MirrorConfig {
    fn apply_env(&self, vault: &Vault, cmd: &mut std::process::Command) {
        if let Some(key) = &self.ssh_key {
            let known_hosts = vault.layout.root.join("known_hosts");
            cmd.env(
                "GIT_SSH_COMMAND",
                format!(
                    "ssh -i '{}' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=30 -o ServerAliveInterval=30 -o ServerAliveCountMax=4 -o UserKnownHostsFile='{}'",
                    key.display(),
                    known_hosts.display()
                ),
            );
        }
    }
}

fn run(vault: &Vault, cfg: &MirrorConfig, args: &[&str]) -> Result<String> {
    let mut c = vault.git.cmd();
    c.args(args);
    cfg.apply_env(vault, &mut c);
    let out = c.output()?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    if !out.status.success() {
        bail!("git {} failed: {}", args.join(" "), text.trim());
    }
    Ok(text)
}

/// A message for the owner when the mirror is failing and hasn't worked for
/// a day (or ever).
pub fn overdue(vault: &Vault) -> Result<Option<String>> {
    let st: MirrorState = store::read_json(&vault.layout.mirror_state())?.unwrap_or_default();
    let age = |t: &Option<String>| {
        let t = chrono::DateTime::parse_from_rfc3339(t.as_deref()?).ok()?;
        Some(chrono::Local::now().signed_duration_since(t))
    };
    let (ok, attempt) = (age(&st.last_ok), age(&st.last_attempt));
    let recent = ok.is_some_and(|a| a.num_hours() < 24);
    // A push that hangs reports no error, but it never finishes either.
    let hangs = attempt.is_some_and(|a| a.num_hours() >= 2 && ok.is_none_or(|ok| ok > a));
    let err = match st.last_error {
        Some(e) => e,
        None if hangs => "the last attempt never finished".into(),
        None => return Ok(None),
    };
    Ok((!recent).then(|| {
        format!(
            "the server's backup mirror is failing (last worked: {}): {err}",
            st.last_ok.as_deref().unwrap_or("never")
        )
    }))
}

/// True if main has commits the mirror doesn't (also ones made by vaultctl,
/// which can't signal the server).
pub fn behind(vault: &Vault) -> Result<bool> {
    let st: MirrorState = store::read_json(&vault.layout.mirror_state())?.unwrap_or_default();
    Ok(vault.head()? != st.last_ok_head)
}

/// One mirror push. Records the outcome in state/mirror.json.
pub fn push(vault: &Vault, cfg: &MirrorConfig) -> Result<()> {
    let path = vault.layout.mirror_state();
    let mut st: MirrorState = store::read_json(&path)?.unwrap_or_default();
    st.last_attempt = Some(store::now_rfc3339());
    store::write_json(&path, &st)?;
    let head = vault.head()?;
    let result = (|| -> Result<()> {
        let current = run(vault, cfg, &["remote", "get-url", REMOTE_NAME]).ok();
        match current.as_deref().map(str::trim) {
            Some(url) if url == cfg.remote => {}
            Some(_) => {
                run(vault, cfg, &["remote", "set-url", REMOTE_NAME, &cfg.remote])?;
            }
            None => {
                run(vault, cfg, &["remote", "add", REMOTE_NAME, &cfg.remote])?;
            }
        }
        if head.is_some() {
            // git-lfs skips attachments that belong to commits the remote is
            // thought to have. After the remote was made anew, or another one
            // was set, that is wrong, and it would never get them.
            let there = run(vault, cfg, &["ls-remote", REMOTE_NAME, "refs/heads/main"])?;
            let there = there
                .lines()
                .find_map(|l| l.strip_suffix("\trefs/heads/main"))
                .map(str::to_string);
            let tracking = format!("refs/remotes/{REMOTE_NAME}/main");
            let known = vault.git.resolve(&tracking)?;
            let mut lfs = vec!["lfs", "push"];
            if there.is_none() || there != known {
                if known.is_some() {
                    vault.git.delete_ref(&tracking)?;
                }
                lfs.push("--all");
            }
            lfs.extend([REMOTE_NAME, "main"]);
            // Objects first, so the mirror never has a pointer without its file.
            run(vault, cfg, &lfs)?;
            run(
                vault,
                cfg,
                &[
                    "push",
                    "--quiet",
                    REMOTE_NAME,
                    "refs/heads/main:refs/heads/main",
                ],
            )?;
        }
        Ok(())
    })();
    match &result {
        Ok(()) => {
            st.last_ok = Some(store::now_rfc3339());
            st.last_ok_head = head;
            st.last_error = None;
        }
        Err(e) => st.last_error = Some(e.to_string()),
    }
    store::write_json(&path, &st)?;
    result
}
