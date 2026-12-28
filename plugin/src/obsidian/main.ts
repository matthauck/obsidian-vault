import { Notice, Plugin, TAbstractFile } from "obsidian";
import { EDITOR_SETTLES_MS, OfflineError, ServerError, StoppedError, SyncEngine, type SyncReport } from "../core/engine";
import { HttpTransport } from "../core/http";
import { makeIgnore } from "../core/ignore";
import type { Hello } from "../core/protocol";
import { binaryClient, ObsidianFs, PluginStateStore, requestUrlClient } from "./adapter";
import { DEFAULT_SETTINGS, SettingsTab, type Settings } from "./settings";

type Status = "setup" | "idle" | "syncing" | "synced" | "offline" | "conflict" | "attention" | "stopped" | "error";

const LABEL: Record<Status, string> = {
  setup: "⚙ Sync not set up",
  idle: "○ Sync",
  syncing: "⟳ Syncing",
  synced: "✓ Synced",
  offline: "☁ Offline",
  conflict: "⚠ Conflict",
  attention: "⚠ Synced, see details",
  stopped: "⛔ Sync stopped",
  error: "⚠ Sync error",
};

/** Say so when nothing has synced for this long. */
const STALE_MS = 24 * 3600 * 1000;

export default class VaultSyncPlugin extends Plugin {
  settings: Settings = { ...DEFAULT_SETTINGS };
  private engine: SyncEngine | null = null;
  private statusEl!: HTMLElement;
  /** Phones have no status bar; this button is what they see. */
  private ribbonEl!: HTMLElement;
  /** The current state in words, for the button, the command and settings. */
  statusText = "";
  private running: Promise<void> | null = null;
  private again = false;
  private timer: number | null = null;
  private debounce: number | null = null;
  /** Paths the engine just wrote, so their vault events don't trigger a sync. */
  private ourWrites = new Map<string, number>();
  private stopped = false;
  private unloaded = false;
  /** Problems already shown, so each gets one notice, not one a minute. */
  private shown = new Set<string>();

