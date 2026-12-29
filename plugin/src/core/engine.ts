// The sync engine. Pure TypeScript with no Obsidian imports, so it runs
// unchanged in tests against a real vaultd.
//
// One sync is: pull what changed on the server, push what changed here, then
// pull again to pick up anything another device pushed meanwhile.
//
// Safety rules:
// - What the server has is written down (`todo`) before any file is touched,
//   and crossed off when done. See SyncState for the invariant.
// - A local file is only overwritten or removed when it still is what this
//   device last synced, so edits made while a sync runs are never clobbered;
//   they go out with the next sync.
// - One file that can't be synced is reported and never holds up the others.
// - Every download is checked against its hash before it is written.
// - Merging and conflict handling happen on the server, where git runs.

import { gitBlobSha1, sha256Hex } from "./hash";
import { canonical, invalidPath } from "./ignore";
import { OfflineError, ServerError } from "./http";
import { PROTOCOL_VERSION, type ChangesResponse, type FileDates, type KnownDates, type PushChange, type PushResponse } from "./protocol";
import { emptyState, type FileRecord, type FileStat, type RemoteFile, type StateStore, type SyncState, type Transport, type VaultFs } from "./types";

export { OfflineError, ServerError };

/** The server stopped this device (safety guard) or the protocol differs. */
export class StoppedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoppedError";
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
  /** Remote changes still waiting to be applied here. */
  waiting: number;
  /** A message from the server for the owner. */
  warning?: string;
  head: string | null;
}

interface Local {
  size: number;
  mtime: number;
  ctime?: number;
  sha256: string;
}

type Scan = Map<string, Local>;

/** Paths that a case-insensitive disk treats as the same file. */
const fold = (path: string) => canonical(path).toLowerCase();

const randomId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Save progress this often while downloading. Less often only means that
 *  more files are hashed again after being killed. */
const SAVE_EVERY = 100;

/** From this size, files are attachments that no editor saves as you type,
 *  and too big to hold twice in a phone's memory. */
const BIG = 5 * 1024 * 1024;

/** Shorter files are written in one piece (on a Mac). */
const PIECE = 512 * 1024;

/** By then an open editor has saved (after 2 s) or taken over a download. */
export const EDITOR_SETTLES_MS = 4000;
const MAX_PREV = 8;

export class SyncEngine {
  private state: SyncState | null = null;
  private pendingRenames: { from: string; to: string }[] = [];
  /** path -> hash of untracked files, so they aren't re-read every sync. */
  private hashCache = new Map<string, Local>();
  /** Records to `check` whose file was already gone at the last scan. What
   *  it was moved over has been read since. */
  private gone = new Set<string>();
  private maxUpload = Infinity;
  /** Files that are there but can't be read or synced: neither edits nor
   *  deletes, so they are left alone. */
  private untouchable = new Set<string>();
  /** Synced path -> path on this disk, where they differ only in case. */
  private onDisk = new Map<string, string>();
  /** Pushes the server refused, and what was refused, so that the same body
   *  isn't uploaded again every minute. */
  private refused = new Map<string, { key: string; why: string }>();
  private store: StateStore;
  private stopped = false;

  constructor(
    private fs: VaultFs,
    private t: Transport,
    store: StateStore,
    private opts: EngineOptions,
  ) {
    this.store = {
      load: () => store.load(),
      save: async (st) => {
        this.goOn();
        await store.save(st);
      },
    };
  }

  /** Ends a running sync at its next step, for when another engine takes
   *  over (the plugin was reloaded or its settings changed). */
  stop() {
    this.stopped = true;
  }

