// Test helpers: an in-memory vault, and a real vaultd started from the
// release binaries in ../target/release (run `cargo build --release` first).

import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { SyncEngine, type EngineOptions } from "../src/core/engine";
import { fetchClient, HttpTransport, OfflineError } from "../src/core/http";
import type { KnownDates } from "../src/core/protocol";
import type { PushRequest } from "../src/core/protocol";
import { makeIgnore } from "../src/core/ignore";
import { emptyState, type FileStat, type StateStore, type SyncState, type Transport, type VaultFs } from "../src/core/types";

const BIN = resolve(__dirname, "../../target/release");
export const VAULTD = process.env.VAULTD_BIN ?? join(BIN, "vaultd");
export const VAULTCTL = process.env.VAULTCTL_BIN ?? join(BIN, "vaultctl");

export const enc = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer as ArrayBuffer;
export const dec = (b: ArrayBuffer): string => new TextDecoder().decode(b);

/** A vault on a disk that ignores case, like the iPhone's and the Mac's. */
export function ignoreCase(fs: MemFs) {
  const real = (p: string) => [...fs.files.keys()].find((k) => k.toLowerCase() === p.toLowerCase()) ?? p;
  const { stat, read, remove, write } = fs;
  fs.stat = (p) => stat.call(fs, real(p));
  fs.read = (p) => read.call(fs, real(p));
  fs.remove = (p) => remove.call(fs, real(p));
  fs.write = (p, d, e) => write.call(fs, real(p), d, e);
}

/** An in-memory vault. mtime is a counter so every write changes it. */
export class MemFs implements VaultFs {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  private clock = 1000;
  /** Throw on the nth write from now (to simulate being killed mid-sync). */
  failAfterWrites: number | null = null;
  onKill: (() => void) | null = null;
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
  async write(path: string, data: ArrayBuffer, expect: ArrayBuffer | null | "unchecked"): Promise<FileStat | null> {
    if (this.failAfterWrites !== null) {
      if (this.failAfterWrites === 0) {
        this.onKill?.();
        throw new Error("killed");
      }
      this.failAfterWrites--;
    }
    this.beforeWrite?.(path);
    const now = this.files.get(path);
    if (expect === null ? now : expect !== "unchecked" && !(now && Buffer.from(now.data).equals(Buffer.from(expect)))) return null;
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
  /** The app is dead: nothing can be saved any more. */
  dead = false;
  async load() {
    return this.state ? structuredClone(this.state) : null;
  }
  async save(s: SyncState) {
    if (this.dead) throw new Error("killed");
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

  /** Stops vaultd and waits; gives the exit code (null if killed). */
  async down(signal: NodeJS.Signals = "SIGTERM"): Promise<number | null> {
    const proc = this.proc!;
    const code = new Promise<number | null>((res) => proc.on("exit", res));
    proc.kill(signal);
    return code;
  }

  stop() {
    this.proc?.kill();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** The real transport, with a hook to lose requests or responses. */
export class FlakyTransport implements Transport {
  /** Called around each call; throw to simulate a dropped connection. */
  fault: ((call: keyof Transport, when: "before" | "after") => void) | null = null;
  constructor(private inner: Transport) {}

  private async run<T>(call: keyof Transport, f: () => Promise<T>): Promise<T> {
    this.fault?.(call, "before");
    const r = await f();
    this.fault?.(call, "after");
    return r;
  }
  /** Lose the first `call`, before it is sent or after the server did it. */
  loseNext(call: keyof Transport, when: "before" | "after") {
    this.fault = (c, w) => {
      if (c !== call || w !== when) return;
      this.fault = null;
      throw new OfflineError("connection lost");
    };
  }
  /** Do something while `call`'s response is on its way. */
  during(call: keyof Transport, act: () => void) {
    this.fault = (c, w) => {
      if (c !== call || w !== "after") return;
      this.fault = null;
      act();
    };
  }
  hello = () => this.run("hello", () => this.inner.hello());
  changes = (s: string | null) => this.run("changes", () => this.inner.changes(s));
  downloadBlob = (o: string, n?: number) => this.run("downloadBlob", () => this.inner.downloadBlob(o, n));
  downloadLfs = (o: string, n?: number) => this.run("downloadLfs", () => this.inner.downloadLfs(o, n));
  missing = (s: string[]) => this.run("missing", () => this.inner.missing(s));
  upload = (s: string, d: ArrayBuffer) => this.run("upload", () => this.inner.upload(s, d));
  push = (r: PushRequest) => this.run("push", () => this.inner.push(r));
  pushResult = (id: string) => this.run("pushResult", () => this.inner.pushResult(id));
  fillDates = (files: KnownDates[]) => this.run("fillDates", () => this.inner.fillDates(files));
}

/** From now on, nothing the engine does has any effect, as when the app is
 *  killed. `connect` starts it again. */
export function die(d: { store: MemStore; net: FlakyTransport }) {
  d.store.dead = true;
  d.net.fault = () => {
    throw new OfflineError("killed");
  };
}

export class Device {
  fs = new MemFs();
  store = new MemStore();
  engine!: SyncEngine;
  net!: FlakyTransport;
  private token: string;
  log: string[] = [];

  constructor(
    public name: string,
    server: Server,
    private opts: Partial<EngineOptions> = {},
  ) {
    this.token = server.addDevice(name);
    this.connect(server);
  }

  /** (Re)starts the app: a new engine that only knows the saved state. */
  connect(server: Server, opts = this.opts) {
    this.opts = opts;
    this.net = new FlakyTransport(new HttpTransport(server.url, this.token, fetchClient()));
    this.store.dead = false;
    this.fs.failAfterWrites = null;
    this.fs.onKill = () => die(this);
    this.engine = new SyncEngine(this.fs, this.net, this.store, {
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
