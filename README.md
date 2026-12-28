# obsidian-sync

Self-hosted sync for one Obsidian vault across iPhone and Mac, with every
change kept in git.

- **vaultd** (Rust, runs on the NAS) owns the vault as a git repo. Every
  sync from a device is one commit authored by that device. It merges
  concurrent edits with git; when it can't, a note gets git-style conflict
  markers and other files get a copy beside them. It stores
  attachments in git-lfs and mirrors everything to a private GitHub repo.
- **Vault Sync** (Obsidian plugin, iPhone and Mac) never runs git. It sends
  and receives files over HTTPS while Obsidian is open: on open, on
  returning to the app, a few seconds after an edit and every minute.
- **vaultctl** (CLI beside vaultd) adds devices, shows status, reviews
  quarantined pushes, imports a vault, verifies, exports and checks.

The design and the reasons for it are in the "Obsidian vault sync and
versioning plan" doc. How syncing, conflicts and the safety guards work is
in [docs/PROTOCOL.md](docs/PROTOCOL.md). Setup is in
[docs/INSTALL.md](docs/INSTALL.md), restores in
[docs/RESTORE.md](docs/RESTORE.md).

## Layout

```
crates/vaultd-core/   protocol types, merge/delete/rename rules, guards (no I/O)
crates/vaultd/        server: git plumbing on a bare repo, LFS, HTTP API, mirror
crates/vaultctl/      admin CLI
plugin/src/core/      sync engine, pure TypeScript
plugin/src/obsidian/  Obsidian adapter, settings, status bar
plugin/tests/         unit, end-to-end and randomized tests against a real vaultd
manifest.json         the plugin's manifest (at the root, where BRAT looks)
Dockerfile            image published to ghcr.io/matthauck/obsidian-sync
```

## Develop

```bash
cargo test                       # server rules and API, with real git
cargo build --release            # the plugin tests start these binaries
cd plugin && npm ci
npm test                         # end-to-end + randomized 3-device runs
FUZZ_SEEDS=50 FUZZ_STEPS=400 npx vitest run tests/fuzz-1    # longer
FROM=1000 N=50 npx vitest run tests/fuzz-disk             # more, on a real folder
npm run build                    # plugin/main.js
```

Run a server locally:

```bash
cargo run -p vaultctl -- --data /tmp/vd init
cargo run -p vaultctl -- --data /tmp/vd device add laptop
cargo run -p vaultd -- --data /tmp/vd --listen 127.0.0.1:8384
```

Needs git and git-lfs on the machine running vaultd (the image has both).
