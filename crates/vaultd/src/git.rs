//! Thin wrapper over the `git` CLI working on a bare repository with
//! plumbing commands only. Real git does the storage, diffs and merges.

use anyhow::{anyhow, bail, Context, Result};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

pub const MAIN_REF: &str = "refs/heads/main";
const ZERO_OID: &str = "0000000000000000000000000000000000000000";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub mode: String,
    pub oid: String,
}

pub type Tree = BTreeMap<String, Entry>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiffEntry {
    Upsert { path: String, oid: String },
    Delete { path: String },
}

pub enum MergeOutcome {
    Clean(Vec<u8>),
    /// The merged text with git-style conflict markers, when git could
    /// produce one.
    Conflict(Option<Vec<u8>>),
}

pub struct Author<'a> {
    pub name: &'a str,
    pub email: &'a str,
}

#[derive(Debug, Clone)]
pub struct Git {
    dir: PathBuf,
}

impl Git {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn cmd(&self) -> Command {
        let mut c = Command::new("git");
        // A device is told its note is safe once a push returns, so everything
        // is flushed to disk; by default git leaves loose objects to luck.
        c.args(["-c", "core.fsync=all", "-c", "core.fsyncMethod=fsync"]);
        // (A note may be named `:x.md` or `[a].md`; that is no pattern.)
        c.arg("--literal-pathspecs");
        c.arg("--git-dir").arg(&self.dir);
        c.env("GIT_TERMINAL_PROMPT", "0");
        c.env("LC_ALL", "C");
        c
    }

    fn run(&self, mut cmd: Command, stdin: Option<&[u8]>) -> Result<Output> {
        let desc = format!("{cmd:?}");
        cmd.stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().with_context(|| format!("spawning {desc}"))?;
        if let Some(input) = stdin {
            let mut si = child.stdin.take().expect("stdin piped");
            let input = input.to_vec();
            // Write on a thread so a large input can't deadlock against stdout.
            let writer = std::thread::spawn(move || si.write_all(&input));
            let out = child.wait_with_output()?;
            writer
                .join()
                .map_err(|_| anyhow!("stdin writer panicked"))??;
            Ok(out)
        } else {
            Ok(child.wait_with_output()?)
        }
    }

