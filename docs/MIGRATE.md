# Moving an existing vault

How to bring a vault from iCloud into Vault Sync, first as a trial and then
for real. Your iCloud vault is only read, never changed, so you can stop at
any point and go on using it.

Do steps 1 to 3 of [INSTALL.md](INSTALL.md) first, but don't connect a device
yet: the server has to be empty for the import. The scripts below are in
this repo; run them on the Mac from its folder.

| | |
|---|---|
| [1. Back up](#1-back-up-the-vault) | on the Mac |
| [2. Import](#2-import-it) | on the server |
| [3. Connect the devices](#3-connect-the-devices) | on each device |
| [4. Try it for a week](#4-try-it-for-a-week) | beside the iCloud vault |
| [5. Switch over](#5-switch-over) | steps 1 to 3 again, with today's notes |

## 1. Back up the vault

iCloud can hold edits that haven't reached this Mac, and files that are only
names here. A copy would then be incomplete without any error.

1. Open Obsidian on the iPhone and wait until iCloud has sent everything.
   Make a small edit and see it arrive on the Mac. Then close Obsidian on
   both.
2. In Finder, right-click the vault's folder and choose Download Now. Then
   check; none of the `find` commands should print anything:
   ```bash
   VAULT="$HOME/Library/Mobile Documents/iCloud~md~obsidian/Documents/Notes"
   find "$VAULT" -name '*.icloud'      # not downloaded
   find "$VAULT" -flags +dataless      # not downloaded
   find "$VAULT" -type l               # symbolic links
   ```
   Symbolic links are never synced. Replace each with the real file or folder,
   or leave it out by adding `--skip-symlinks` to the import and verify below.
3. Copy the vault, compare the copy, and list the dates of the notes (copying
   to the server would lose when they were created):
   ```bash
   B="$HOME/vault-backup-$(date +%F)"
   mkdir "$B" && ditto "$VAULT" "$B/Notes" && echo COPIED
   scripts/check-copy.sh "$VAULT" "$B/Notes"
   scripts/list-dates.sh "$B/Notes" > "$B/dates.tsv"
   tar -C "$B" -czf "$B.tar.gz" Notes dates.tsv && echo PACKED
   ```
   **Go on only if you saw `COPIED`, `SAME` and `PACKED`.** (If the check
   only complains about symbolic links you chose to leave out, that is fine.)
4. Put the `.tar.gz` on another disk as well. Keep it until long after the
   move.

## 2. Import it

If a device has ever synced with this server, [empty
it](#emptying-the-server) first. (`import` refuses otherwise.)

1. Copy `Notes` and `dates.tsv` from the backup to the server, into any
   folder there.
2. In that folder:
   ```bash
   docker exec vaultd mkdir /tmp/import
   docker cp Notes vaultd:/tmp/import/
   docker cp dates.tsv vaultd:/tmp/import/
   docker exec -u root vaultd chown -R vaultd /tmp/import
   docker exec vaultd vaultctl import /tmp/import/Notes --dates /tmp/import/dates.tsv
   docker exec vaultd vaultctl verify /tmp/import/Notes
   docker exec vaultd rm -r /tmp/import
   ```
   `import` has to end without an error, and `verify` has to say that every
   file matches.

`import` may say that a name was changed: names are stored the way Obsidian
shows them. Hidden files and folders are left out on purpose: the trash, and
`.obsidian` with the settings, themes and plugins, which each device keeps for
itself.

## 3. Connect the devices

1. On each device, make a new, empty vault outside iCloud and set up the
   plugin in it (INSTALL.md, step 4). The notes arrive by themselves.
2. On the Mac, before you edit anything, compare the new vault with the
   backup. It has to end with `SAME`:
   ```bash
   B="$HOME/vault-backup-2026-12-28"      # the one you imported
   scripts/check-copy.sh --notes --dates "$B/Notes" ~/Notes
   ```
3. On the iPhone, look at a few notes and images. Sort the file list by
   modified time and then by created time, and see that the order is right.
4. Set up your settings, themes and other plugins on each device, as they
   aren't synced. On the Mac you can take the old ones along: close Obsidian
   and copy what you want from the backup's `.obsidian` into the new vault's,
   but not `community-plugins.json`, which would turn Vault Sync off. Then
   turn those plugins on.

## 4. Try it for a week

Keep using the iCloud vault as your real one, and do things in the new vault
beside it. What you write there is thrown away when you switch over.

Try to break it, and see that nothing gets lost:

- Edit the same note on both devices with the phone in airplane mode, then
  reconnect. You get both edits, or both versions between `<<<<<<<` and
  `>>>>>>>` lines.
- Quit Obsidian on the phone in the middle of a sync, then open it again.
- Rename a folder on one device while you edit a note in it on the other.
- Add a 50 MB file on the phone.
- Turn off Wi-Fi and the VPN and tap the sync button: it has to say that it
  can't reach the server.
- Delete 30 files at once. Sync stops on that device. Run
  `docker exec vaultd vaultctl quarantine list` and then
  `… quarantine reject <id>`, and see the files come back.

If a note ever looks wrong, don't correct it yet. Every version the server
got is kept, and shows what happened:
`docker exec vaultd git --git-dir /data/repo.git log --stat -5`

## 5. Switch over

1. Close Obsidian on every device, and make a new backup (step 1).
2. [Empty the server](#emptying-the-server), and import the new backup
   (step 2).
3. Add the devices again (INSTALL.md, step 3), as emptying the server removed
   them. Delete the trial vaults from the devices, and connect new ones
   (step 3 above).
4. Remove the iCloud vault from Obsidian's list of vaults on each device, so
   you don't write in it by mistake. **Don't delete its files.**
5. Edit a note on the phone, and see it arrive on the Mac.
6. Set up the [GitHub mirror](INSTALL.md#5-mirror-to-github-recommended), and
   try a restore.
7. Point anything else that reads your notes, such as scripts, at the new
   folder.

After a few quiet weeks, archive the iCloud folder. Keep the backup.

## Emptying the server

In the server's folder. This keeps the old data under another name:

```bash
docker compose down
sudo mv data "data-old-$(date +%F-%H%M)" && mkdir data
sudo chown 10001:10001 data
docker compose up -d
```

If you had already set up the mirror, give the emptied server a new, empty
GitHub repo: it can't continue the history of the old one.

Delete the `data-old-…` folder when you no longer need it.
