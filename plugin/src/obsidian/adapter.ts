// VaultFs, StateStore and HttpClient on top of Obsidian's APIs.

import { requestUrl, TFile, TFolder, type App, type DataWriteOptions } from "obsidian";
import type { HttpClient } from "../core/http";
import { PLUGIN_ID } from "../core/ignore";
import type { FileDates } from "../core/protocol";
import { emptyState, type FileStat, type StateStore, type SyncState, type VaultFs } from "../core/types";

/**
 * Notes and attachments go through the Vault API, so open editors, links
 * and the file explorer update right away on desktop and mobile. Files in
 * the settings folder (which the Vault API doesn't index) go through the
 * adapter.
 */
export class ObsidianFs implements VaultFs {
  constructor(
    private app: App,
    private syncConfigDir: boolean,
  ) {}

  private get cfg(): string {
    return this.app.vault.configDir;
  }

  private inConfig(path: string): boolean {
    return path === this.cfg || path.startsWith(this.cfg + "/");
  }

  async list(): Promise<FileStat[]> {
    const out: FileStat[] = this.app.vault
      .getFiles()
      .map((f) => ({ path: f.path, size: f.stat.size, mtime: f.stat.mtime, ctime: f.stat.ctime }));
    if (this.syncConfigDir) await this.walk(this.cfg, out);
    return out;
  }

  private async walk(dir: string, out: FileStat[]) {
    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(dir))) return;
    const listing = await adapter.list(dir);
    for (const f of listing.files) {
      // Skip our own folder early; it holds the token and state.
      if (f.startsWith(`${this.cfg}/plugins/${PLUGIN_ID}/`)) continue;
      const st = await adapter.stat(f);
      if (st?.type === "file") out.push({ path: f, size: st.size, mtime: st.mtime, ctime: st.ctime });
    }
    for (const d of listing.folders) {
      if (d === `${this.cfg}/plugins/${PLUGIN_ID}`) continue;
      await this.walk(d, out);
    }
  }

  async read(path: string): Promise<ArrayBuffer> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) return this.app.vault.readBinary(f);
    return this.app.vault.adapter.readBinary(path);
  }

  private async ensureParent(path: string) {
    const parent = path.split("/").slice(0, -1).join("/");
    if (!parent) return;
    if (this.inConfig(path)) {
      if (!(await this.app.vault.adapter.exists(parent))) await this.app.vault.adapter.mkdir(parent);
      return;
    }
    const existing = this.app.vault.getAbstractFileByPath(parent);
    if (existing instanceof TFolder) return;
    try {
      await this.app.vault.createFolder(parent);
    } catch {
      // Created meanwhile, or exists on disk but not yet indexed.
    }
  }

  async write(
    path: string,
    data: ArrayBuffer,
    expect: ArrayBuffer | null | "unchecked",
    dates: FileDates = {},
  ): Promise<FileStat | null> {
    await this.ensureParent(path);
    const adapter = this.app.vault.adapter;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (expect === null) {
      if (await adapter.exists(path)) return null;
      const opts = options(dates);
      await this.dated(path, null, data, dates, async () => {
        if (this.inConfig(path)) await adapter.writeBinary(path, data, opts);
        else await this.app.vault.createBinary(path, data, opts); // (throws if it exists)
      });
    } else if (!(await this.replace(path, file instanceof TFile ? file : null, data, expect, dates))) {
      return null;
    }
    const st = await adapter.stat(path);
    if (!st) throw new Error("it was written but can't be found");
    return { path, size: st.size, mtime: st.mtime, ctime: st.ctime };
  }

  /** Obsidian sets the dates after writing. If only that fails, the file is
   *  there all the same. But then Obsidian still has the old text in memory,
   *  and an open editor was given that; it would later save it over the new. */
  private async dated(path: string, file: TFile | null, data: ArrayBuffer, dates: FileDates, write: () => Promise<void>) {
    try {
      await write();
    } catch (e) {
      if (!dates.mtime && !dates.ctime) throw e;
      // (If the write itself failed, the editor must not see what is left of
      // the file: it still has the whole old text.)
      const now = await this.app.vault.adapter.readBinary(path).catch(() => null);
      if (!now || !equal(now, data)) throw e;
      if (file) {
        const { vault } = this.app;
        // Changes nothing, but makes Obsidian remember what is on disk.
        if (asText(data) !== null) await vault.process(file, (now) => now);
        vault.trigger("modify", file); // the editor reads it again
      }
    }
  }

  /** Overwrites a file if it still holds `expect`. */
  private async replace(
    path: string,
    file: TFile | null,
    data: ArrayBuffer,
    expect: ArrayBuffer | "unchecked",
    dates: FileDates,
  ): Promise<boolean> {
    const { vault } = this.app;
    // Obsidian only sees that a file changed if its size or time did. With
    // the time it had before, an open editor would go on showing the old
    // text, and later save it.
    const had = [file?.stat.mtime, (await vault.adapter.stat(path))?.mtime];
    let mtime = dates.mtime;
    while (mtime && had.some((t) => t !== undefined && Math.abs(t - (mtime as number)) < 1000)) mtime += 1000;
    const opts = options({ ...dates, mtime });
    const before = expect === "unchecked" ? null : asText(expect);
    const after = asText(data);
    if (before !== null && after !== null) {
      // process() reads, compares and writes as one step in Obsidian's file
      // queue, so a save by an open editor can't get in between.
      let same = false;
      const swap = (now: string) => {
        same = noBom(now) === noBom(before);
        return same ? after : now;
      };
      await this.dated(path, file, data, dates, async () => {
        if (file) await vault.process(file, swap, opts);
        else await vault.adapter.process(path, swap, opts);
      });
      return same;
    }
    if (expect !== "unchecked") {
      if (!equal(await this.read(path), expect)) return false;
    }
    await this.dated(path, file, data, dates, async () => {
      if (file) await vault.modifyBinary(file, data, opts);
      else await vault.adapter.writeBinary(path, data, opts);
    });
    return true;
  }

  async remove(path: string): Promise<void> {
    // Into the vault's .trash folder (not synced), as a second safety net
    // on top of git history.
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) await this.app.vault.trash(f, false);
    else if (await this.app.vault.adapter.exists(path)) await this.app.vault.adapter.trashLocal(path);
    await this.removeEmptyParents(path);
  }

  private async removeEmptyParents(path: string) {
    const adapter = this.app.vault.adapter;
    let dir = path.split("/").slice(0, -1).join("/");
    while (dir && dir !== this.cfg && dir !== `${this.cfg}/plugins`) {
      if (!(await adapter.exists(dir))) break;
      const l = await adapter.list(dir);
      if (l.files.length || l.folders.length) break;
      await adapter.rmdir(dir, false);
      dir = dir.split("/").slice(0, -1).join("/");
    }
  }

  async stat(path: string): Promise<FileStat | null> {
    const st = await this.app.vault.adapter.stat(path).catch((e: { code?: string }) => {
      if (e?.code === "ENOTDIR") return null; // a file is where its folder was
      throw e;
    });
    if (!st || st.type !== "file") return null;
    return { path, size: st.size, mtime: st.mtime, ctime: st.ctime };
  }
}

