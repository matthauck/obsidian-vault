// Fake `obsidian` module + App over a REAL folder on disk (APFS: case- and
// normalization-insensitive), with semantics read from Obsidian 1.16.2's app.js:
//  normalizePath = trim slashes, NBSP/U+202F -> space, NFC
//  adapter paths are resolved through an index normalized->real name
//  createBinary/createFolder throw if the path exists; trash -> .trash flat
import * as fs from "node:fs";
import * as P from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

export class TAbstractFile { path = ""; }
export class TFile extends TAbstractFile { stat = { size: 0, mtime: 0, ctime: 0 }; }
export class TFolder extends TAbstractFile {}
export const normalizePath = (o: string) => {
  o = o.replace(/([\\/])+/g, "/").replace(/(^\/+|\/+$)/g, "") || "/";
  return o.replace(/\u00A0|\u202F/g, " ").normalize("NFC");
};
export const requestUrl = async () => { throw new Error("n/a"); };

// On a Mac, setting an earlier modification date takes the creation date along.
// Linux, where these tests run too, leaves it.
const created = (s: fs.Stats) => Math.round(Math.min(s.birthtimeMs, s.mtimeMs));

export function makeApp(root = mkdtempSync(P.join(tmpdir(), "obsvault-"))) {
  type E = { type: "file" | "folder"; real: string; size: number; mtime: number; ctime: number };
  const hidden = (p: string) => p.split("/").some((x) => x.startsWith("."));
  const index = () => {
    const m = new Map<string, E>();
    const walk = (d: string) => {
      for (const n of fs.readdirSync(P.join(root, d))) {
        const real = d ? d + "/" + n : n;
        const st = fs.statSync(P.join(root, real));
        m.set(normalizePath(real), { type: st.isDirectory() ? "folder" : "file", real, size: st.size, mtime: Math.round(st.mtimeMs), ctime: created(st) });
        if (st.isDirectory()) walk(real);
      }
    };
    walk("");
    return m;
  };
  const full = (p: string) => {
    const m = index();
    for (let e = p; e; e = e.includes("/") ? e.slice(0, e.lastIndexOf("/")) : "") {
      const f = m.get(e);
      if (f) return P.join(root, f.real + p.slice(e.length));
    }
    return P.join(root, p);
  };
  const ab = (d: Buffer) => d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer;
  const hooks: { afterWrite?: (p: string) => void; beforeProcess?: (p: string) => void; datesFail?: boolean } = {};
  const trash = (p: string) => { fs.mkdirSync(P.join(root, ".trash"), { recursive: true }); let n = 0, t; do { t = P.join(root, ".trash", (n++ ? n + " " : "") + P.basename(p)); } while (fs.existsSync(t)); fs.renameSync(full(p), t); };
  // Obsidian's applyWriteOptions. (It sets the creation date with a native
  // module; here an earlier modification date takes it along, as on a Mac.)
  type Opts = { mtime?: number; ctime?: number };
  const times = (p: string, o?: Opts) => {
    if (hooks.datesFail && (o?.mtime || o?.ctime)) throw new Error("can't set the dates");
    for (const t of [o?.ctime, o?.mtime]) if (t) fs.utimesSync(full(p), t / 1000, t / 1000);
  };
  const adapter = {
    exists: async (p: string) => fs.existsSync(full(p)),
    stat: async (p: string) => {
      try { const s = fs.statSync(full(p)); return { type: s.isDirectory() ? "folder" : "file", size: s.size, mtime: Math.round(s.mtimeMs), ctime: created(s) }; }
      catch (e: any) { if (e.code === "ENOENT") return null; throw e; }
    },
    list: async (p: string) => {
      const r = { files: [] as string[], folders: [] as string[] };
      for (const n of fs.readdirSync(full(p))) (fs.statSync(P.join(full(p), n)).isDirectory() ? r.folders : r.files).push(normalizePath(p + "/" + n));
      return r;
    },
    readBinary: async (p: string) => ab(fs.readFileSync(full(p))),
    writeBinary: async (p: string, d: ArrayBuffer, o?: Opts) => { fs.writeFileSync(full(p), Buffer.from(d)); times(p, o); hooks.afterWrite?.(p); },
    mkdir: async (p: string) => { fs.mkdirSync(full(p), { recursive: true }); },
    // One step in Obsidian's file queue: no other write can get in between.
    process: async (p: string, fn: (s: string) => string, o?: Opts) => {
      hooks.beforeProcess?.(p);
      const now = fs.readFileSync(full(p), "utf8"), next = fn(now);
      if (next !== now) { fs.writeFileSync(full(p), next); times(p, o); hooks.afterWrite?.(p); }
      return next;
    },
    trashLocal: async (p: string) => { trash(p); },
    remove: async (p: string) => { fs.unlinkSync(full(p)); },
    rmdir: async (p: string) => { fs.rmdirSync(full(p)); },
  };
  // The text Obsidian keeps in memory, which editors are given. A write drops
  // or replaces it only after the dates were set.
  const memory = new Map<string, string>();
  const listeners: ((f: TFile) => void)[] = [];
  const vault = {
    cachedRead: async (f: TFile) => {
      if (!memory.has(f.path)) memory.set(f.path, fs.readFileSync(full(f.path), "utf8"));
      return memory.get(f.path) as string;
    },
    trigger: (_: string, f: TFile) => listeners.forEach((l) => l(f)),
    configDir: ".obsidian", adapter,
    getFiles: () => [...index()].filter(([p, e]) => e.type === "file" && !hidden(p)).map(([p, e]) => Object.assign(new TFile(), { path: p, stat: { size: e.size, mtime: e.mtime, ctime: e.ctime } })),
    getAbstractFileByPath: (p: string) => { const e = index().get(p); return e && !hidden(p) ? Object.assign(e.type === "file" ? new TFile() : new TFolder(), { path: p, stat: { size: e.size, mtime: e.mtime, ctime: e.ctime } }) : null; },
    readBinary: (f: TFile) => adapter.readBinary(f.path),
    modifyBinary: (f: TFile, d: ArrayBuffer, o?: Opts) => adapter.writeBinary(f.path, d, o).then(() => { memory.delete(f.path); }),
    createBinary: async (p: string, d: ArrayBuffer, o?: Opts) => { p = normalizePath(p); if (await adapter.exists(p)) throw new Error("File already exists."); await adapter.writeBinary(p, d, o); },
    createFolder: async (p: string) => { if (await adapter.exists(p)) throw new Error("Folder already exists."); await adapter.mkdir(p); },
    process: (f: TFile, fn: (s: string) => string, o?: Opts) => adapter.process(f.path, fn, o).then((s) => { memory.set(f.path, s); return s; }),
    trash: async (f: TFile) => trash(f.path),
  };
  // What a user does, by raw path:
  const user = {
    set: (p: string, s: string) => { fs.mkdirSync(P.dirname(P.join(root, p)), { recursive: true }); fs.writeFileSync(P.join(root, p), s); },
    get: (p: string) => { try { return fs.readFileSync(full(p), "utf8"); } catch { return undefined; } },
    mv: (a: string, b: string) => { fs.mkdirSync(P.dirname(P.join(root, b)), { recursive: true }); fs.renameSync(P.join(root, a), P.join(root, b)); },
    rm: (p: string) => fs.unlinkSync(P.join(root, p)),
    ls: () => [...index()].filter(([p, e]) => e.type === "file" && !p.startsWith(".trash")).map(([, e]) => e.real).sort(),
    rmdirIfEmpty: (p: string) => { try { fs.rmdirSync(P.join(root, p)); } catch {} },
  };
  return { app: { vault }, root, user, hooks, listeners };
}
