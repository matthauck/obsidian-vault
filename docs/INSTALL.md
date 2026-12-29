# Installing

The order follows the plan: server first, then a test vault on the Mac,
then a test vault on the iPhone, and only then the real vault. Nothing here
touches the iCloud vault until step 9, and even then its files stay.

**File dates come along** (from version 0.1.4 on), so sorting by modified or
created time keeps working. Copying to the NAS loses the dates files were
created, so step 5 writes them into a list that the import reads.

## 1. The image and the plugin release

Both publish themselves from `main`, once the tests pass. Every push that changes the plugin
publishes a GitHub release with `main.js` and `manifest.json`
(`.github/workflows/plugin-release.yml`), bumping the patch version and
committing that bump back to `main`, so BRAT sees an update. Pull before
your next local change.

### The image

Every push to `main` that touches the server builds
`ghcr.io/matthauck/obsidian-sync:latest` (amd64) with
`.github/workflows/docker-publish.yml`, the same way as my other images.
The package is private, so the NAS uses the same ghcr.io login it already
has for my other images.

## 2. Run vaultd on the NAS (a test instance first)

On your NAS, make a dataset such as `/srv/vaultd` with
`data-test/`, `data/` and `secrets/` folders. Add a Custom App with this
compose (or `docker compose up -d` from a shell):

```yaml
services:
  vaultd-test:
    image: ghcr.io/matthauck/obsidian-sync:latest
    container_name: vaultd-test
    restart: unless-stopped
    ports: ["8385:8384"]
    volumes:
      - /srv/vaultd/data-test:/data
      - /srv/vaultd/import:/import:ro
    environment:
      TZ: America/Los_Angeles
```

On first start it creates the repo in `/data`. Check it:

```bash
docker exec vaultd-test vaultctl status
curl http://<nas>:8385/healthz   # ok
```

Keep the port reachable only on the LAN and over your VPN.

## 3. HTTPS