  override async onload() {
    await this.loadSettings();
    this.addSettingTab(new SettingsTab(this.app, this));
    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("mod-clickable");
    this.statusEl.onClickEvent(() => this.syncNow());
    this.ribbonEl = this.addRibbonIcon("refresh-cw", "Vault Sync", () => {
      this.syncNow();
      void this.running?.then(() => new Notice(`Vault Sync: ${this.statusText}`));
    });
    this.setStatus(this.configured() ? "idle" : "setup");

    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => this.syncNow() });
    this.addCommand({
      id: "show-status",
      name: "Show sync status",
      callback: async () => new Notice(`Vault Sync: ${await this.describe()}`, 15000),
    });

    this.app.workspace.onLayoutReady(() => {
      const onChange = (f: TAbstractFile) => this.onLocalChange(f.path);
      this.registerEvent(this.app.vault.on("modify", onChange));
      this.registerEvent(this.app.vault.on("create", onChange));
      this.registerEvent(this.app.vault.on("delete", onChange));
      this.registerEvent(
        this.app.vault.on("rename", (f, oldPath) => {
          if (this.configured()) this.getEngine().noteRename(oldPath, f.path);
          this.onLocalChange(f.path);
        }),
      );
      this.registerDomEvent(document, "visibilitychange", () => {
        // When the app goes away, send an edit that was still waiting.
        if (document.visibilityState === "visible" || this.debounce !== null) this.syncNow();
      });
      this.registerDomEvent(window, "online", () => this.syncNow());
      this.restartTimer();
      this.syncNow();
    });
  }

  override onunload() {
    this.unloaded = true;
    this.engine?.stop();
    if (this.timer !== null) window.clearInterval(this.timer);
    if (this.debounce !== null) window.clearTimeout(this.debounce);
  }

  async loadSettings() {
    this.settings = { ...DEFAULT_SETTINGS, ...(await this.loadData()) };
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.engine?.stop();
    this.engine = null; // rebuilt with the new settings on the next sync
    this.stopped = false;
    this.restartTimer();
    this.setStatus(this.configured() ? "idle" : "setup");
  }

  private configured(): boolean {
    return !!this.settings.serverUrl && !!this.settings.token;
  }

  private transport() {
    const s = this.settings;
    return new HttpTransport(s.serverUrl, s.token, requestUrlClient, binaryClient(s.serverUrl));
  }

  async hello(): Promise<Hello> {
    if (!this.configured()) throw new Error("set the server URL and device token first");
    return this.transport().hello();
  }

  async resetSyncState() {
    while (this.running) await this.running; // it would save the old state over ours
    await this.getEngine().resetState();
  }

  private getEngine(): SyncEngine {
    if (!this.engine) {
      const s = this.settings;
      const dir = `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
      this.engine = new SyncEngine(new ObsidianFs(this.app, s.syncConfigDir), this.transport(), new PluginStateStore(this.app, dir), {
        isIgnored: makeIgnore(this.app.vault.configDir, s.extraIgnore.split("\n"), {
          configDir: s.syncConfigDir,
          pluginSettings: s.syncPluginSettings,
        }),
        scope: JSON.stringify([s.syncConfigDir, s.syncPluginSettings, s.extraIgnore]),
        log: (m) => console.log(`[vaultsync] ${m}`),
        onLocalWrite: (p) => this.ourWrites.set(p, Date.now()),
      });
    }
    return this.engine;
  }

  private restartTimer() {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = window.setInterval(() => this.syncNow(), Math.max(10, this.settings.intervalSec) * 1000);
    this.registerInterval(this.timer);
  }

  private onLocalChange(path: string) {
    const t = this.ourWrites.get(path);
    if (t !== undefined && Date.now() - t < 5000) return;
    if (this.debounce !== null) window.clearTimeout(this.debounce);
    this.syncIn(this.settings.debounceSec * 1000);
  }

  private syncIn(ms: number) {
    this.debounce = window.setTimeout(() => {
      this.debounce = null;
      this.syncNow();
    }, ms);
  }

  /** The state and the last finished sync, in words. */
  async describe(): Promise<string> {
    const last = this.configured() ? await this.getEngine().lastSync() : undefined;
    return `${this.statusText || "not run yet"}\nLast finished sync: ${last ? new Date(last).toLocaleString() : "never"}`;
  }

  /** A notice for something new; the same text isn't repeated every minute. */
  private tell(text: string, key = text) {
    if (this.shown.has(key)) return;
    this.shown.add(key);
    new Notice(`Vault Sync: ${text}`, 20000);
  }

  private setStatus(status: Status, detail?: string) {
    this.statusText = detail ?? LABEL[status];
    this.ribbonEl.setAttr("aria-label", `Vault Sync: ${this.statusText}`);
    this.statusEl.setText(LABEL[status]);
    this.statusEl.setAttr("aria-label", detail ?? LABEL[status]);
    this.statusEl.setAttr("data-tooltip-position", "top");
  }

  /** Runs a sync, or queues one more if a sync is already running. */
  syncNow() {
    if (this.unloaded) return;
    if (!this.configured()) return this.setStatus("setup");
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.runOnce().finally(() => {
      this.running = null;
      for (const [p, t] of this.ourWrites) if (Date.now() - t > 10000) this.ourWrites.delete(p);
      if (this.again) {
        this.again = false;
        this.syncNow();
      }
    });
  }

  private async runOnce() {
    this.setStatus("syncing");
    const engine = this.getEngine();
    try {
      const report = await engine.sync();
      this.stopped = false;
      // Look once more soon after a download: an open editor may have saved
      // over it without knowing (see FileRecord.prev).
      if (report.downloaded.length && this.debounce === null) this.syncIn(EDITOR_SETTLES_MS + 500);
      this.afterSync(report);
    } catch (e) {
      // Settings changed meanwhile: start again with the new ones.
      if (engine !== this.engine) this.again = true;
      else await this.onError(e);
    }
  }

  private afterSync(r: SyncReport) {
    const time = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const lines: string[] = [];
    if (r.marked.length) {
      lines.push(
        `Changed on two devices; both versions are inside the note between <<<<<<< and >>>>>>> lines:\n${r.marked.join("\n")}`,
      );
    }
    if (r.conflicts.length) {
      lines.push(`Changed on two devices; the other version was saved beside it:\n${r.conflicts.join("\n")}`);
    }
    const issues = [...r.problems.map((p) => `Not synced: ${p}`), ...(r.warning ? [r.warning] : [])];
    this.shown = new Set([...this.shown].filter((s) => issues.includes(s))); // solved ones may be told again
    const fresh = issues.filter((i) => !this.shown.has(i));
    // (One notice for many: a phone screen fits only so much.)
    if (fresh.length > 3) new Notice(`Vault Sync: ${fresh.slice(0, 3).join("\n\n")}\n\n...and ${fresh.length - 3} more`, 20000);
    else fresh.forEach((i) => new Notice(`Vault Sync: ${i}`, 20000));
    fresh.forEach((i) => this.shown.add(i));

    if (lines.length) {
      this.setStatus("conflict", `Synced ${time}. Conflicts: ${[...r.marked, ...r.conflicts].join(", ")}`);
      new Notice(`Vault Sync: ${lines.join("\n\n")}`, 20000);
    } else if (issues.length) {
      this.setStatus("attention", `Synced ${time}. ${issues.join(" ")}`);
    } else {
      this.setStatus("synced", `Synced ${time}`);
    }
  }

  private async onError(e: unknown) {
    if (this.unloaded) return;
    const msg = (e as Error)?.message ?? String(e);
    if (e instanceof OfflineError) {
      this.setStatus("offline", `Can't reach the server; edits wait here and sync later. (${msg})`);
      const last = await this.getEngine().lastSync();
      if (last === undefined) this.tell(`Can't reach the server, so nothing has synced yet. (${msg})`);
      else if (Date.now() - last > STALE_MS) {
        this.tell(`Nothing has synced since ${new Date(last).toLocaleString()}: the server can't be reached.`, `stale ${new Date().toDateString()}`);
      }
      return;
    }
    if (e instanceof StoppedError || (e instanceof ServerError && e.status === 423)) {
      this.setStatus("stopped", msg);
      if (!this.stopped) new Notice(`Vault Sync stopped: ${msg}`, 0);
      this.stopped = true;
      return;
    }
    if (e instanceof ServerError && e.status === 401) {
      this.setStatus("error", "The server doesn't know this device token.");
      this.tell("Not syncing: the server doesn't know this device token.");
      return;
    }
    console.error("[vaultsync]", e);
    this.setStatus("error", msg);
    this.tell(`Not syncing: ${msg}`);
  }
}
