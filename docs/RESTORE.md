# Restoring

Every sync is a commit, so history is the first place to look.

## An older version of one note

From any clone of the mirror (on the Mac: `git clone git@github.com:you/notes.git`,
with git-lfs installed):

```bash
git log --follow --stat -- "Daily/2026-12-23.md"
git show <commit>:"Daily/2026-12-23.md" > /tmp/old.md
```

Paste what you need back into the note in Obsidian; it syncs like any edit.

Or on the NAS:

```bash
docker exec vaultd git --git-dir /data/repo.git log --follow --oneline -- "Daily/2026-12-23.md"
docker exec vaultd git --git-dir /data/repo.git show <commit>:"Daily/2026-12-23.md"
```

Each device also moves files that a sync removes into the vault's `.trash`
folder (not synced), so a note deleted on another device is usually still
there on this one.

## The whole vault at some point in time

```bash
docker exec vaultd vaultctl export /tmp/restore --rev <commit-or-branch>
docker cp vaultd:/tmp/restore ./restore
docker exec vaultd rm -r /tmp/restore
```

The first command writes every file at that commit, with attachments, into a
new folder inside the container. The second copies it out; without it the
files are gone when the container is replaced.

## A quarantined or rejected push

`vaultctl quarantine list` / `show <id>`. A rejected push stays at
`refs/rejected/<id>`: `git --git-dir /data/repo.git show --stat refs/rejected/<id>`.

## The NAS died

Rebuild the data directory from the GitHub mirror:

```bash
mkdir -p data && git clone --bare git@github.com:you/notes.git data/repo.git
git --git-dir data/repo.git lfs fetch --all
sudo chown -R 10001:10001 data   # the user vaultd runs as
```

This needs git-lfs on the machine you run it on. All commands have to
succeed. Then start vaultd on it and check that everything is there before
any device connects:

```bash
docker exec vaultd vaultctl check      # must say OK
```

Then add the devices again. vaultd gives the
restored repo a new server id, so devices see it and start over safely: identical files are kept
as they are, and anything that differs is sent up and kept as a conflict (markers in a
note, a copy beside any other file).
Nothing is deleted from a device. The mirror doesn't have the dates of the
files; the first device that connects gives them back, so start with the one
that has been in use.

If the mirror is gone too, restore the `vaultd` dataset from a ZFS snapshot,
or import a device's vault folder with `vaultctl import` into an empty
server (it refuses one that already has notes).

After going back to a snapshot, devices notice that the server is older than
they are and start over: notes written since the snapshot are sent up again,
not undone. This also means a snapshot is no way to undo changes on the
devices; use history for that. Notes deleted since the snapshot come back.

The GitHub mirror is then ahead of the server, so its pushes fail. Prefer
restoring from the mirror while it is good. Otherwise keep its newer history
under another name, then let the server take over `main`:

```bash
git clone --bare git@github.com:you/notes.git old && cd old
git push origin main:refs/heads/before-restore
git push origin --delete main   # make before-restore the default branch first
```