The iPhone needs HTTPS to stream attachments (Obsidian on iOS blocks plain
HTTP for `fetch`, and its fallback can't handle large files). Two ways:

- **A real certificate (simplest on the phone).** Put Caddy (or the reverse
  proxy you already run) in front, with a DNS-challenge certificate for a
  name like `vault.example.com` that resolves to the NAS's LAN address.
  The name works at home and over the VPN, and nothing needs installing on
  the phone. With the Cloudflare DNS module:

  ```
  vault-test.example.com {
      tls {
          dns cloudflare {env.CF_API_TOKEN}
      }
      reverse_proxy <nas-ip>:8385
  }
  ```

- **Your own CA.** Issue a certificate from a private CA and install the CA
  profile on the iPhone (Settings > General > VPN & Device Management, then
  Settings > General > About > Certificate Trust Settings).

## 4. Devices

```bash
docker exec vaultd-test vaultctl device add laptop
docker exec vaultd-test vaultctl device add iPhone
```

Each prints a token once. Keep them for steps 6 and 7. `vaultctl device
remove <name>` revokes one.

## 5. A verified backup of today's vault (on the Mac)

iCloud can hold edits that haven't reached this Mac yet, and files that are
only names here. Copying then gives an incomplete backup without any error,
so check first.

1. On the iPhone, open Obsidian and wait until iCloud has sent everything.
   Make a small edit in some note and see it arrive on the Mac. Then close
   Obsidian on both.
2. In Finder, right-click the vault folder > Download Now (or turn off
   Optimize Mac Storage), and check that nothing is still in the cloud:
   ```bash
   VAULT="$HOME/Library/Mobile Documents/iCloud~md~obsidian/Documents/Notes"
   find "$VAULT" -name '*.icloud'         # must print nothing
   find "$VAULT" -flags +dataless         # must print nothing
   find "$VAULT" -type l                  # symbolic links: see below
   ```
   Symbolic links are never synced. Replace each with the real file or folder,
   or decide to leave it out.
3. Copy it out of iCloud, then compare the copy with the original, file by
   file. Both commands have to succeed:
   ```bash
   B="$HOME/vault-backup-$(date +%F)"
   mkdir -p "$B" && ditto "$VAULT" "$B/Notes" && echo COPIED
   scripts/check-copy.sh "$VAULT" "$B/Notes"      # must end with SAME
   ```
   (`ditto` also keeps the dates the notes were created; `rsync` doesn't.)
   If `COPIED` or `SAME` is missing, stop: the backup is not complete.
4. List when each note was created and changed:
   ```bash
   scripts/list-dates.sh "$B/Notes" > "$B/dates.tsv" && wc -l "$B/dates.tsv"
   ```
5. Pack it, and keep both untouched until long after the migration:
   ```bash
   tar -C "$B" -czf "$B.tar.gz" Notes dates.tsv && tar -tzf "$B.tar.gz" | wc -l
   ```
   Put the tarball on a second disk as well.

## 6. Test on the Mac

1. Import a copy of the backup into the test instance. Copy `$B/Notes` and
   `$B/dates.tsv` to the NAS (into `/srv/vaultd/import/`), then:
   ```bash
   docker exec vaultd-test vaultctl import /import/Notes --dates /import/dates.tsv
   docker exec vaultd-test vaultctl verify /import/Notes
   ```
   `import` must end without an error, and lists anything it can't store.
   Names are stored the way Obsidian shows them, so it may say that a
   screenshot's name was changed; that is fine.
   `verify` must say every file matches (workspace files, `.trash` and
   the like are skipped on purpose, and so are other plugins' settings,
   which often hold tokens; add `--plugin-settings` to both commands to
   include them).
2. In Obsidian on the Mac, create a new empty vault outside iCloud, e.g.
   `~/Notes-test`.
3. Install the plugin into it, either way:
   - **BRAT:** install BRAT from Community plugins, add a GitHub token in
     BRAT's settings (a fine-grained token with read-only Contents access to
     `matthauck/obsidian-sync` is enough; BRAT needs one because the repo is
     private), then "Add beta plugin" with `matthauck/obsidian-sync`.
   - **By hand:** download `main.js` and `manifest.json` from the latest
     release into `~/Notes-test/.obsidian/plugins/vaultsync/`, then turn on
     Vault Sync under Community plugins.
4. In Vault Sync's settings, set the server URL
   (`https://vault-test.example.com`), paste the `laptop` token and press
   Check. The status bar shows "⟳ Syncing", then "✓ Synced", and the vault
   fills in.
5. Compare with the backup (settings-folder files differ by design, so
   only notes and attachments are compared). It must end with `SAME`:
   ```bash
   scripts/check-copy.sh --notes --dates "$B/Notes" ~/Notes-test
   ```
   `--dates` also compares when the notes were changed. (Run it before
   editing anything in the new vault.) On the iPhone, sort the file list by
   modified time, then by created time, and see that the order is right.
   Your other plugins have to be turned on by hand on each device; which
   ones are on is not synced. Their settings aren't either, unless you turn
   on "Sync other plugins' settings". To carry them over, copy each
   `.obsidian/plugins/<name>/data.json` from the backup.
6. Use it alongside the real vault for a week. Edit, rename, add images.
   Each sync is a commit authored "laptop":
   `docker exec vaultd-test git --git-dir /data/repo.git log --stat -5`.

## 7. Test on the iPhone

1. In Obsidian on the iPhone, create a new vault and leave "Store in
   iCloud" off, so it lives in On My iPhone.
2. Install the plugin, either way:
   - **BRAT,** as on the Mac (Community plugins > BRAT, token, add
     `matthauck/obsidian-sync`).
   - **Starter zip:** on the Mac run
     `scripts/make-starter-vault.sh https://vault-test.example.com NotesTest`,
     AirDrop `vault-starter.zip` to the phone, unzip it in Files under On My
     iPhone > Obsidian, and open the `NotesTest` vault. It has the plugin in
     place with the server URL set; turn off Restricted mode when asked.
3. Paste the `iPhone` token in Vault Sync's settings and press Check.
4. Try to break it, then check nothing was lost:
   - edit the same note on both devices with the phone in airplane mode,
     then reconnect: you should get a clean merge, or both versions inside
     the note between `<<<<<<<` and `>>>>>>>` lines;
   - force-quit Obsidian mid-sync, reopen;
   - rename a folder on one device while editing a note inside it on the
     other;
   - add a 50 MB PDF from the phone;
   - tap the sync button in Obsidian's side ribbon: it syncs and says how it
     went (phones have no status bar; "Show sync status" in the command
     palette does the same). Turn off Wi-Fi and the VPN and tap it again: it
     has to say that it can't reach the server;
   - delete 30 files at once on purpose: the phone should say that sync
     stopped, and `vaultctl quarantine list` should show the push. Try
     `vaultctl quarantine reject <id>` and watch the files come back.

## 8. The GitHub mirror (optional, recommended)

1. Create an empty private repo for the notes, e.g. `you/notes`.
2. Make a key on the NAS and add its public half as a deploy key with write
   access on that repo:
   ```bash
   ssh-keygen -t ecdsa -b 384 -N '' -C vaultd -f /srv/vaultd/secrets/notes_deploy_key
   ```
3. Add to vaultd's compose:
   ```yaml
       volumes:
         - /srv/vaultd/secrets:/secrets:ro
       environment:
         VAULTD_MIRROR_REMOTE: git@github.com:you/notes.git
         VAULTD_MIRROR_SSH_KEY: /secrets/notes_deploy_key
   ```
   vaultd pushes LFS objects, then `main`, a minute after edits settle.
   `vaultctl status` shows the last mirror time or error.
4. Try the restore once, so you know that the backup is one: follow "The NAS
   died" in [RESTORE.md](RESTORE.md) in a scratch folder, up to
   `vaultctl check`.

## 9. Move the real vault

1. Close Obsidian on every device. Take a fresh backup (step 5).
2. Start the real instance (same compose as step 2, with `vaultd` as service and `container_name`, port
   8384, `data/` instead of `data-test/`, plus the mirror settings), point
   its HTTPS name (e.g. `vault.example.com`) at it, import the fresh copy
   and verify, as in step 6.1.
3. Add the devices again on the real instance (`vaultctl device add`).
4. Mac: create `~/Notes` as a new empty vault, install the plugin, point it
   at the real server, let it fill in, compare with the backup (step 6.5).
   Remove the iCloud vault from Obsidian's vault list. Its files stay.
5. iPhone: the same with a new On My iPhone vault. Spot-check notes and
   images, then remove the iCloud vault from Obsidian's list.
6. Check: an edit on the phone shows up as a commit authored "iPhone" and
   on the Mac within a minute.
7. Point the obsidian-notes skill at `~/Notes`.
8. After two quiet weeks, archive the old iCloud folder and keep the backup
   tarball offline.

## Looking after it

- `docker exec vaultd vaultctl status`: last commit, devices, quarantine,
  mirror.
- A weekly NAS cron job: `docker exec vaultd vaultctl check` (git fsck
  plus a hash check of every attachment). It exits non-zero on a problem.
- Periodic ZFS snapshots of the `vaultd` dataset give you a second copy
  beside GitHub.
- If a device hasn't synced for a week, the others say so.
- If the mirror has failed for a day, devices show "⚠ Synced, see details"
  with the error.
- vaultd packs the repo itself (daily, when needed) and never drops history.
- A device shows "⛔ Sync stopped": run `vaultctl quarantine show <id>`,
  then `accept` or `reject`. `vaultctl resume <device>` only unlocks it.
- Updating the server: pull the new image and restart. Updating the
  plugin: push the change to `main`; a release follows and BRAT offers the
  update. For a bigger jump, set the version in `manifest.json` yourself
  (e.g. `0.2.0`) and that version is released as is.
- Restores: see [RESTORE.md](RESTORE.md).
