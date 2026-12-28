// The sync engine. Pure TypeScript with no Obsidian imports, so it runs
// unchanged in tests against a real vaultd.
//
// One sync is: pull what changed on the server, push what changed here, then
// pull again to pick up anything another device pushed meanwhile.
//
// Safety rules:
// - A local file is only overwritten or removed when it still matches what
//   this device last synced (or the scan just before), so edits made while
//   a sync runs are never clobbered; they go out with the next sync.
// - Every download is checked against its hash before it is written.
// - Merging and conflict handling happen on the server, where git runs.

import { gitBlobSha1, sha256Hex } from "./hash";
import { invalidPath } from "./ignore";
import { OfflineError, ServerError } from "./http";
import { PROTOCOL_VERSION, type LfsRef, type PushChange, type PushResponse, type RemoteChange } from "./protocol";
import { emptyState, type FileRecord, type StateStore, type SyncState, type Transport, type VaultFs } from "./types";

export { OfflineError, ServerError };

/** The server stopped this device (safety guard) or the protocol differs. */
export class StoppedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoppedError";
  }
}

/** Something changed under us mid-sync; just sync again shortly. */
export class RetryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryError";
  }
}

export interface EngineOptions {
  isIgnored: (path: string) => boolean;
  /** Refuse a full listing that would delete more local files than this. */
  maxRemoteDeletes?: number;
  log?: (msg: string) => void;
  /** Called before the engine writes or removes a file (to ignore our own events). */
  onLocalWrite?: (path: string) => void;
  /** Identifies the ignore rules; a change makes the engine look again at
   *  files it left out before. */
  scope?: string;
}

export interface SyncReport {
  downloaded: string[];
  removed: string[];
  pushed: string[];
  /** Notes that now hold git-style conflict markers. */
  marked: string[];
  /** Conflict copies (settings, attachments) created for this push. */
  conflicts: string[];
  /** Files that can't be synced, each with the reason. */
  problems: string[];
  /** A message from the server for the owner. */
  warning?: string;
  head: string | null;
}

interface Local {
  size: number;
  mtime: number;
  sha256: string;
}

type Scan = Map<string, Local>;

/** Paths that a case-insensitive disk treats as the same file. */
const fold = (path: string) => path.normalize("NFC").toLowerCase();

const randomId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Save progress this often while downloading, so a killed first sync
 *  doesn't start from nothing. */
const SAVE_EVERY = 100;

export class SyncEngine {
  private state: SyncState | null = null;
  private pendingRenames: { from: string; to: string }[] = [];
  /** path -> hash of untracked files, so they aren't re-read every sync. */
  private hashCache = new Map<string, Local>();
  private maxUpload = Infinity;

  constructor(
    private fs: VaultFs,
    private t: Transport,
    private store: StateStore,
    private opts: EngineOptions,
  ) {}

  private log(msg: string) {
    this.opts.log?.(msg);
  }

  /** Tell the engine about a rename seen in the app, so history follows it. */
  noteRename(from: string, to: string) {
    this.pendingRenames.push({ from, to });
  }

  /** Forget everything this device knows. The next sync compares all files. */
  async resetState(): Promise<void> {
    const st = await this.loadState();
    const fresh = emptyState();
    fresh.serverId = st.serverId;
    this.state = fresh;
    this.hashCache.clear();
    await this.store.save(fresh);
  }

  private async loadState(): Promise<SyncState> {
    if (!this.state) this.state = (await this.store.load()) ?? emptyState();
    return this.state;
  }

