// VaultFs, StateStore and HttpClient on top of Obsidian's APIs.

import { normalizePath, requestUrl, TFile, TFolder, type App } from "obsidian";
import type { HttpClient } from "../core/http";
import { PLUGIN_ID } from "../core/ignore";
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
      .map((f) => ({ path: f.path, size: f.stat.size, mtime: f.stat.mtime }));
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
      if (st?.type === "file") out.push({ path: f, size: st.size, mtime: st.mtime });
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

  async write(path: string, data: ArrayBuffer): Promise<FileStat> {
    path = normalizePath(path);
    await this.ensureParent(path);
    if (this.inConfig(path)) {
      await this.app.vault.adapter.writeBinary(path, data);
    } else {
      const f = this.app.vault.getAbstractFileByPath(path);
      if (f instanceof TFile) await this.app.vault.modifyBinary(f, data);
      else await this.app.vault.createBinary(path, data);
    }
    const st = await this.app.vault.adapter.stat(path);
    if (!st) throw new Error(`wrote ${path} but can't stat it`);
    return { path, size: st.size, mtime: st.mtime };
  }

  async remove(path: string): Promise<void> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) {
      // Into the vault's .trash folder (not synced), as a second safety net
      // on top of git history.
      await this.app.vault.trash(f, false);
    } else if (await this.app.vault.adapter.exists(path)) {
      await this.app.vault.adapter.remove(path);
    }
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
    const st = await this.app.vault.adapter.stat(path);
    if (!st || st.type !== "file") return null;
    return { path, size: st.size, mtime: st.mtime };
  }
}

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
