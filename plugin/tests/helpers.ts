// Test helpers: an in-memory vault, and a real vaultd started from the
// release binaries in ../target/release (run `cargo build --release` first).

import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { SyncEngine, type EngineOptions } from "../src/core/engine";
import { fetchClient, HttpTransport } from "../src/core/http";
import { makeIgnore } from "../src/core/ignore";
import { emptyState, type FileStat, type StateStore, type SyncState, type VaultFs } from "../src/core/types";

const BIN = resolve(__dirname, "../../target/release");
export const VAULTD = process.env.VAULTD_BIN ?? join(BIN, "vaultd");
export const VAULTCTL = process.env.VAULTCTL_BIN ?? join(BIN, "vaultctl");

export const enc = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer as ArrayBuffer;
export const dec = (b: ArrayBuffer): string => new TextDecoder().decode(b);

/** An in-memory vault. mtime is a counter so every write changes it. */
export class MemFs implements VaultFs {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  private clock = 1000;
  /** Throw on the nth write from now (to simulate being killed mid-sync). */
  failAfterWrites: number | null = null;
  /** Called before each engine write; tests use it to edit "concurrently". */
  beforeWrite: ((path: string) => void) | null = null;

  async list(): Promise<FileStat[]> {
    return [...this.files].map(([path, f]) => ({ path, size: f.data.byteLength, mtime: f.mtime }));
  }
  async read(path: string): Promise<ArrayBuffer> {
    const f = this.files.get(path);
    if (!f) throw new Error(`no such file ${path}`);
    return f.data.slice().buffer as ArrayBuffer;
  }
  async write(path: string, data: ArrayBuffer): Promise<FileStat> {
    if (this.failAfterWrites !== null) {
      if (this.failAfterWrites === 0) throw new Error("simulated crash");
      this.failAfterWrites--;
    }
    this.beforeWrite?.(path);
    this.files.set(path, { data: new Uint8Array(data.slice(0)), mtime: ++this.clock });
    return { path, size: data.byteLength, mtime: this.clock };
  }
  async remove(path: string): Promise<void> {
    this.beforeWrite?.(path);
    this.files.delete(path);
  }
  async stat(path: string): Promise<FileStat | null> {
    const f = this.files.get(path);
    return f ? { path, size: f.data.byteLength, mtime: f.mtime } : null;
  }

  // What a user does:
  set(path: string, text: string | Uint8Array) {
    const data = typeof text === "string" ? new TextEncoder().encode(text) : text;
    this.files.set(path, { data, mtime: ++this.clock });
  }
  get(path: string): string | undefined {
    const f = this.files.get(path);
    return f ? new TextDecoder().decode(f.data) : undefined;
  }
  del(path: string) {
    this.files.delete(path);
  }
  move(from: string, to: string) {
    const f = this.files.get(from)!;
    this.files.delete(from);
    this.files.set(to, f);
  }
  snapshot(): Record<string, string> {
    return Object.fromEntries([...this.files].map(([p, f]) => [p, Buffer.from(f.data).toString("base64")]).sort());
  }
}

export class MemStore implements StateStore {
  state: SyncState | null = null;
  async load() {
    return this.state ? structuredClone(this.state) : null;
  }
  async save(s: SyncState) {
    this.state = structuredClone(s);
  }
}

export class Server {
  dir: string;
  url = "";
  private proc: ChildProcess | null = null;

  constructor() {
    if (!existsSync(VAULTD)) throw new Error(`build the server first: cargo build --release (looked for ${VAULTD})`);
    this.dir = mkdtempSync(join(tmpdir(), "vaultsync-test-"));
    this.ctl("init");
  }

  ctl(...args: string[]): string {
    return execFileSync(VAULTCTL, ["--data", join(this.dir, "data"), ...args], { encoding: "utf8" });
  }

  git(...args: string[]): string {
    return execFileSync("git", ["--git-dir", join(this.dir, "data", "repo.git"), ...args], {
      encoding: "utf8",
      maxBuffer: 1 << 28,
    });
  }

  addDevice(name: string): string {
    const out = this.ctl("device", "add", name);
    const m = out.match(/vs_[0-9a-f]{64}/);
    if (!m) throw new Error(out);
    return m[0];
  }

  async start(extraArgs: string[] = []): Promise<void> {
    this.proc = spawn(VAULTD, ["--data", join(this.dir, "data"), "--listen", "127.0.0.1:0", "--init", "false", ...extraArgs], {
      stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, RUST_LOG: "warn" },
    });
    const rl = createInterface({ input: this.proc.stdout! });
    this.url = await new Promise<string>((res, rej) => {
      rl.on("line", (l) => {
        const m = l.match(/listening on (\S+)/);
        if (m) res(`http://${m[1]}`);
      });
      this.proc!.on("exit", (c) => rej(new Error(`vaultd exited ${c}`)));
    });
  }

  stop() {
    this.proc?.kill();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export class Device {
  fs = new MemFs();
  store = new MemStore();
  engine: SyncEngine;
  log: string[] = [];

  constructor(
    public name: string,
    server: Server,
    opts: Partial<EngineOptions> = {},
  ) {
    const token = server.addDevice(name);
    const t = new HttpTransport(server.url, token, fetchClient());
    this.engine = new SyncEngine(this.fs, t, this.store, {
      isIgnored: makeIgnore(".obsidian"),
      log: (m) => this.log.push(m),
      ...opts,
    });
  }

  sync() {
    return this.engine.sync();
  }

  get state(): SyncState {
    return this.store.state ?? emptyState();
  }
}