  async sync(): Promise<SyncReport> {
    const st = await this.loadState();
    const report: SyncReport = { downloaded: [], removed: [], pushed: [], marked: [], conflicts: [], problems: [], head: st.head };

    const hello = await this.t.hello();
    if (hello.protocol !== PROTOCOL_VERSION) {
      throw new StoppedError(
        `server speaks protocol ${hello.protocol}, this plugin speaks ${PROTOCOL_VERSION}; update the plugin or the server`,
      );
    }
    if (hello.stopped) throw new StoppedError(hello.stopped);
    this.maxUpload = hello.max_upload_bytes ?? Infinity;
    if (hello.warning) report.warning = hello.warning;
    if (st.serverId && st.serverId !== hello.server_id) {
      this.log("server repo changed; starting over (nothing is deleted)");
      this.forget(st);
    } else if (hello.reset) {
      this.log("server asked this device to start over");
      this.forget(st);
      // Saved before the full listing ends the reset on the server: if we
      // are killed halfway, the old state must not send the deletes again.
      await this.store.save(st);
    }
    st.serverId = hello.server_id;
    for (const r of this.pendingRenames.splice(0)) addRename(st, r.from, r.to);

    let scan = await this.scan(st, report);
    await this.settleInflight(st, scan, report);
    await this.pull(st, scan, st.head, report);
    if (st.scope !== this.opts.scope && (await this.pull(st, scan, null, report))) st.scope = this.opts.scope;

    const changes = this.localChanges(st, scan, report);
    if (changes.length > 0) {
      // (A vault that suddenly looks empty sends a mass delete, which the
      // server quarantines and stops this device for review.)
      const preHead = st.head;
      const resp = await this.pushChanges(st, changes);
      await this.applyResults(st, scan, changes, resp, report);
      delete st.inflight;
      await this.store.save(st);
      // Pick up anything another device committed between our pull and push.
      scan = await this.scan(st, report);
      await this.pull(st, scan, preHead, report);
    } else {
      st.renames = [];
    }
    await this.store.save(st);
    report.head = st.head;
    return report;
  }

  private forget(st: SyncState) {
    st.head = null;
    st.files = {};
    st.renames = [];
    delete st.inflight;
  }

  /**
   * If the last push's response never arrived (or we were killed before
   * recording it), find out what the server did with it. Without this, text
   * that already reached the server would look like a second edit, and be
   * added twice or conflict with itself.
   */
  private async settleInflight(st: SyncState, scan: Scan, report: SyncReport) {
    const sent = st.inflight;
    if (!sent) return;
    const resp = await this.t.pushResult(sent.id);
    if (resp) {
      this.log("recovered the outcome of an interrupted push");
      await this.applyResults(st, scan, sent.changes, resp, report);
    } else {
      // It never got there: its renames are still to be sent.
      const later = st.renames;
      st.renames = [];
      for (const r of [...sent.renames, ...later]) addRename(st, r.from, r.to);
    }
    delete st.inflight;
    await this.store.save(st);
  }

  // ---- scanning -------------------------------------------------------------

  private async scan(st: SyncState, report: SyncReport): Promise<Scan> {
    const scan: Scan = new Map();
    for (const f of await this.fs.list()) {
      if (this.opts.isIgnored(f.path)) continue;
      const invalid = invalidPath(f.path);
      if (invalid) {
        addProblem(report, f.path, invalid);
        continue;
      }
      const rec = st.files[f.path];
      const cached = this.hashCache.get(f.path);
      let sha: string;
      if (rec && rec.size === f.size && rec.mtime === f.mtime) sha = rec.sha256;
      else if (cached && cached.size === f.size && cached.mtime === f.mtime) sha = cached.sha256;
      else {
        sha = await sha256Hex(await this.fs.read(f.path));
        this.hashCache.set(f.path, { size: f.size, mtime: f.mtime, sha256: sha });
      }
      if (rec && rec.sha256 === sha) {
        rec.size = f.size;
        rec.mtime = f.mtime;
      }
      scan.set(f.path, { size: f.size, mtime: f.mtime, sha256: sha });
    }
    return scan;
  }