    fn ok(&self, cmd: Command, stdin: Option<&[u8]>) -> Result<Vec<u8>> {
        let desc = format!("{cmd:?}");
        let out = self.run(cmd, stdin)?;
        if !out.status.success() {
            bail!(
                "{desc} failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        Ok(out.stdout)
    }

    fn ok_str(&self, cmd: Command, stdin: Option<&[u8]>) -> Result<String> {
        Ok(String::from_utf8(self.ok(cmd, stdin)?)?.trim().to_string())
    }

    pub fn init_bare(&self) -> Result<()> {
        let mut c = Command::new("git");
        c.args(["init", "--bare", "--quiet", "-b", "main"])
            .arg(&self.dir);
        self.ok(c, None)?;
        for (k, v) in [
            ("core.logAllRefUpdates", "always"),
            ("gc.pruneExpire", "never"),
            ("receive.denyNonFastForwards", "true"),
        ] {
            self.config_set(k, v)?;
        }
        Ok(())
    }

    pub fn config_set(&self, key: &str, value: &str) -> Result<()> {
        let mut c = self.cmd();
        c.args(["config", key, value]);
        self.ok(c, None).map(|_| ())
    }

    pub fn resolve(&self, rev: &str) -> Result<Option<String>> {
        let mut c = self.cmd();
        c.args(["rev-parse", "--verify", "--quiet"])
            .arg(format!("{rev}^{{commit}}"));
        let out = self.run(c, None)?;
        if out.status.success() {
            Ok(Some(String::from_utf8(out.stdout)?.trim().to_string()))
        } else {
            Ok(None)
        }
    }

    pub fn head(&self) -> Result<Option<String>> {
        self.resolve(MAIN_REF)
    }

    pub fn is_ancestor(&self, ancestor: &str, of: &str) -> Result<bool> {
        let mut c = self.cmd();
        c.args(["merge-base", "--is-ancestor", ancestor, of]);
        let out = self.run(c, None)?;
        match out.status.code() {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => bail!(
                "merge-base failed: {}",
                String::from_utf8_lossy(&out.stderr)
            ),
        }
    }

    pub fn ls_tree(&self, commit: Option<&str>) -> Result<Tree> {
        let mut tree = Tree::new();
        let Some(commit) = commit else {
            return Ok(tree);
        };
        let mut c = self.cmd();
        c.args(["ls-tree", "-r", "-z", "--full-tree", commit]);
        let out = self.ok(c, None)?;
        for rec in out.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let rec = std::str::from_utf8(rec)?;
            let (meta, path) = rec
                .split_once('\t')
                .ok_or_else(|| anyhow!("bad ls-tree line"))?;
            let mut parts = meta.split(' ');
            let (mode, kind, oid) = (parts.next(), parts.next(), parts.next());
            if kind != Some("blob") {
                continue;
            }
            tree.insert(
                path.to_string(),
                Entry {
                    mode: mode.unwrap_or("100644").to_string(),
                    oid: oid.unwrap_or("").to_string(),
                },
            );
        }
        Ok(tree)
    }

    pub fn diff(&self, from: &str, to: &str) -> Result<Vec<DiffEntry>> {
        let mut c = self.cmd();
        c.args([
            "diff-tree",
            "-r",
            "-z",
            "--no-renames",
            "--no-commit-id",
            from,
            to,
        ]);
        let out = self.ok(c, None)?;
        let mut items = out.split(|b| *b == 0).filter(|r| !r.is_empty());
        let mut result = Vec::new();
        while let Some(meta) = items.next() {
            let meta = std::str::from_utf8(meta)?;
            let path = std::str::from_utf8(items.next().ok_or_else(|| anyhow!("bad diff-tree"))?)?;
            // ":100644 100644 <old> <new> M"
            let fields: Vec<&str> = meta.trim_start_matches(':').split(' ').collect();
            if fields.len() < 5 {
                bail!("bad diff-tree record {meta:?}");
            }
            let (new_mode, new_oid, status) = (fields[1], fields[3], fields[4]);
            if new_mode.starts_with("160") {
                continue; // submodule
            }
            match status.chars().next() {
                Some('D') => result.push(DiffEntry::Delete {
                    path: path.to_string(),
                }),
                Some(_) => result.push(DiffEntry::Upsert {
                    path: path.to_string(),
                    oid: new_oid.to_string(),
                }),
                None => bail!("bad diff-tree status"),
            }
        }
        Ok(result)
    }

    /// Who last changed `path` on main (the commit's author, a device name).
    pub fn last_author(&self, path: &str) -> Result<Option<String>> {
        let mut c = self.cmd();
        c.args(["log", "-1", "--format=%an", MAIN_REF, "--", path]);
        let s = self.ok_str(c, None)?;
        Ok((!s.is_empty()).then_some(s))
    }

    /// The last commit on main that touched `path`.
    pub fn last_commit_touching(&self, path: &str) -> Result<Option<String>> {
        let mut c = self.cmd();
        c.args(["rev-list", "-1", MAIN_REF, "--", path]);
        let s = self.ok_str(c, None)?;
        Ok((!s.is_empty()).then_some(s))
    }

    pub fn cat_blob(&self, oid: &str) -> Result<Vec<u8>> {
        let mut c = self.cmd();
        c.args(["cat-file", "blob", oid]);
        self.ok(c, None)
    }

    /// Contents of many blobs with one git process; empty for one that can't
    /// be read (`git fsck` reports those).
    pub fn cat_blobs(&self, oids: &[&str]) -> Result<Vec<Vec<u8>>> {
        if oids.is_empty() {
            return Ok(vec![]);
        }
        let mut c = self.cmd();
        c.args(["cat-file", "--batch"]);
        let input = oids.iter().map(|o| format!("{o}\n")).collect::<String>();
        let out = self.ok(c, Some(input.as_bytes()))?;
        let mut rest = &out[..];
        let mut blobs = Vec::with_capacity(oids.len());
        for oid in oids {
            // "<oid> blob <size>\n<content>\n"
            let nl = rest
                .iter()
                .position(|b| *b == b'\n')
                .ok_or_else(|| anyhow!("cat-file --batch ended early at {oid}"))?;
            let head = std::str::from_utf8(&rest[..nl])?;
            if head.ends_with(" missing") {
                blobs.push(Vec::new());
                rest = &rest[nl + 1..];
                continue;
            }
            let size: usize = head
                .rsplit(' ')
                .next()
                .and_then(|s| s.parse().ok())
                .ok_or_else(|| anyhow!("bad cat-file header {head:?}"))?;
            let body = rest
                .get(nl + 1..nl + 1 + size)
                .ok_or_else(|| anyhow!("cat-file --batch cut short at {oid}"))?;
            blobs.push(body.to_vec());
            rest = rest.get(nl + 2 + size..).unwrap_or(&[]);
        }
        Ok(blobs)
    }

    /// Removes lock files left by a git process that was killed; they would
    /// make every later push fail. Only call this when no git can be running.
    pub fn clear_stale_locks(&self) -> Result<usize> {
        fn walk(dir: &Path, n: &mut usize) -> Result<()> {
            for e in std::fs::read_dir(dir)? {
                let e = e?;
                let p = e.path();
                if e.file_type()?.is_dir() {
                    // (Nothing in lfs/ or the object folders is locked.)
                    if !p.ends_with("lfs") && !p.ends_with("objects") {
                        walk(&p, n)?;
                    }
                } else if p.extension().is_some_and(|x| x == "lock") {
                    std::fs::remove_file(&p)?;
                    *n += 1;
                }
            }
            Ok(())
        }
        let mut n = 0;
        walk(&self.dir, &mut n)?;
        Ok(n)
    }

    /// Packs loose objects once there are many. Never drops anything: the
    /// options are given here because a repo cloned from the mirror doesn't
    /// have the settings `init_bare` writes.
    pub fn maintain(&self) -> Result<()> {
        let mut c = self.cmd();
        for opt in [
            "gc.pruneExpire=never",
            "gc.reflogExpire=never",
            "gc.reflogExpireUnreachable=never",
            "gc.autoDetach=false",
        ] {
            c.args(["-c", opt]);
        }
        c.args(["gc", "--auto", "--quiet"]);
        self.ok(c, None).map(|_| ())
    }

    pub fn blob_exists(&self, oid: &str) -> Result<bool> {
        let mut c = self.cmd();
        c.args(["cat-file", "-e"]).arg(format!("{oid}^{{blob}}"));
        Ok(self.run(c, None)?.status.success())
    }

    /// Sizes of many blobs at once. A blob that can't be read counts as 0, so
    /// that one damaged file doesn't take the whole listing down.
    pub fn blob_sizes(&self, oids: &[&str]) -> Result<Vec<u64>> {
        if oids.is_empty() {
            return Ok(vec![]);
        }
        let mut c = self.cmd();
        c.args(["cat-file", "--batch-check=%(objectsize)"]);
        let input = oids.iter().map(|o| format!("{o}\n")).collect::<String>();
        let out = String::from_utf8(self.ok(c, Some(input.as_bytes()))?)?;
        out.lines()
            .map(|l| {
                if l.ends_with(" missing") {
                    return Ok(0);
                }
                l.trim()
                    .parse::<u64>()
                    .with_context(|| format!("blob size {l:?}"))
            })
            .collect()
    }

    pub fn hash_bytes(&self, bytes: &[u8]) -> Result<String> {
        let mut c = self.cmd();
        c.args(["hash-object", "-w", "--no-filters", "--stdin"]);
        self.ok_str(c, Some(bytes))
    }

    pub fn hash_file(&self, path: &Path) -> Result<String> {
        let mut c = self.cmd();
        c.args(["hash-object", "-w", "--no-filters"]).arg(path);
        self.ok_str(c, None)
    }

    /// Three-way text merge. `ours` is the server's current content,
    /// `theirs` the device's.
    /// `ours_label` and `theirs_label` name the two sides in the markers.
    pub fn merge_file(
        &self,
        base: &[u8],
        ours: &[u8],
        theirs: &[u8],
        ours_label: &str,
        theirs_label: &str,
    ) -> Result<MergeOutcome> {
        let tmp = tempfile::tempdir()?;
        let (b, o, t) = (
            tmp.path().join("base"),
            tmp.path().join("ours"),
            tmp.path().join("theirs"),
        );
        std::fs::write(&b, base)?;
        std::fs::write(&o, ours)?;
        std::fs::write(&t, theirs)?;
        let mut c = Command::new("git");
        c.args(["merge-file", "-p", "--quiet"])
            .args(["-L", ours_label, "-L", "base", "-L", theirs_label])
            .arg(&o)
            .arg(&b)
            .arg(&t);
        let out = self.run(c, None)?;
        match out.status.code() {
            Some(0) => Ok(MergeOutcome::Clean(out.stdout)),
            Some(n) if n > 0 && n < 128 => Ok(MergeOutcome::Conflict(Some(out.stdout))),
            _ => bail!(
                "git merge-file failed: {}",
                String::from_utf8_lossy(&out.stderr)
            ),
        }
    }

    /// Writes a commit with `parent`'s tree changed by `set` and `remove`,
    /// and returns its id. Does not move any ref.
    pub fn commit_changes(
        &self,
        parent: Option<&str>,
        set: &[(String, Entry)],
        remove: &[String],
        message: &str,
        author: &Author,
    ) -> Result<Option<String>> {
        let tmp = tempfile::tempdir()?;
        let index = tmp.path().join("index");
        let with_index = |mut c: Command| {
            c.env("GIT_INDEX_FILE", &index);
            c
        };
        let mut c = with_index(self.cmd());
        match parent {
            Some(p) => c.args(["read-tree", p]),
            None => c.args(["read-tree", "--empty"]),
        };
        self.ok(c, None)?;
        let mut info = Vec::new();
        for path in remove {
            info.extend_from_slice(format!("0 {ZERO_OID}\t{path}").as_bytes());
            info.push(0);
        }
        for (path, e) in set {
            info.extend_from_slice(format!("{} {}\t{path}", e.mode, e.oid).as_bytes());
            info.push(0);
        }
        let mut c = with_index(self.cmd());
        c.args(["update-index", "-z", "--index-info"]);
        self.ok(c, Some(&info))?;
        let mut c = with_index(self.cmd());
        c.arg("write-tree");
        let tree = self.ok_str(c, None)?;
        // git skips names it doesn't like with no more than a warning. Never
        // tell a device that its file is safe when it isn't in the commit.
        let stored = self.ls_tree(Some(&tree))?;
        if let Some((p, _)) = set.iter().find(|(p, e)| stored.get(p) != Some(e)) {
            bail!("git did not store {p:?}; rename it");
        }
        if let Some(p) = remove.iter().find(|p| stored.contains_key(*p)) {
            bail!("git did not remove {p:?}");
        }
        if let Some(p) = parent {
            let mut c = self.cmd();
            c.args(["rev-parse"]).arg(format!("{p}^{{tree}}"));
            if self.ok_str(c, None)? == tree {
                return Ok(None);
            }
        }
        let mut c = self.cmd();
        c.args(["commit-tree", &tree, "-F", "-"]);
        if let Some(p) = parent {
            c.args(["-p", p]);
        }
        for (k, v) in [
            ("GIT_AUTHOR_NAME", author.name),
            ("GIT_AUTHOR_EMAIL", author.email),
            ("GIT_COMMITTER_NAME", "vaultd"),
            ("GIT_COMMITTER_EMAIL", "vaultd@localhost"),
        ] {
            c.env(k, v);
        }
        Ok(Some(self.ok_str(c, Some(message.as_bytes()))?))
    }

    /// Moves `refname` from `old` (None = must not exist) to `new`.
    pub fn update_ref(&self, refname: &str, new: &str, old: Option<&str>) -> Result<()> {
        let mut c = self.cmd();
        c.args([
            "update-ref",
            "-m",
            "vaultd",
            refname,
            new,
            old.unwrap_or(ZERO_OID),
        ]);
        self.ok(c, None).map(|_| ())
    }

    pub fn delete_ref(&self, refname: &str) -> Result<()> {
        let mut c = self.cmd();
        c.args(["update-ref", "-d", refname]);
        self.ok(c, None).map(|_| ())
    }

    pub fn log_line(&self, rev: &str) -> Result<String> {
        let mut c = self.cmd();
        c.args(["log", "-1", "--format=%h %ci %an: %s", rev]);
        self.ok_str(c, None)
    }

    pub fn fsck(&self) -> Result<String> {
        let mut c = self.cmd();
        c.args(["fsck", "--full", "--no-progress"]);
        let out = self.run(c, None)?;
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        if !out.status.success() {
            bail!("git fsck failed:\n{text}");
        }
        Ok(text)
    }
}
