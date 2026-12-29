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
| `POST /dates` | Dates of files the server listed without any; what it knows already stays |
| `GET /healthz` | No auth; `ok` |

## One sync

The device's state file holds `head` (the server commit it knows), `files`
(what it last had in common with the server, per path) and `todo` (what the
server has instead, for paths where that isn't here yet). At all times:

> the server's tree at `head` = `todo[path]` if there is one, otherwise
> `files[path]`, otherwise no file.

`todo` is saved before any file is touched. So a file that can't be written
now is not forgotten when `head` moves on, and one bad file never holds up
the others.

1. **Hello.** Stop if the protocol differs or the device is stopped. If the
   server id changed or the server asks for a reset, forget local state
   (nothing is deleted; identical files are adopted, different ones are sent
   up and merged or marked as conflicts).
2. **Scan.** List local files, hashing only those whose size or mtime moved.
   A file that is there but can't be read is left alone and reported: it is
   neither an edit nor a delete.
3. **Settle.** Cross off `todo` entries that were carried out just before the
   app was closed. If the last push's outcome was never recorded (the
   connection dropped), ask for it by the push's id. Otherwise text that
   already arrived would look like a second edit.
4. **Pull.** Add what changed since `head` to `todo`, move `head`, save, then
   work through `todo`. A file with a local edit or delete waits for the
   push. For the others: download, check the hash (git blob sha1, or sha256
   for LFS), and write only if the local file still is what this device last
   synced. For text this check and the write are one step in Obsidian's own
   file queue, so an open editor can't save in between. An editor that hasn't
   noticed the download yet can still save its old text over it a moment
   later. So for 4 seconds the device remembers the versions from before the
   download too (`prev`), and sends them along. The server takes the one the text is
   nearer to as its base; when that is an older one it merges, instead of
   undoing the other device's edit. If the server doesn't
   know the device's commit, it was restored from an older backup: the device
   forgets its state, as in step 1, so newer files are never undone.
5. **Push.** Work out local upserts, deletes and renames (from Obsidian's
   rename events, or by identical content for folder moves). Upload bodies
   the server lacks, then push. The response says, per path, what is on the
   server now, whether that is exactly what the device sent (`accepted`), and
   the id of what it sent (`sent`), which becomes the new common base.
6. **Pull again**, from the commit before the push. This brings merged
   versions, conflict copies and anything another device pushed in between.

The plugin runs this on open, on returning to the app, 5 seconds after an
edit, and every 60 seconds while Obsidian is open.

## What happens to each file

| Situation | Result | Status |
| --- | --- | --- |
| Server still has the device's base | The change applies | `applied` |
| Server already has the same content | Nothing to do | `unchanged` |
| Same note, different parts | Three-way merge (`git merge-file`) against the base | `merged` |
| Both only added lines at the end (daily notes) | Base, then the server's addition, then the device's | `merged` |
| Same lines changed in a note (`.md`, `.txt`) | Both versions inside the note between git-style markers, each labelled with its device | `marked` |
| No common base (both created the note, or a device started over), and one version has every line of the other | The fuller version | `merged` |
| No common base, and they differ | The whole of both versions between markers | `marked` |
| Same lines changed in any other text file (JSON, canvases) | Server's version stays; the device's is saved beside it as `Name (conflict <device> <yyyy-mm-dd hhmm>).json` | `conflict` + `conflict_copy` |
| Attachment, other binary or Excalidraw drawing changed on both | No merge; both kept as above | `conflict` |
| Edited here, deleted elsewhere | The edit wins; the file comes back | `applied` |
| Deleted here, edited elsewhere | The edit stays; the device downloads it again | `kept` |
| Renamed here, edited elsewhere | The edit is merged into the file at its new name | `merged` |
| Edited here, renamed (unchanged) elsewhere first | The edit is applied at the new name; old path is reported gone | `moved` |
| New here, and the server has a file whose name differs only in case | Treated as that file, so merged or marked as above; the other spelling is reported gone | `moved` |
| A file where the vault has a folder of that name, or the reverse | Not stored; reported on the device until one is renamed | `blocked` |
| Not an attachment type, and over 95 MB | Not stored; reported (GitHub refuses files over 100 MB, which would break the mirror) | `blocked` |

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
ordinary edit. Markers are never written into JSON files, canvases or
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
refuses (backslashes, line breaks, a part longer than 255 bytes, spellings
of `.git`) are left
out and reported on the device; everything else still syncs.

