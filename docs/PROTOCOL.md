# Sync protocol (version 1)

vaultd owns a bare git repo; every push from a device becomes one commit on
`main`. Devices never run git. They keep a small state file: the server
commit they last synced to, and for each file the git blob id they last saw
there (the file's *base*) plus the sha256 of the matching local content.

All endpoints are under `/api/v1` and need `Authorization: Bearer <device
token>`. Types are in `crates/vaultd-core/src/protocol.rs` (Rust) and
`plugin/src/core/protocol.ts` (TypeScript). Errors are
`{"error": "<code>", "message": "..."}`.

| Endpoint | Purpose |
| --- | --- |
| `GET /hello` | Protocol version, server id, head, whether this device is stopped or must start over |
| `GET /changes?since=<commit>` | Files changed since a commit (rename-free diff). No `since`, or an unknown one, gives a full listing with `"full": true` |
| `GET /blob/<oid>` | A file's bytes by git blob id |
| `GET /lfs/<sha256>` | An attachment's bytes from LFS (streamed) |
| `POST /missing` | Which of these sha256s the server still needs uploaded |
| `PUT /upload/<sha256>` | Upload a file body; rejected unless it hashes to the name |
| `POST /push` | Apply a list of upserts, deletes and renames, each with its base |
| `GET /push/<id>` | What the device's last push did, if its response got lost; 404 if it was never applied |
| `GET /healthz` | No auth; `ok` |

## One sync

0. **Settle.** If the last push's outcome was never recorded (the connection
   dropped, the app was closed), ask for it by the push's id and record it
   as in step 4. Otherwise text that already arrived would look like a
   second edit. This happens after the scan, before the pull.
1. **Hello.** Stop if the protocol differs or the device is stopped. If the
   server id changed or the server asks for a reset, forget local state
   (nothing is deleted; identical files are adopted, different ones are sent
   up and become conflicts).
2. **Scan.** List local files, hashing only those whose size or mtime moved.
3. **Pull.** For each remote change: skip it if the device already has that
   blob or has its own edit or delete pending; otherwise download, check the
   hash (git blob sha1, or sha256 for LFS), make sure the local file hasn't
   changed since the scan, and write it. If a file has to be skipped, the
   device's position doesn't advance, so the next sync tries it again. If
   the server doesn't know the device's commit, it was restored from an
   older backup: the device forgets its state, as in step 1, so newer files
   are never undone.
4. **Push.** Work out local upserts, deletes and renames (from Obsidian's
   rename events, or by identical content for folder moves). Upload bodies
   the server lacks, then push. The response says, per path, what is on the
   server now and whether that is exactly what the device sent (`accepted`).
   For anything not accepted, the device downloads the server's version,
   again only if the local file hasn't changed since the scan. If it has,
   what was sent (`sent`) becomes the base of the next edit.
5. **Pull again** from the commit before the push, to pick up anything
   another device pushed in between.

The plugin runs this on open, on returning to the app, 5 seconds after an
edit, and every 60 seconds while Obsidian is open.

## What happens to each file

| Situation | Result | Status |
| --- | --- | --- |
| Server still has the device's base | The change applies | `applied` |
| Server already has the same content | Nothing to do | `unchanged` |
| Same note, different parts | Three-way merge (`git merge-file`) against the base | `merged` |
| Both only added text at the end (daily notes) | Base, then the server's addition, then the device's | `merged` |
| Same lines changed in a note (`.md`, `.txt`) | Both versions inside the note between git-style markers, each labelled with its device | `marked` |
| No common base (both created the note, or a device started over), and one version has every line of the other | The fuller version | `merged` |
| No common base, and they differ | The whole of both versions between markers | `marked` |
| Same lines changed in any other text file (settings JSON, canvases) | Server's version stays; the device's is saved beside it as `Name (conflict <device> <yyyy-mm-dd hhmm>).json` | `conflict` + `conflict_copy` |
| Attachment or other binary changed on both | No merge; both kept as above | `conflict` |
| Edited here, deleted elsewhere | The edit wins; the file comes back | `applied` |
| Deleted here, edited elsewhere | The edit stays; the device downloads it again | `kept` |
| Renamed here, edited elsewhere | The edit is merged into the file at its new name | `merged` |
| Edited here, renamed (unchanged) elsewhere first | The edit is applied at the new name; old path is reported gone | `moved` |

A marked conflict looks like this, with only the clashing lines inside
the markers:

```
<<<<<<< iPhone
plan from phone
=======
plan from mac
>>>>>>> laptop
```

The first label is the device whose version reached the server first.
Search the vault for `<<<<<<<` to find unresolved ones; resolving one is an
ordinary edit. Markers are never written into settings files, canvases or
attachments, because they would break them. Every push is a commit, so any
merge can be undone from history.

## Guards

A push is **quarantined** (committed to `refs/quarantine/<id>`, `main`
untouched, device stopped with HTTP 423 until reviewed) when it would:

- delete more than 20 files, or at least 5 files that are more than 5% of
  the vault (`VAULTD_MAX_DELETES`, `VAULTD_MAX_DELETE_FRACTION`), or
- empty more than 2 notes that had content (`VAULTD_MAX_EMPTIED`).

`vaultctl quarantine accept <id>` applies it. `reject <id>` drops it (the
commit stays at `refs/rejected/<id>`) and tells the device to start over, so
it gets its files back.

Files over the server's size limit (`VAULTD_MAX_UPLOAD_MB`) and names it
refuses (backslashes, line breaks) are left out and reported on the device;
everything else still syncs.

The plugin also refuses a full listing that would remove more than 20 local
files, and never overwrites a file that changed since the scan.

## Storage

- Notes and settings are ordinary git blobs.
- Attachments (png, jpg, jpeg, gif, webp, heic, heif, tif, tiff, bmp, pdf,
  mp3, m4a, wav, ogg, flac, mp4, mov, webm, zip, gz, 7z; any case) are
  stored as git-lfs pointers, with objects in `repo.git/lfs/objects`, where
  `git lfs push` finds them. `.gitattributes` in the repo is written by the
  server and never synced to devices, so a GitHub clone with git-lfs gets the
  real files.
- Commits are authored by the device name. The message lists every path
  (`A` added, `M` changed, `D` deleted, `R` renamed, `X` conflict
  markers, `C` conflict copy, `K` kept over a delete, `F` an edit that
  followed a rename).

## Not synced

Hidden files and folders except the settings folder; `workspace*.json` and
`cache` in the settings folder; the plugin's own folder (it holds the
device token and state); other plugins' `data.json`, which often holds
tokens, unless "Sync other plugins' settings" is on (BRAT's never is);
`.trash`; `.DS_Store`; iCloud placeholders; plus
anything in the plugin's "Leave out" setting.

## Known limits

- Paths are compared exactly. Two devices creating `Note.md` and `note.md`
  would collide on a case-insensitive phone or Mac: the device keeps the one
  it has and reports the other until one is renamed. Renaming `note.md` to
  `Note.md` is fine.
- The file listing is read in full on every sync (sizes and mtimes only;
  contents are hashed only when they change), which is fine for tens of
  thousands of files.
- Large files are read into memory to upload and hash. Fine for the
  hundreds-of-MB range on a Mac; on an iPhone keep single attachments
  under a few hundred MB.
