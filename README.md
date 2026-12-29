# obsidian-vault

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

How syncing, conflicts and the safety guards work is in
[docs/PROTOCOL.md](docs/PROTOCOL.md).

- [Install](docs/INSTALL.md): the server, the plugin and an empty vault
- [Migrate](docs/MIGRATE.md): bring in an existing vault from iCloud
- [Restore](docs/RESTORE.md): get an old version, or everything, back

## Layout

```
crates/vaultd-core/   protocol types, merge/delete/rename rules, guards (no I/O)
crates/vaultd/        server: git plumbing on a bare repo, LFS, HTTP API, mirror
crates/vaultctl/      admin CLI
plugin/src/core/      sync engine, pure TypeScript
plugin/src/obsidian/  Obsidian adapter, settings, status bar
plugin/tests/         unit, end-to-end and randomized tests against a real vaultd
manifest.json         the plugin's manifest (at the root, where BRAT looks)
Dockerfile            image published to ghcr.io/matthauck/obsidian-vault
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

## Release

Pushing to `main` releases what changed, once the tests pass:

- **Plugin:** a GitHub release with `main.js` and `manifest.json`, which BRAT
  offers as an update. The patch version is bumped in a commit to `main`, so
  pull before your next change. For a bigger step, set the version in
  `manifest.json` yourself (e.g. `0.2.0`).
- **Server:** `ghcr.io/matthauck/obsidian-vault:latest` (amd64), only if the
  push touches the server. If that build fails and the fix doesn't touch the
  server, start "Build and publish image" by hand, or the image stays old.

## License

[MIT](LICENSE)

This is an independent project, not affiliated with Obsidian or its Sync service.
