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
                    "ssh -i '{}' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile='{}'",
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

/// One mirror push. Records the outcome in state/mirror.json.
pub fn push(vault: &Vault, cfg: &MirrorConfig) -> Result<()> {
    let path = vault.layout.mirror_state();
    let mut st: MirrorState = store::read_json(&path)?.unwrap_or_default();
    st.last_attempt = Some(store::now_rfc3339());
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
            // Objects first, so the mirror never has a pointer without its file.
            run(vault, cfg, &["lfs", "push", REMOTE_NAME, "main"])?;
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
