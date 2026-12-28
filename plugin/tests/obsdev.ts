import { SyncEngine } from "../src/core/engine";
import { fetchClient, HttpTransport } from "../src/core/http";
import { makeIgnore } from "../src/core/ignore";
import { ObsidianFs } from "../src/obsidian/adapter";
import { die, FlakyTransport, MemStore, type Server } from "./helpers";
import { makeApp } from "./obsidian";
export class ObsDevice {
  a = makeApp(); u = this.a.user; store = new MemStore(); net!: FlakyTransport; engine!: SyncEngine; token: string; log: string[] = [];
  constructor(public name: string, server: Server) { this.token = server.addDevice(name); this.connect(server); }
  connect(server: Server) {
    this.net = new FlakyTransport(new HttpTransport(server.url, this.token, fetchClient()));
    this.store.dead = false; this.a.hooks.afterWrite = undefined;
    this.engine = new SyncEngine(new ObsidianFs(this.a.app as any, true), this.net, this.store, { isIgnored: makeIgnore(".obsidian"), log: (m) => this.log.push(m) });
  }
  /** The app is killed right after its nth write from now. */
  killAfterWrite(n = 0) { this.a.hooks.afterWrite = () => { if (n-- <= 0) { die(this); throw new Error("killed"); } }; }
  sync() { return this.engine.sync(); }
}