/** (A new object each time: Obsidian adds to it.) */
const options = (d: FileDates): DataWriteOptions => ({ ...(d.mtime ? { mtime: d.mtime } : {}), ...(d.ctime ? { ctime: d.ctime } : {}) });

function equal(a: ArrayBuffer, b: ArrayBuffer): boolean {
  const [x, y] = [new Uint8Array(a), new Uint8Array(b)];
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** The text in `data`, or null if it isn't text that survives being read and
 *  written as such. */
function asText(data: ArrayBuffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return null;
  }
}

const noBom = (s: string) => s.replace(/^\uFEFF/, "");

/** Sync state lives beside the plugin, outside what gets synced. */
export class PluginStateStore implements StateStore {
  constructor(
    private app: App,
    private dir: string,
  ) {}

  private get path() {
    return `${this.dir}/state.json`;
  }

  async load(): Promise<SyncState | null> {
    const a = this.app.vault.adapter;
    // save() can be cut off between its remove and rename; then the complete
    // new state is still in the temporary file.
    for (const path of [this.path, this.path + ".tmp"]) {
      try {
        if (!(await a.exists(path))) continue;
        const s = JSON.parse(await a.read(path)) as SyncState;
        if (s.version === 1) return { ...emptyState(), ...s };
      } catch (e) {
        console.warn(`[vaultsync] can't read ${path}`, e);
      }
    }
    return null;
  }

  async save(state: SyncState): Promise<void> {
    const a = this.app.vault.adapter;
    const tmp = this.path + ".tmp";
    await a.write(tmp, JSON.stringify(state));
    if (await a.exists(this.path)) await a.remove(this.path);
    await a.rename(tmp, this.path);
  }
}

/** JSON calls through requestUrl: no CORS needed, works over plain HTTP. */
export const requestUrlClient: HttpClient = {
  async request(req) {
    const r = await requestUrl({
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: req.body,
      throw: false,
    });
    return { status: r.status, text: async () => r.text, arrayBuffer: async () => r.arrayBuffer };
  },
};

/**
 * File bodies through fetch over HTTPS: requestUrl passes bodies as base64
 * on mobile and fails on large files. Over plain HTTP (where fetch is
 * blocked as mixed content) fall back to requestUrl.
 */
export function binaryClient(serverUrl: string): HttpClient {
  if (!serverUrl.startsWith("https://")) return requestUrlClient;
  return {
    async request(req) {
      const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: req.signal });
      return { status: r.status, text: () => r.text(), arrayBuffer: () => r.arrayBuffer() };
    },
  };
}