The plugin also refuses a full listing that would remove more than 20 local
files, and never overwrites a file that changed since the scan.

## File dates

Changes in a push and in `/changes` can carry `mtime` and `ctime`: when the
file was last changed and when it was created (ms since 1970). The device
sets them on what it downloads. They are only for show, such as sorting:

- No version of a file is ever chosen by its date, a different date alone is
  not a change, and a date that can't be read, stored or set stops nothing.
- The server keeps them in `state/dates.json`, not in git, so the mirror
  doesn't have them. After a full listing a device sends the dates the
  server lacks, which brings them back after a restore from the mirror.
- A merged note is as new as the merge. The oldest creation date known for a
  file stays. Dates in the future become the present.
- Obsidian only notices that a file changed if its size or time did. So when
  a new version has the time of the one it replaces, it gets a second more.

## Names

- Names are stored the way Obsidian shows them: accents composed (NFC), and
  the no-break spaces macOS puts in screenshot names as plain spaces. The
  plugin and `vaultctl import` convert them; the server refuses others.
- Phones and Macs can't keep `Trips/a.md` and `trips/a.md` apart, so to the
  server they are one file. Renaming `note.md` to `Note.md` works. A folder
  may keep a different spelling on one device; that is not a rename.

## Storage

- Notes and other text files are ordinary git blobs.
- Attachments (png, jpg, jpeg, gif, webp, heic, heif, tif, tiff, bmp, pdf,
  mp3, m4a, wav, ogg, flac, mp4, mov, webm, zip, gz, 7z, aac, ai, aiff, avi,
  avif, bz2, dmg, doc, docx, epub, ico, jxl, key, m4v, mkv, mobi, mpg,
  numbers, odt, opus, otf, pages, ppt, pptx, psd, rar, sqlite, tar, tgz,
  ttf, wma, woff, woff2, xls, xlsx, xz; any case) are
  stored as git-lfs pointers, with objects in `repo.git/lfs/objects`, where
  `git lfs push` finds them. `.gitattributes` in the repo is written by the
  server and never synced to devices, so a GitHub clone with git-lfs gets the
  real files.
- Files, folders and git objects are flushed to disk before a push is
  answered, so a power cut can't lose what a device was told is safe.
- Commits are authored by the device name. The message lists every path
  (`A` added, `M` changed, `D` deleted, `R` renamed, `X` conflict
  markers, `C` conflict copy, `K` kept over a delete, `F` an edit that
  followed a rename).

## Not synced

Everything hidden, that is, in a file or folder whose name starts with a dot:
the settings folder (`.obsidian`) with its themes and plugins, `.trash`,
`.DS_Store`; also `Thumbs.db`, iCloud placeholders, and anything in the
plugin's "Leave out" setting.

Settings stay out because plugins are code: if they were synced, whoever has
one device's token could run code on the others. A device applies these rules
to what it takes from the server as well as to what it sends. The server
doesn't enforce them, so hidden files that an older version synced stay
there, and devices take no notice. This doesn't cover plugins that run code
found in notes, such as Dataview's JavaScript queries.

## Known limits

- The file listing is read in full on every sync (sizes and mtimes only;
  contents are hashed only when they change), which is fine for tens of
  thousands of files.
- Large files are read into memory to upload and hash. Fine for the
  hundreds-of-MB range on a Mac; on an iPhone keep single attachments
  under a few hundred MB.