  private goOn() {
    if (this.stopped) throw new OfflineError("this sync was ended");
  }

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
    fresh.writing = alone(st.writing);
    this.state = fresh;
    this.hashCache.clear();
    await this.store.save(fresh);
  }

  private async loadState(): Promise<SyncState> {
    if (!this.state) this.state = (await this.store.load()) ?? emptyState();
    return this.state;
  }

  /** When a sync last finished, if ever (ms since 1970). */
  async lastSync(): Promise<number | undefined> {
    return (await this.loadState()).lastSync;
  }

  async sync(): Promise<SyncReport> {
    const st = await this.loadState();
    const report: SyncReport = {
      downloaded: [],
      removed: [],
      pushed: [],
      marked: [],
      conflicts: [],
      problems: [],
      waiting: 0,
      head: st.head,
    };

    const hello = await this.t.hello();
    if (hello.protocol !== PROTOCOL_VERSION) {
      throw new StoppedError(
        `server speaks protocol ${hello.protocol}, this plugin speaks ${PROTOCOL_VERSION}; update the plugin or the server`,
      );
    }
    if (hello.stopped) throw new StoppedError(hello.stopped);
    this.maxUpload = hello.max_upload_bytes ?? Infinity;
    if (hello.warning) report.warning = hello.warning;
    if ((st.serverId && st.serverId !== hello.server_id) || hello.reset) {
      this.log(hello.reset ? "server asked this device to start over" : "server repo changed; starting over (nothing is deleted)");
      this.forget(st);
      st.serverId = hello.server_id;
      // Saved before the full listing ends the reset on the server: if we
      // are killed halfway, the old state must not send the deletes again.
      await this.store.save(st);
    }
    st.serverId = hello.server_id;
    for (const r of this.pendingRenames.splice(0)) {
      addRename(st, r.from, r.to);
      // Two files that swapped names can have the same size and time.
      for (const p of [r.from, r.to]) {
        this.hashCache.delete(p);
        if (st.files[p]) st.files[p].check = true;
      }
    }

    let scan = await this.scan(st, report);
    await this.settleTorn(st, scan, report);
    await this.adoptFinished(st, scan);
    await this.settleInflight(st, scan, report);
    await this.pull(st, scan, st.head, report);
    if (st.scope !== this.opts.scope) {
      await this.pull(st, scan, null, report);
      st.scope = this.opts.scope;
    }

    const changes = await this.localChanges(st, scan, report);
    const sent = changes.length > 0 ? await this.pushChanges(st, changes, report) : null;
    if (sent) {
      this.applyResults(st, scan, sent.changes, sent.resp, report);
      // Pick up what the push did, and anything another device committed.
      scan = await this.scan(st, report);
      await this.settleTorn(st, scan, report);
      await this.pull(st, scan, st.head, report);
    }
    // Keep only renames that still have to be sent (the file is held back).
    st.renames = st.renames.filter((r) => st.files[r.from] && !scan.has(r.from) && scan.has(r.to));
    st.lastSync = Date.now();
    await this.store.save(st);
    report.waiting = Object.keys(st.todo).length;
    report.head = st.head;
    return report;
  }

  private forget(st: SyncState) {
    st.head = null;
    st.files = {};
    st.todo = {};
    st.renames = [];
    st.writing = alone(st.writing);
    delete st.inflight;
    delete st.ahead;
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
      this.applyResults(st, scan, sent.changes, resp, report);
    } else if (Object.keys(st.ahead ?? {}).length) {
      this.log("the server lost a push it had confirmed; starting over (nothing is deleted)");
      this.forget(st);
    } else {
      // It never got there: its renames are still to be sent.
      const later = st.renames;
      st.renames = [];
      for (const r of [...sent.renames, ...later]) addRename(st, r.from, r.to);
      delete st.inflight;
    }
    await this.store.save(st);
  }

  // ---- scanning -------------------------------------------------------------

  private async scan(st: SyncState, report: SyncReport): Promise<Scan> {
    const scan: Scan = new Map();
    this.untouchable.clear();
    const files = (await this.fs.list()).filter((f) => !this.opts.isIgnored(f.path));
    this.matchCase(
      st,
      files.map((f) => f.path),
    );
    const synced = new Map([...this.onDisk].map(([s, disk]) => [disk, s]));
    const listed = new Set(files.map((f) => synced.get(f.path) ?? f.path));
    const alike = this.lookAlikes(st, listed);
    let allRead = true;
    for (const f of files) {
      const path = synced.get(f.path) ?? f.path;
      const invalid = invalidPath(path);
      if (invalid) {
        addProblem(report, path, invalid);
        this.untouchable.add(path);
        continue;
      }
      const rec = st.files[path];
      const cached = this.hashCache.get(path);
      let sha: string;
      const unique = !alike.has(stamp(f));
      if (unique && rec && !rec.check && rec.size === f.size && rec.mtime === f.mtime) sha = rec.sha256;
      else if (unique && cached && cached.size === f.size && cached.mtime === f.mtime) sha = cached.sha256;
      else {
        try {
          sha = await sha256Hex(await this.fs.read(f.path));
        } catch (e) {
          if (!(await this.fs.stat(f.path))) continue; // deleted meanwhile
          // There but unreadable: that is not a delete.
          allRead = false;
          addProblem(report, path, `can't be read here (${message(e)})`);
          this.untouchable.add(path);
          continue;
        }
        this.hashCache.set(path, { size: f.size, mtime: f.mtime, sha256: sha });
      }
      if (rec && rec.sha256 === sha) {
        rec.size = f.size;
        rec.mtime = f.mtime;
        delete rec.check;
        // (A clock set back must not keep it forever.)
        if (rec.prevAt !== undefined && Math.abs(Date.now() - rec.prevAt) >= EDITOR_SETTLES_MS) {
          delete rec.prev;
          delete rec.prevAt;
        }
      }
      scan.set(path, { size: f.size, mtime: f.mtime, ctime: f.ctime, sha256: sha });
    }
    if (!allRead) return scan;
    // What files that are gone looked like has served its purpose now.
    for (const p of [...this.hashCache.keys()]) if (!listed.has(p)) this.hashCache.delete(p);
    this.gone = new Set(Object.keys(st.files).filter((p) => st.files[p].check && !listed.has(p)));
    return scan;
  }

  /**
   * Size and time tell whether a file changed, but not when another file with
   * other content has the same: that one may have been moved here outside
   * Obsidian. Files that a script or an unzip made can share a time, now that
   * dates are kept. (Copies of one file are no problem, and not read again.)
   */
  private lookAlikes(st: SyncState, listed: Set<string>): Set<string> {
    const content = new Map<string, string>();
    const alike = new Set<string>();
    const see = (f: { size: number; mtime: number }, what: string) => {
      const k = stamp(f);
      const other = content.get(k);
      if (other === undefined) content.set(k, what);
      else if (other !== what) alike.add(k);
    };
    for (const [p, rec] of Object.entries(st.files)) {
      if (rec.check && this.gone.has(p) && !listed.has(p)) continue;
      see(rec, rec.check ? `? ${p}` : rec.sha256);
    }
    for (const c of this.hashCache.values()) see(c, c.sha256);
    return alike;
  }

  /**
   * On a disk that ignores case, a folder can keep its old spelling (`Trips`)
   * when its files arrive as `trips/a.md`. That is the same file, not a
   * rename; treating it as one would make two devices rename it back and
   * forth forever. Only a rename the user made here counts as one.
   */
  private matchCase(st: SyncState, listed: string[]) {
    this.onDisk.clear();
    const strangers = listed.filter((p) => !st.files[p]);
    if (!strangers.length) return;
    const here = new Set(listed);
    const known = new Map<string, string>();
    for (const p of [...Object.keys(st.todo), ...Object.keys(st.files)]) {
      const gone = !st.files[p] && st.todo[p].blob === null;
      if (!here.has(p) && !gone && !this.opts.isIgnored(p)) known.set(fold(p), p);
    }
    if (!known.size) return;
    const renamed = [...st.renames, ...this.pendingRenames].map((r) => r.to);
    for (const p of strangers) {
      const k = known.get(fold(p));
      if (!k || renamed.some((to) => p === to || p.startsWith(to + "/"))) continue;
      this.onDisk.set(k, p);
      known.delete(fold(p));
    }
  }

  private disk(path: string): string {
    return this.onDisk.get(path) ?? path;
  }

  // ---- pulling --------------------------------------------------------------

  /** Learns what changed on the server since `since` (null: everything), and
   *  applies what can be applied. */
  private async pull(st: SyncState, scan: Scan, since: string | null, report: SyncReport) {
    let resp = await this.t.changes(since);
    let trusted = false;
    if (since !== null && !resp.full) {
      // A change of ours that another device has undone already is none
      // between `since` and now, but it is one to us.
      const listed = new Set(resp.changes.map((ch) => ch.path));
      const undone = Object.entries(st.ahead ?? {}).some(([p, was]) => !listed.has(p) && known(st, p) !== was);
      if (undone) {
        // (The server knew `since`, so this is as good as what it listed.)
        resp = await this.t.changes(null);
        trusted = true;
      }
    } else if (since !== null) {
      // The server doesn't know the commit we synced to: it was restored
      // from an older backup. What we have may be newer, so nothing here may
      // be overwritten or removed; compare everything instead.
      this.log("the server went back in time; starting over (nothing is deleted)");
      this.forget(st);
    }
    const news: Record<string, RemoteFile> = {};
    for (const ch of resp.changes) {
      if (this.opts.isIgnored(ch.path)) continue;
      news[ch.path] = ch.op === "delete" ? { blob: null } : { blob: ch.blob, size: ch.size, lfs: ch.lfs, mtime: ch.mtime, ctime: ch.ctime };
    }
    if (resp.full) {
      const gone = Object.keys(st.files).filter((p) => !news[p] && !this.opts.isIgnored(p));
      const max = this.opts.maxRemoteDeletes ?? 20;
      if (gone.length > max && !trusted) {
        throw new StoppedError(`the server's file list would remove ${gone.length} files here; stopping to be safe`);
      }
      for (const path of gone) news[path] = { blob: null };
      // (New files of which the writing failed have no record yet.)
      for (const [p, w] of Object.entries(st.writing ?? {})) if (!w.alone) news[p] ??= { blob: null };
      st.todo = {};
    }
    const changed = resp.full || st.head !== resp.head || !!st.inflight;
    Object.assign(st.todo, news);
    st.head = resp.head;
    delete st.inflight; // its outcome is in `files` now (see applyResults)
    delete st.ahead;
    for (const [path, want] of Object.entries(st.todo)) {
      // A file that is still to be completed will then have another version.
      const same = !st.writing?.[path] && (st.files[path]?.blob ?? null) === want.blob;
      if (same || this.opts.isIgnored(path)) delete st.todo[path];
    }
    if (changed) await this.store.save(st);

    // Deletes first: a rename that only changes case is a delete and a new
    // file that are the same file on a case-insensitive disk.
    const paths = Object.keys(st.todo);
    const ordered = [...paths.filter((p) => st.todo[p].blob === null), ...paths.filter((p) => st.todo[p].blob !== null)];
    let applied = 0;
    for (const path of ordered) {
      try {
        if (!(await this.applyRemote(st, scan, path, st.todo[path], report))) continue;
        delete st.todo[path];
        if (++applied % SAVE_EVERY === 0) await this.store.save(st);
      } catch (e) {
        if (stopsSync(e)) throw e;
        addProblem(report, path, `the server's version can't be put here (${message(e)})`);
      }
    }
    if (applied) await this.store.save(st);
    if (resp.full) await this.fillDates(st, scan, resp, report);
  }

  /** After a full listing, tells the server the dates it doesn't know (it
   *  was rebuilt from the mirror, say). Never worth failing a sync for. */
  private async fillDates(st: SyncState, scan: Scan, resp: ChangesResponse, report: SyncReport) {
    const files: KnownDates[] = [];
    for (const ch of resp.changes) {
      if (ch.op === "delete" || ch.mtime !== undefined) continue;
      const loc = scan.get(ch.path);
      const rec = st.files[ch.path];
      if (report.downloaded.includes(ch.path)) continue; // its date here is that of the download
      if (loc && rec?.blob === ch.blob && rec.sha256 === loc.sha256) files.push({ path: ch.path, blob: ch.blob, ...datesOf(loc) });
    }
    if (!files.length) return;
    try {
      await this.t.fillDates(files);
    } catch (e) {
      this.log(`the server didn't take the file dates: ${message(e)}`);
    }
  }

  /** Brings one file to what the server has. False if that has to wait. */
  private async applyRemote(st: SyncState, scan: Scan, path: string, want: RemoteFile, report: SyncReport): Promise<boolean> {
    if (this.untouchable.has(path)) return false;
    const rec = st.files[path];
    const loc = scan.get(path);
    if (want.blob === null) {
      // Never synced here: keep it (a local new file gets pushed), unless it
      // is what is left of a download, which is yet to be completed.
      if (!rec) return !st.writing?.[path];
      if (loc) {
        if (loc.sha256 !== rec.sha256) return false; // edited here: the edit goes out in the push
        if (!(await this.unchangedSinceScan(path, scan))) return false;
        this.goOn();
        this.opts.onLocalWrite?.(this.disk(path));
        await this.fs.remove(this.disk(path));
        scan.delete(path);
        report.removed.push(path);
      }
      delete st.files[path];
      return true;
    }
    if (loc ? loc.sha256 !== rec?.sha256 : rec) {
      // Edited, deleted or never synced here. If it happens to be what the
      // server has, fine. Otherwise the push sorts it out, and this waits
      // for the outcome (or for the user to undo the edit).
      if (loc && (await this.isRemote(path, loc, want))) {
        st.files[path] = record(want.blob, loc.sha256, loc);
        return true;
      }
      return loc !== undefined && (await this.repairTorn(st, scan, path, want, loc));
    }
    const invalid = invalidPath(path);
    if (invalid) {
      addProblem(report, path, invalid);
      return false;
    }
    const inTheWay = loc ? null : await this.fs.stat(this.disk(path));
    if (inTheWay) {
      const twin = [...scan.keys()].find((p) => p !== path && fold(p) === fold(path));
      // (A file that is new here is about to be pushed; the server then makes
      // the two one.)
      if (twin && st.files[twin]) addProblem(report, path, `this device can't tell it apart from ${twin}; rename one of them`);
      // (A file made since the scan is just new, and seen by the next one.)
      if (!twin && inTheWay.mtime < Date.now() - 60_000) addProblem(report, path, IN_THE_WAY);
      return false;
    }
    if (!(await this.write(st, scan, path, want, await this.download(path, want)))) {
      // An edit made meanwhile just waits, but something that was no file in
      // the scan (an empty folder with this name) would stay in the way.
      if (!loc && !(await this.fs.stat(this.disk(path)))) addProblem(report, path, IN_THE_WAY);
      return false;
    }
    report.downloaded.push(path);
    return true;
  }

  /** Crosses off changes that were applied just before we were killed. Has
   *  to happen before newer changes replace what `todo` says. */
  private async adoptFinished(st: SyncState, scan: Scan) {
    for (const [path, want] of Object.entries(st.todo)) {
      const rec = st.files[path];
      const loc = scan.get(path);
      if (this.untouchable.has(path)) continue;
      if (want.blob === null) {
        if (loc) continue;
        delete st.files[path];
      } else {
        if (!loc || loc.sha256 === rec?.sha256 || !(await this.isRemote(path, loc, want))) continue;
        st.files[path] = record(want.blob, loc.sha256, loc);
      }
      delete st.todo[path];
    }
  }

  /** Whether the local file is exactly what the server has. */
  private async isRemote(path: string, loc: Local, want: RemoteFile): Promise<boolean> {
    if (want.lfs) return loc.sha256 === want.lfs.oid;
    if (want.size !== undefined && want.size !== loc.size) return false;
    try {
      const data = await this.fs.read(this.disk(path));
      return (await sha256Hex(data)) === loc.sha256 && (await gitBlobSha1(data)) === want.blob;
    } catch {
      return false; // changed or gone meanwhile; the next sync looks again
    }
  }

  /**
   * Files are written in pieces (of 512 KB on a Mac), so being killed can
   * leave only the first part of one. That is no edit; without this the note
   * would be cut short everywhere.
   */
  private async repairTorn(st: SyncState, scan: Scan, path: string, want: RemoteFile, loc: Local): Promise<boolean> {
    if (!want.size || loc.size >= want.size) return false;
    try {
      const data = await this.download(path, want);
      if ((await sha256Hex(data.slice(0, loc.size))) !== loc.sha256) return false;
      return await this.write(st, scan, path, want, data);
    } catch (e) {
      if (isGone(e)) return false; // nothing to complete it with
      this.leaveAlone(scan, path); // it may be torn; it isn't sent until that is known
      throw e;
    }
  }

  /**
   * Finishes writes that failed or were cut off, with the version they were
   * of: the server may have another one by now, and what is here would look
   * like an edit that removed the rest. Once whole, the file is as if the
   * write had worked, and syncing goes on from there.
   */
  private async settleTorn(st: SyncState, scan: Scan, report: SyncReport) {
    for (const [path, want] of Object.entries(st.writing ?? {})) {
      if (this.untouchable.has(path)) continue;
      const done = () => delete st.writing?.[path];
      const loc = scan.get(path);
      if (!loc && !st.files[path] && (await this.fs.stat(this.disk(path)))) continue; // not listed yet
      if (!loc || loc.sha256 === st.files[path]?.sha256 || loc.size >= want.size) {
        done();
        continue;
      }
      try {
        const data = await this.download(path, want);
        if ((await sha256Hex(data.slice(0, loc.size))) !== loc.sha256) {
          done(); // edited here
          continue;
        }
        if (!(await this.write(st, scan, path, want, data))) this.leaveAlone(scan, path);
        // Starting over, nothing here may count as older than the server's.
        else if (want.alone) delete st.files[path];
      } catch (e) {
        if (stopsSync(e)) throw e;
        if (isGone(e)) {
          done(); // the server doesn't have that version any more
          continue;
        }
        this.leaveAlone(scan, path);
        addProblem(report, path, `it was only partly written, and can't be completed (${message(e)})`);
      }
    }
  }

  private leaveAlone(scan: Scan, path: string) {
    scan.delete(path);
    this.untouchable.add(path);
  }

  private async download(path: string, want: RemoteFile): Promise<ArrayBuffer> {
    const blob = want.blob as string;
    const data = want.lfs ? await this.t.downloadLfs(want.lfs.oid, want.lfs.size) : await this.t.downloadBlob(blob, want.size);
    const ok = want.lfs ? (await sha256Hex(data)) === want.lfs.oid : (await gitBlobSha1(data)) === blob;
    if (!ok) throw new Error("the download is damaged; nothing was written");
    return data;
  }

  /** Writes a downloaded file. False if the local file isn't what the scan
   *  saw any more. */
  private async write(st: SyncState, scan: Scan, path: string, want: RemoteFile, data: ArrayBuffer): Promise<boolean> {
    const loc = scan.get(path);
    const disk = this.disk(path);
    let expect: ArrayBuffer | null | "unchecked" = null;
    if (loc && loc.size >= BIG) {
      if (!(await this.unchangedSinceScan(path, scan))) return false;
      expect = "unchecked";
    } else if (loc) {
      if (!(await this.fs.stat(disk))) return false;
      expect = await this.fs.read(disk);
      if ((await sha256Hex(expect)) !== loc.sha256) return false;
    }
    const writing = (st.writing ??= {});
    writing[path] = { ...want, size: data.byteLength };
    if (loc && data.byteLength > PIECE) {
      // In case we are killed. (For smaller files, and new ones, it is only
      // saved if writing fails: doing it for each would take too long.)
      await this.store.save(st);
      if (expect === "unchecked" && !(await this.unchangedSinceScan(path, scan))) {
        delete writing[path];
        return false;
      }
    }
    this.goOn();
    this.opts.onLocalWrite?.(disk);
    let stat: FileStat | null;
    try {
      stat = await this.fs.write(disk, data, expect, { mtime: want.mtime, ctime: want.ctime });
    } catch (e) {
      // If nothing was written, the file is still whole.
      const whole = loc?.sha256 === st.files[path]?.sha256;
      if (whole && (await this.unchangedSinceScan(path, scan).catch(() => false))) delete writing[path];
      else await this.store.save(st).catch(() => {});
      throw e;
    }
    delete writing[path];
    if (!stat) return false;
    const sha256 = await sha256Hex(data);
    // The stat may already be that of a save by the user right after our
    // write. Not trusting it makes the next scan look at the content.
    const trust = data.byteLength >= BIG && stat.size === data.byteLength;
    const old = st.files[path];
    st.files[path] = { blob: want.blob as string, sha256, size: stat.size, mtime: stat.mtime, ...(trust ? {} : { check: true }) };
    if (old && loc && !want.lfs) {
      // (Of several downloads in a row, the editor may have missed them all.)
      const again = old.prevAt !== undefined && Math.abs(Date.now() - old.prevAt) < EDITOR_SETTLES_MS;
      st.files[path].prev = [...(again ? (old.prev ?? []) : []), old.blob].slice(-MAX_PREV);
      st.files[path].prevAt = Date.now();
    }
    scan.set(path, { size: stat.size, mtime: stat.mtime, ctime: stat.ctime, sha256 });
    this.hashCache.delete(path);
    this.gone.delete(path);
    return true;
  }

  /** True if the file is exactly as the scan saw it (or still absent). */
  private async unchangedSinceScan(path: string, scan: Scan): Promise<boolean> {
    const now = await this.fs.stat(this.disk(path));
    const then = scan.get(path);
    if (!now && !then) return true;
    if (!now || !then || now.size !== then.size) return false;
    // Touched but maybe not changed: only the content counts.
    if (now.mtime === then.mtime && now.size >= BIG) return true;
    return (await sha256Hex(await this.fs.read(this.disk(path)))) === then.sha256;
  }

  // ---- pushing --------------------------------------------------------------

  private async localChanges(st: SyncState, scan: Scan, report: SyncReport): Promise<PushChange[]> {
    const untracked = new Set([...scan.keys()].filter((p) => !st.files[p]));
    const missing = new Set(
      Object.keys(st.files).filter((p) => !scan.has(p) && !this.opts.isIgnored(p) && !this.untouchable.has(p)),
    );
    const deletes: PushChange[] = [];
    const changes: PushChange[] = [];

    const rename = (from: string, to: string) => {
      const loc = scan.get(to) as Local;
      changes.push({ op: "rename", from, path: to, base: st.files[from].blob, prev: st.files[from].prev, sha256: loc.sha256, size: loc.size, ...datesOf(loc) });
      missing.delete(from);
      untracked.delete(to);
    };
    // Renames the app told us about (content may also have changed)...
    for (const r of st.renames) {
      if (missing.has(r.from) && untracked.has(r.to)) rename(r.from, r.to);
    }
    // ...files of a folder whose name only changed case...
    const byFold = new Map([...untracked].map((p) => [fold(p), p]));
    for (const from of [...missing]) {
      const to = byFold.get(fold(from));
      if (to && untracked.has(to)) rename(from, to);
    }
    // ...and moves we can see by identical content (folder renames, the
    // settings folder, or changes made while Obsidian was closed).
    const byHash = new Map<string, string[]>();
    for (const p of untracked) {
      const sha = (scan.get(p) as Local).sha256;
      byHash.set(sha, [...(byHash.get(sha) ?? []), p]);
    }
    for (const from of [...missing]) {
      const candidates = (byHash.get(st.files[from].sha256) ?? []).filter((p) => untracked.has(p));
      if (candidates.length === 1) rename(from, candidates[0]);
    }

    for (const [path, loc] of scan) {
      const rec = st.files[path];
      if (rec && rec.sha256 !== loc.sha256) {
        changes.push({ op: "upsert", path, base: rec.blob, prev: rec.prev, sha256: loc.sha256, size: loc.size, ...datesOf(loc) });
      }
    }
    for (const path of untracked) {
      const loc = scan.get(path) as Local;
      changes.push({ op: "upsert", path, base: null, sha256: loc.sha256, size: loc.size, ...datesOf(loc) });
    }
    const twins = new Set([...scan.keys()].map(fold));
    for (const path of missing) {
      // Not in the listing but still on disk (not indexed yet, no permission
      // to read it): not deleted.
      if (!twins.has(fold(path)) && (await this.fs.stat(this.disk(path)))) {
        addProblem(report, path, "it is on this device, but Obsidian doesn't list it (check its permissions)");
        continue;
      }
      deletes.push({ op: "delete", path, base: st.files[path].blob });
    }

    // Leave out what the server won't take; it must not hold up the rest.
    const refused = this.refused;
    this.refused = new Map();
    const send = changes.filter((c) => {
      if (c.op === "delete") return true;
      const key = refusalKey(st, c);
      let why = refused.get(c.path)?.key === key ? refused.get(c.path)?.why : undefined;
      if (c.size > this.maxUpload) why = `it is larger than the server's limit of ${Math.floor(this.maxUpload / 1048576)} MB`;
      if (!why) return true;
      this.refused.set(c.path, { key, why });
      addProblem(report, c.path, why);
      return false;
    });
    return [...deletes, ...send];
  }

  /** Uploads and pushes. Null if there was nothing left to push. */
  private async pushChanges(
    st: SyncState,
    all: PushChange[],
    report: SyncReport,
  ): Promise<{ changes: PushChange[]; resp: PushResponse } | null> {
    const bodies = new Map<string, string>(); // sha256 -> a path holding it
    for (const c of all) if (c.op !== "delete") bodies.set(c.sha256, c.path);
    const failed = new Set<string>();
    const upload = async (shas: string[]) => {
      for (const sha of shas) {
        const path = bodies.get(sha);
        if (!path) continue;
        try {
          const data = await this.fs.read(this.disk(path));
          // Edited since the scan: it goes out with the next sync.
          if ((await sha256Hex(data)) !== sha) {
            failed.add(sha);
            this.hashCache.delete(path);
          } else await this.t.upload(sha, data);
        } catch (e) {
          if (stopsSync(e)) throw e;
          failed.add(sha);
          if (!(await this.fs.stat(this.disk(path)))) continue; // deleted meanwhile
          addProblem(report, path, `can't be uploaded (${message(e)})`);
        }
      }
    };
    await upload(await this.t.missing([...bodies.keys()]));
    const ready = () => all.filter((c) => c.op === "delete" || !failed.has(c.sha256));
    let changes = ready();
    if (!changes.length) return null;

    const send = async (): Promise<PushResponse> => {
      // Remember what is being sent, in case the response gets lost.
      const id = randomId();
      const sending = new Set(changes.map((c) => c.path));
      const renames = [...(st.inflight?.renames ?? []), ...st.renames];
      st.inflight = { id, changes, renames: renames.filter((r) => sending.has(r.to)) };
      st.renames = renames.filter((r) => !sending.has(r.to));
      await this.store.save(st);
      this.goOn();
      return this.t.push({ protocol: PROTOCOL_VERSION, id, changes });
    };
    try {
      try {
        return { resp: await send(), changes };
      } catch (e) {
        if (!(e instanceof ServerError && e.code === "missing_upload")) throw e;
        await upload([...bodies.keys()]);
        changes = ready();
        return changes.length ? { resp: await send(), changes } : null;
      }
    } catch (e) {
      if (e instanceof ServerError && (e.code === "quarantined" || e.code === "stopped")) throw new StoppedError(e.message);
      throw e;
    }
  }

  /**
   * Records what a push did. Touches no files, so it can't be interrupted
   * halfway: where the server ended up with something else (merged, kept,
   * conflict), what we sent becomes the common base, and the pull that
   * follows brings the server's version like any other remote change.
   */
  private applyResults(st: SyncState, scan: Scan, changes: PushChange[], resp: PushResponse, report: SyncReport) {
    const sent = new Map<string, string | null>(); // path -> sha256; null: deleted
    const blocked = new Set<string>();
    for (const r of resp.results) if (r.status === "blocked") blocked.add(r.path);
    for (const c of changes) {
      if (blocked.has(c.path)) {
        // Nothing changed on the server, also not at a rename's old path.
        const why = resp.results.find((r) => r.path === c.path)?.reason ?? "the server refused it";
        addProblem(report, c.path, why);
        this.refused.set(c.path, { key: refusalKey(st, c), why });
        const r = st.inflight?.renames.find((x) => x.to === c.path);
        if (r) st.renames.push(r);
        continue;
      }
      if (c.op === "rename") sent.set(c.from, null);
      sent.set(c.path, c.op === "delete" ? null : c.sha256);
      report.pushed.push(c.path);
    }
    for (const r of resp.results) {
      if (r.status === "conflict_copy") report.conflicts.push(r.path);
      if (r.status === "marked") report.marked.push(r.path);
      const mine = sent.get(r.path);
      if (mine === undefined) continue; // new to us; the pull brings it
      const ahead = (st.ahead ??= {});
      if (!(r.path in ahead)) ahead[r.path] = known(st, r.path);
      const blob = r.accepted ? r.blob : r.sent;
      // Stored under another name: here it goes, and that one comes.
      if (r.status === "moved") st.todo[r.path] = { blob: null };
      // The server's version is to come. Not left to the pull: it only lists
      // what changed since `head`, and this may be what was there already.
      else if (!r.accepted) st.todo[r.path] = r.blob ? { blob: r.blob, lfs: r.lfs ?? undefined } : { blob: null };
      if (mine === null || !blob) delete st.files[r.path];
      else st.files[r.path] = record(blob, mine, scan.get(r.path));
    }
    // `inflight` stays until the pull has saved this together with `head`.
  }
}