  /** True if the file is exactly as the scan saw it (or still absent). */
  private async unchangedSinceScan(path: string, scan: Scan): Promise<boolean> {
    const now = await this.fs.stat(path);
    const then = scan.get(path);
    if (!now && !then) return true;
    if (!now || !then) return false;
    if (now.size !== then.size) return false;
    // Touched but maybe not changed: only the content counts.
    return now.mtime === then.mtime || (await sha256Hex(await this.fs.read(path))) === then.sha256;
  }

  // ---- pulling --------------------------------------------------------------

  /** False if some file had to be skipped. Then `head` stays where it was, so
   *  the next sync is told about that file again. */
  private async pull(st: SyncState, scan: Scan, since: string | null, report: SyncReport): Promise<boolean> {
    const resp = await this.t.changes(since);
    if (since !== null && resp.full) {
      // The server doesn't know the commit we synced to: it was restored
      // from an older backup. What we have may be newer, so nothing here may
      // be overwritten or removed; compare everything instead.
      this.log("the server went back in time; starting over (nothing is deleted)");
      this.forget(st);
      await this.store.save(st);
    }
    let complete = true;
    let applied = 0;
    const apply = async (ch: RemoteChange) => {
      if (!(await this.applyRemote(st, scan, ch, report))) complete = false;
      else if (++applied % SAVE_EVERY === 0) await this.store.save(st);
    };
    const listed = new Set<string>();
    // Deletes first: a rename that only changes case is a delete and a new
    // file that are the same file on a case-insensitive disk.
    const ordered = [...resp.changes.filter((c) => c.op === "delete"), ...resp.changes.filter((c) => c.op !== "delete")];
    for (const ch of ordered) {
      if (this.opts.isIgnored(ch.path)) continue;
      listed.add(ch.path);
      await apply(ch);
    }
    if (resp.full) {
      const gone = Object.keys(st.files).filter((p) => !listed.has(p) && !this.opts.isIgnored(p));
      const max = this.opts.maxRemoteDeletes ?? 20;
      if (gone.length > max) {
        throw new StoppedError(`the server's file list would remove ${gone.length} files here; stopping to be safe`);
      }
      for (const path of gone) await apply({ op: "delete", path });
    }
    if (complete) st.head = resp.head;
    await this.store.save(st);
    return complete;
  }

  /** False if the file couldn't be brought up to date now. */
  private async applyRemote(st: SyncState, scan: Scan, ch: RemoteChange, report: SyncReport): Promise<boolean> {
    const path = ch.path;
    const rec = st.files[path];
    const loc = scan.get(path);
    if (ch.op === "upsert") {
      if (rec && rec.blob === ch.blob) return true; // already have it (local edits go out in the push)
      if (loc && !rec) {
        // A file we never synced is already here: adopt it if identical,
        // otherwise the push lets the server merge or keep both.
        if (await this.localMatches(path, loc, ch.blob, ch.lfs)) {
          st.files[path] = { blob: ch.blob, sha256: loc.sha256, size: loc.size, mtime: loc.mtime };
        }
        return true;
      }
      const dirty = loc ? loc.sha256 !== rec?.sha256 : !!rec;
      if (dirty) return true; // local edit or local delete wins here; the push sorts it out
      if (!loc && (await this.fs.stat(path))) {
        const twin = [...scan.keys()].find((p) => fold(p) === fold(path));
        if (twin) addProblem(report, path, `this device can't tell it apart from ${twin}; rename one of them`);
        return false;
      }
      if (!(await this.download(st, scan, path, ch.blob, ch.lfs, ch.size))) return false;
      report.downloaded.push(path);
    } else {
      if (!rec) return true; // never synced here: keep it (a local new file gets pushed)
      if (loc && loc.sha256 !== rec.sha256) return true; // edited here: the edit wins
      if (loc) {
        if (!(await this.unchangedSinceScan(path, scan))) return false;
        this.opts.onLocalWrite?.(path);
        await this.fs.remove(path);
        scan.delete(path);
        report.removed.push(path);
      }
      delete st.files[path];
    }
    return true;
  }

