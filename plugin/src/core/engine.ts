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
}

export interface SyncReport {
  downloaded: string[];
  removed: string[];
  pushed: string[];
  /** Notes that now hold git-style conflict markers. */
  marked: string[];
  /** Conflict copies (settings, attachments) created for this push. */
  conflicts: string[];
  head: string | null;
}

interface Local {
  size: number;
  mtime: number;
  sha256: string;
}

type Scan = Map<string, Local>;

export class SyncEngine {
  private state: SyncState | null = null;
  private pendingRenames: { from: string; to: string }[] = [];
  /** path -> hash of untracked files, so they aren't re-read every sync. */
  private hashCache = new Map<string, Local>();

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
    const report: SyncReport = { downloaded: [], removed: [], pushed: [], marked: [], conflicts: [], head: st.head };

    const hello = await this.t.hello();
    if (hello.protocol !== PROTOCOL_VERSION) {
      throw new StoppedError(
        `server speaks protocol ${hello.protocol}, this plugin speaks ${PROTOCOL_VERSION}; update the plugin or the server`,
      );
    }
    if (hello.stopped) throw new StoppedError(hello.stopped);
    if (st.serverId && st.serverId !== hello.server_id) {
      this.log("server repo changed; starting over (nothing is deleted)");
      this.forget(st);
    } else if (hello.reset) {
      this.log("server asked this device to start over");
      this.forget(st);
    }
    st.serverId = hello.server_id;
    for (const r of this.pendingRenames.splice(0)) addRename(st, r.from, r.to);

    let scan = await this.scan(st);
    await this.pull(st, scan, st.head, report);

    const changes = await this.localChanges(st, scan);
    if (changes.length > 0) {
      // (A vault that suddenly looks empty sends a mass delete, which the
      // server quarantines and stops this device for review.)
      const preHead = st.head;
      const resp = await this.pushChanges(changes);
      await this.applyResults(st, scan, changes, resp, report);
      st.renames = [];
      await this.store.save(st);
      // Pick up anything another device committed between our pull and push.
      scan = await this.scan(st);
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
  }

  // ---- scanning -------------------------------------------------------------

  private async scan(st: SyncState): Promise<Scan> {
    const scan: Scan = new Map();
    for (const f of await this.fs.list()) {
      if (this.opts.isIgnored(f.path)) continue;
      const rec = st.files[f.path];
      const cached = this.hashCache.get(f.path);
      let sha: string;
      if (rec && rec.size === f.size && rec.mtime === f.mtime) sha = rec.sha256;
      else if (cached && cached.size === f.size && cached.mtime === f.mtime) sha = cached.sha256;
      else {
        sha = await sha256Hex(await this.fs.read(f.path));
        this.hashCache.set(f.path, { size: f.size, mtime: f.mtime, sha256: sha });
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
    return now.size === then.size && now.mtime === then.mtime;
  }

  // ---- pulling --------------------------------------------------------------

  private async pull(st: SyncState, scan: Scan, since: string | null, report: SyncReport) {
    const resp = await this.t.changes(since);
    const listed = new Set<string>();
    for (const ch of resp.changes) {
      if (this.opts.isIgnored(ch.path)) continue;
      listed.add(ch.path);
      await this.applyRemote(st, scan, ch, report);
    }
    if (resp.full) {
      const gone = Object.keys(st.files).filter((p) => !listed.has(p) && !this.opts.isIgnored(p));
      const max = this.opts.maxRemoteDeletes ?? 20;
      if (gone.length > max) {
        throw new StoppedError(`the server's file list would remove ${gone.length} files here; stopping to be safe`);
      }
      for (const path of gone) await this.applyRemote(st, scan, { op: "delete", path }, report);
    }
    st.head = resp.head;
    await this.store.save(st);
  }

  private async applyRemote(st: SyncState, scan: Scan, ch: RemoteChange, report: SyncReport) {
    const path = ch.path;
    const rec = st.files[path];
    const loc = scan.get(path);
    if (ch.op === "upsert") {
      if (rec && rec.blob === ch.blob) return; // already have it (local edits go out in the push)
      if (loc && !rec) {
        // A file we never synced is already here: adopt it if identical,
        // otherwise the push lets the server merge or keep both.
        if (await this.localMatches(path, loc, ch.blob, ch.lfs)) {
          st.files[path] = { blob: ch.blob, sha256: loc.sha256, size: loc.size, mtime: loc.mtime };
        }
        return;
      }
      const dirty = loc ? loc.sha256 !== rec?.sha256 : !!rec;
      if (dirty) return; // local edit or local delete wins here; the push sorts it out
      if (await this.download(st, scan, path, ch.blob, ch.lfs)) report.downloaded.push(path);
    } else {
      if (!rec) return; // never synced here: keep it (a local new file gets pushed)
      if (loc && loc.sha256 !== rec.sha256) return; // edited here: the edit wins
      if (loc) {
        if (!(await this.unchangedSinceScan(path, scan))) return;
        this.opts.onLocalWrite?.(path);
        await this.fs.remove(path);
        scan.delete(path);
        report.removed.push(path);
      }
      delete st.files[path];
    }
  }

  private async localMatches(path: string, loc: Local, blob: string, lfs?: LfsRef): Promise<boolean> {
    if (lfs) return loc.sha256 === lfs.oid;
    return (await gitBlobSha1(await this.fs.read(path))) === blob;
  }

  /** Downloads, verifies and writes one file. False if skipped because the
   *  local file changed since the scan. */
  private async download(st: SyncState, scan: Scan, path: string, blob: string, lfs?: LfsRef): Promise<boolean> {
    const data = lfs ? await this.t.downloadLfs(lfs.oid) : await this.t.downloadBlob(blob);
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

  private async localChanges(st: SyncState, scan: Scan): Promise<PushChange[]> {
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
    return changes;
  }

  private async pushChanges(changes: PushChange[]): Promise<PushResponse> {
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
    const req = { protocol: PROTOCOL_VERSION, changes };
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
    for (const r of resp.results) {
      if (r.status === "conflict_copy") report.conflicts.push(r.path);
      if (r.status === "marked") report.marked.push(r.path);
      const mine = pushed.get(r.path);
      if (r.accepted && mine !== undefined) {
        if (r.blob === null) delete st.files[r.path];
        else {
          // size/mtime of -1 make the next scan re-hash if the file is gone.
          const loc = scan.get(r.path);
          st.files[r.path] = {
            blob: r.blob,
            sha256: (mine as { sha256: string }).sha256,
            size: loc?.size ?? -1,
            mtime: loc?.mtime ?? -1,
          };
        }
        continue;
      }
      // The server ended up with something else (merged, kept, conflict,
      // conflict copy): make this device match, unless the file was edited
      // since the scan (then the next sync pushes that edit on top).
      if (!(await this.unchangedSinceScan(r.path, scan))) continue;
      if (r.blob === null) {
        if (scan.has(r.path)) {
          this.opts.onLocalWrite?.(r.path);
          await this.fs.remove(r.path);
          scan.delete(r.path);
        }
        delete st.files[r.path];
      } else {
        await this.download(st, scan, r.path, r.blob, r.lfs);
        report.downloaded.push(r.path);
      }
    }
  }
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