const IN_THE_WAY = "something else with this name is on this device, maybe an empty folder; rename or remove it";

/** The server's version of a file, as far as is known here. */
const known = (st: SyncState, path: string) => (st.todo[path] ?? st.files[path])?.blob ?? null;

/** The server doesn't have (any more) what was asked for. */
const isGone = (e: unknown) => e instanceof ServerError && e.status === 404;

const alone = (writing: SyncState["writing"]) =>
  writing && Object.fromEntries(Object.entries(writing).map(([p, w]) => [p, { ...w, alone: true }]));

/** Errors that end the sync, as opposed to a problem with one file. */
function stopsSync(e: unknown): boolean {
  return e instanceof OfflineError || e instanceof StoppedError || (e instanceof ServerError && [401, 403, 423].includes(e.status));
}

/** In whole milliseconds, which is all the protocol takes. */
const datesOf = (loc: Local): FileDates => ({
  mtime: loc.mtime > 0 ? Math.round(loc.mtime) : undefined,
  ctime: loc.ctime && loc.ctime > 0 ? Math.round(loc.ctime) : undefined,
});

const message = (e: unknown) => (e as Error)?.message ?? String(e);

/** What was refused, and in which state of the server. */
const refusalKey = (st: SyncState, c: PushChange) => `${c.op === "delete" ? "" : c.sha256} ${st.head}`;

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

const stamp = (f: { size: number; mtime: number }) => `${f.size} ${f.mtime}`;