  private async localMatches(path: string, loc: Local, blob: string, lfs?: LfsRef): Promise<boolean> {
    if (lfs) return loc.sha256 === lfs.oid;
    return (await gitBlobSha1(await this.fs.read(path))) === blob;
  }

  /** Downloads, verifies and writes one file. False if skipped because the
   *  local file changed since the scan. */
  private async download(st: SyncState, scan: Scan, path: string, blob: string, lfs?: LfsRef, size?: number): Promise<boolean> {
    const data = lfs ? await this.t.downloadLfs(lfs.oid, lfs.size) : await this.t.downloadBlob(blob, size);
    const sha = await sha256Hex(data);
    if (lfs ? sha !== lfs.oid : (await gitBlobSha1(data)) !== blob) {
      throw new Error(`download of ${path} failed its hash check; nothing was written`);
    }
    if (!(await this.unchangedSinceScan(path, scan))) return false;
    this.opts.onLocalWrite?.(path);
    const stat = await this.fs.write(path, data);
    st.files[path] = { blob, sha256: sha, size: stat.size, mtime: stat.mtime };
    scan.set(path, { size: stat.size, mtime: stat.mtime, sha256: sha });
    this.hashCache.delete(path);
    return true;
  }

  // ---- pushing --------------------------------------------------------------

  private localChanges(st: SyncState, scan: Scan, report: SyncReport): PushChange[] {
    const untracked = new Set([...scan.keys()].filter((p) => !st.files[p]));
    const missing = new Set(Object.keys(st.files).filter((p) => !scan.has(p) && !this.opts.isIgnored(p)));
    const changes: PushChange[] = [];

    const rename = (from: string, to: string) => {
      const rec = st.files[from] as FileRecord;
      const loc = scan.get(to) as Local;
      changes.push({ op: "rename", from, path: to, base: rec.blob, sha256: loc.sha256, size: loc.size });
      missing.delete(from);
      untracked.delete(to);
    };
    // Renames the app told us about (content may also have changed)...
    for (const r of st.renames) {
      if (missing.has(r.from) && untracked.has(r.to)) rename(r.from, r.to);
    }
    // ...and moves we can see by identical content (folder renames, the
    // settings folder, or changes made while Obsidian was closed).
    for (const from of [...missing]) {
      const sha = st.files[from].sha256;
      const candidates = [...untracked].filter((u) => scan.get(u)?.sha256 === sha);
      if (candidates.length === 1) rename(from, candidates[0]);
    }

    for (const [path, loc] of scan) {
      const rec = st.files[path];
      if (rec && rec.sha256 !== loc.sha256) {
        changes.push({ op: "upsert", path, base: rec.blob, sha256: loc.sha256, size: loc.size });
      }
    }
    for (const path of untracked) {
      const loc = scan.get(path) as Local;
      changes.push({ op: "upsert", path, base: null, sha256: loc.sha256, size: loc.size });
    }
    for (const path of missing) {
      changes.push({ op: "delete", path, base: st.files[path].blob });
    }
    // A file over the server's limit must not hold up all the others.
    return changes.filter((c) => {
      if (c.op === "delete" || c.size <= this.maxUpload) return true;
      addProblem(report, c.path, `it is larger than the server's limit of ${Math.floor(this.maxUpload / 1048576)} MB`);
      return false;
    });
  }

  private async pushChanges(st: SyncState, changes: PushChange[]): Promise<PushResponse> {
    const bodies = new Map<string, string>(); // sha256 -> a path holding it
    for (const c of changes) {
      if (c.op !== "delete") bodies.set(c.sha256, c.path);
    }
    const upload = async (shas: string[]) => {
      for (const sha of shas) {
        const path = bodies.get(sha) as string;
        const data = await this.fs.read(path);
        if ((await sha256Hex(data)) !== sha) {
          throw new RetryError(`${path} changed while syncing`);
        }
        await this.t.upload(sha, data);
      }
    };
    await upload(await this.t.missing([...bodies.keys()]));
    // Remember what is being sent, in case the response gets lost.
    const id = randomId();
    st.inflight = { id, changes, renames: st.renames };
    st.renames = [];
    await this.store.save(st);
    const req = { protocol: PROTOCOL_VERSION, id, changes };
    try {
      return await this.t.push(req);
    } catch (e) {
      if (e instanceof ServerError && e.code === "missing_upload") {
        await upload([...bodies.keys()]);
        return await this.t.push(req);
      }
      if (e instanceof ServerError && (e.code === "quarantined" || e.code === "stopped")) {
        throw new StoppedError(e.message);
      }
      throw e;
    }
  }

  private async applyResults(st: SyncState, scan: Scan, changes: PushChange[], resp: PushResponse, report: SyncReport) {
    const pushed = new Map<string, { sha256: string } | null>(); // null = deleted
    for (const c of changes) {
      if (c.op === "upsert") pushed.set(c.path, { sha256: c.sha256 });
      else if (c.op === "delete") pushed.set(c.path, null);
      else {
        pushed.set(c.from, null);
        pushed.set(c.path, { sha256: c.sha256 });
      }
      report.pushed.push(c.path);
    }
    // Removals first, for renames that only change case (see pull).
    const results = [...resp.results.filter((r) => r.blob === null), ...resp.results.filter((r) => r.blob !== null)];
    for (const r of results) {
      if (r.status === "conflict_copy") report.conflicts.push(r.path);
      if (r.status === "marked") report.marked.push(r.path);
      const mine = pushed.get(r.path);
      const loc = scan.get(r.path);
      const rec = st.files[r.path];
      if (r.accepted && mine !== undefined) {
        if (r.blob === null || mine === null) delete st.files[r.path];
        else st.files[r.path] = record(r.blob, mine.sha256, loc);
        continue;
      }
      // The server ended up with something else (merged, kept, conflict,
      // conflict copy): make this device match, but only if the file here is
      // still what we sent (or, for a path we didn't send, last synced).
      const expected = mine === undefined ? rec?.sha256 : mine?.sha256;
      if (loc?.sha256 !== expected || !(await this.unchangedSinceScan(r.path, scan))) {
        // Edited since. The server has merged what we sent, so that is what
        // the next edit must be compared against, not the older base.
        if (mine && r.blob !== null && r.sent) st.files[r.path] = record(r.sent, mine.sha256, loc);
        continue;
      }
      if (r.blob === null) {
        if (loc) {
          this.opts.onLocalWrite?.(r.path);
          await this.fs.remove(r.path);
          scan.delete(r.path);
        }
        delete st.files[r.path];
      } else if (await this.download(st, scan, r.path, r.blob, r.lfs)) {
        report.downloaded.push(r.path);
      }
    }
  }
}

/** A file record. The local size and time are only kept if the scan saw this
 *  very content; otherwise the next scan has to hash the file. */
function record(blob: string, sha256: string, loc: Local | undefined): FileRecord {
  const same = loc?.sha256 === sha256;
  return { blob, sha256, size: same ? loc.size : -1, mtime: same ? loc.mtime : -1 };
}

function addProblem(report: SyncReport, path: string, why: string) {
  const line = `${path}: ${why}`;
  if (!report.problems.includes(line)) report.problems.push(line);
}

/** Adds a rename to the journal, collapsing chains (a->b, b->c = a->c). */
function addRename(st: SyncState, from: string, to: string) {
  const prev = st.renames.find((r) => r.to === from);
  if (prev) {
    prev.to = to;
    if (prev.from === prev.to) st.renames = st.renames.filter((r) => r !== prev);
  } else {
    st.renames.push({ from, to });
  }
}
