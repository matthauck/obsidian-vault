// From the second independent review. RV_MODE: any of guard, case, server,
// restore, over, twin (the plugin is reloaded during a sync).
// Random test with a stricter property than "it is somewhere in git history":
// text nobody deleted must be in the files at HEAD in the end, once per file.
// The user acts DURING syncs (between any two awaits), folders are renamed and
// deleted, the server is killed, restored from an older copy, pushes are
// quarantined and accepted/rejected, devices start over, settings change.
import { afterEach, expect, it } from "vitest"; import * as fs from "node:fs"; import { join } from "node:path"; import { execFileSync } from "node:child_process";
import { SyncEngine } from "../src/core/engine"; import { ObsidianFs } from "../src/obsidian/adapter"; import { makeIgnore } from "../src/core/ignore"; import { OfflineError } from "../src/core/http"; import { StoppedError } from "../src/core/engine"; import { Server } from "./helpers"; import { ObsDevice } from "./obsdev";
const FROM = +(process.env.FROM ?? 1), N = +(process.env.N ?? 3), STEPS = +(process.env.STEPS ?? 70), MODE = process.env.RV_MODE ?? "";
const gen = (a: number) => () => { a = (a + 0x9e3779b9) >>> 0; let z = a; z = Math.imul(z ^ (z >>> 16), 0x21f0aaad); z = Math.imul(z ^ (z >>> 15), 0x735a2d97); return ((z ^ (z >>> 15)) >>> 0) / 2 ** 32; };
let s: Server; const roots: string[] = []; afterEach(() => { s?.stop(); for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });
for (let seed = FROM; seed < FROM + N; seed++) it(`seed ${seed}`, async () => {
  const guard = MODE.includes("guard") ? ["--max-deletes", "3", "--max-emptied", "0"] : ["--max-deletes", "99999", "--max-delete-fraction", "1", "--max-emptied", "99999"];
  s = new Server(); await s.start(guard); const R = gen(seed * 104729), pick = <X,>(a: X[]) => a[Math.floor(R() * a.length)];
  const D = ["phone", "mac"].map((n) => new ObsDevice(n, s)); D.forEach((d) => roots.push(d.a.root)); const data = join(s.dir, "data"), old = join(s.dir, "old");
  let n = 0; const dropped = new Set<string>(), born = new Map<string, string>(), log: string[] = [], errs = new Map<string, number>(); const T = (d: ObsDevice, p: string) => { const t = `T${++n}E`; born.set(t, `op${log.length} ${d.name} ${p}`); return t; };
  const rd = (d: ObsDevice, p: string) => fs.readFileSync(join(d.a.root, p), "latin1"); const toks = (x: string) => x.match(/T\d+E/g) ?? [];
  const names = ["a.md", "b.md", "c.txt", "F/a.md", "F/b.md", "F/G/d.md", "K/e.md", "img.png", "F/x.pdf", "k.canvas", ".obsidian/app.json", ".obsidian/snippets/s.css", "Ünï.md"]; if (MODE.includes("case")) names.push("A.md", "f/a.md", "IMG.png");
  const bin = (p: string) => /png|pdf/i.test(p); const has = (d: ObsDevice, p: string) => fs.existsSync(join(d.a.root, p));
  const act = (d: ObsDevice, during = "") => { const fl = d.u.ls().filter((p) => !p.includes("vaultsync")), r = R(), p = fl.length ? pick(fl) : ""; const say = (x: string) => log.push(`${d.name} ${during}${x}`);
    try {
      if (r < 0.22 || !p) { const q = pick(names); if (has(d, q)) return; const t = T(d, q); d.u.set(q, bin(q) ? `\0${t}` : `${t} new\nx\ny\nz\n`); say(`new ${q} ${t}`); }
      else if (r < 0.62) { const c = rd(d, p); const t = T(d, p); let x: string; const h = R(), l = c.split("\n"); if (bin(p)) { toks(c).forEach((y) => dropped.add(y)); x = `\0${t}`; } else if (h < 0.35) x = c + t + (R() < 0.7 ? "\n" : ""); else if (h < 0.6) { l.splice(Math.floor(R() * l.length), 0, t); x = l.join("\n"); } else if (h < 0.85) { const i = Math.floor(R() * l.length); l[i] += " " + t; x = l.join("\n"); } else { const cutl = l.splice(Math.floor(R() * l.length), 1)[0]; toks(cutl).forEach((y) => dropped.add(y)); x = l.join("\n") + t; } fs.writeFileSync(join(d.a.root, p), Buffer.from(x, "latin1")); say(`edit ${p} ${t}`); }
      else if (r < 0.70) { toks(rd(d, p)).forEach((y) => dropped.add(y)); d.u.rm(p); say(`del ${p}`); }
      else if (r < 0.82) { const q = pick(names); if (p.startsWith(".obs") !== q.startsWith(".obs") || bin(p) !== bin(q) || (has(d, q) && q.toLowerCase() !== p.toLowerCase()) || p === q) return; d.u.mv(p, q); if (!q.startsWith(".")) d.engine.noteRename(p, q); say(`mv ${p} -> ${q}`); }
      else if (r < 0.90) { const x = pick(["F", "K", "F/G"]), y = pick(["F", "K", "L", "F2/M"]); if (!has(d, x) || has(d, y) || y.startsWith(x + "/")) return; const kids = d.u.ls().filter((q) => q.toLowerCase().startsWith(x.toLowerCase() + "/")); d.u.mv(x, y); d.engine.noteRename(x, y); for (const q of kids) d.engine.noteRename(q, y + q.slice(x.length)); say(`mvdir ${x} -> ${y}`); }
      else if (r < 0.93) { const x = pick(["F", "K"]); if (!has(d, x)) return; for (const q of d.u.ls().filter((q) => q.toLowerCase().startsWith(x.toLowerCase() + "/"))) toks(rd(d, q)).forEach((y) => dropped.add(y)); fs.rmSync(join(d.a.root, x), { recursive: true }); say(`rmdir ${x}`); }
    } catch (e: any) { if (!/ENOENT|ENOTDIR|EISDIR|EEXIST|ENOTEMPTY/.test(e.code)) throw e; } };
  const sync = async (d: ObsDevice, how = "") => { try { const r = await d.sync(); if (r.problems.length) errs.set(r.problems[0].replace(/T\d+E/g, "#").slice(0, 90), 1); log.push(`${d.name} sync ${how} ok`); return true; } catch (e: any) { log.push(`${d.name} sync ${how} ${String(e.message).slice(0, 80)}`); const k = String(e.message).replace(/[0-9a-f]{8,}|\d{8}-\d+/g, "#").slice(0, 90); errs.set(k, (errs.get(k) ?? 0) + 1); if (!(e instanceof OfflineError || e instanceof StoppedError || /killed/.test(e.message))) log.push("ODD " + e.stack?.slice(0, 300)); return false; } };
  const decide = () => { const ids = s.ctl("quarantine", "list").match(/^\d{8}-\d+-\w+/gm) ?? []; for (const id of ids) { const v = pick(["accept", "reject"]); log.push(`${v} ${id}`); s.ctl("quarantine", v, id); } };
  for (let i = 0; i < STEPS; i++) { const d = pick(D); const r = R();
    if (r < 0.55) { act(d); continue; }
    d.net.fault = null; d.a.hooks.afterWrite = undefined;
    if (r < 0.75) { d.net.fault = () => { if (R() < 0.3) act(d, "(during) "); }; const w = d.a.hooks; const was = w.afterWrite; w.afterWrite = () => { if (R() < 0.3) act(d, "(after write) "); }; if (MODE.includes("twin")) { const oldEngine = d.engine; const first = oldEngine.sync().catch((e) => log.push("old engine: " + e.message)); await new Promise((r) => setTimeout(r, R() * 60)); oldEngine.stop(); d.engine = new SyncEngine(new ObsidianFs(d.a.app as any, true), d.net, d.store, { isIgnored: makeIgnore(".obsidian") }); await sync(d, "busy, plugin reloaded mid-sync"); await first; } else await sync(d, "busy"); d.net.fault = null; w.afterWrite = was; }
    else if (r < 0.80) { let k = Math.floor(R() * 10); d.net.fault = () => { if (R() < 0.2) act(d, "(during) "); if (k-- === 0) throw new OfflineError("lost"); }; await sync(d, "drop"); d.net.fault = null; if (R() < 0.5) d.connect(s); }
    else if (r < 0.84) { d.killAfterWrite(Math.floor(R() * 3)); await sync(d, "kill"); d.connect(s); }
    else if (r < 0.87 && MODE.includes("server")) { let pr: any; const ms = R() * 150; d.net.fault = (c, w) => { if (c === "push" && w === "before" && !pr) pr = new Promise((r) => setTimeout(r, ms)).then(() => s.down("SIGKILL")); }; await sync(d, "server killed mid-push"); d.net.fault = null; await (pr ?? s.down("SIGKILL")); await s.start(guard); D.forEach((x) => x.connect(s)); log.push("server killed"); }
    else if (r < 0.90 && MODE.includes("restore")) { if (!fs.existsSync(old)) { await s.down(); fs.cpSync(data, old, { recursive: true }); log.push("SNAPSHOT"); } else { await s.down(); fs.rmSync(data, { recursive: true }); fs.renameSync(old, data); log.push("ROLLED BACK"); } await s.start(guard); D.forEach((x) => x.connect(s)); }
    else if (r < 0.92 && MODE.includes("over")) { await d.engine.resetState(); log.push(`${d.name} START OVER`); }
    else await sync(d);
    if (guard.length === 4 && R() < 0.5) decide(); }
  for (const d of D) { d.net.fault = null; d.a.hooks.afterWrite = undefined; } const bad: string[] = [];
  for (let k = 0; k < 6; k++) for (const d of D) { await sync(d, "final"); if (guard.length === 4) decide(); }
  for (const d of D) if (!(await sync(d, "last"))) bad.push("WEDGED " + log.at(-1));
  s.ctl("export", join(s.dir, "x")); const X = join(s.dir, "x"); const tree: Record<string, string> = {}; for (const f of fs.readdirSync(X, { recursive: true }) as string[]) if (fs.statSync(join(X, f)).isFile()) tree[f.normalize("NFC")] = fs.readFileSync(join(X, f), "latin1");
  const have = new Set(Object.values(tree).flatMap(toks)); for (const [t, w] of born) if (!have.has(t) && !dropped.has(t)) bad.push(`GONE ${t} ${w} ${D.some((d) => d.u.ls().some((p) => rd(d, p).includes(t))) ? "(on a device)" : ""}${s.git("log", "--all", "-S" + t, "--format=%h").trim() ? "(in history)" : "(NOT IN HISTORY)"}`);
  let dup = 0; for (const [p, c] of Object.entries(tree)) { const m = toks(c); if (new Set(m).size !== m.length && !/<<<<<<<|=======|>>>>>>>/.test(c)) { dup++; bad.push(`TWICE ${p}`); } }
  for (const d of D) { const mine = Object.fromEntries(d.u.ls().map((p) => [p.normalize("NFC").toLowerCase(), rd(d, p)])); const t2 = Object.fromEntries(Object.entries(tree).map(([p, c]) => [p.toLowerCase(), c])); for (const k of new Set([...Object.keys(mine), ...Object.keys(t2)])) if (mine[k] !== t2[k]) bad.push(`DIFFERS ${d.name} ${k}`); }
  if (!s.ctl("check").startsWith("OK")) bad.push("CHECK"); log.filter((l) => l.startsWith("ODD")).slice(0, 2).forEach((l) => bad.push(l));
  console.log(`RES ${MODE} seed ${seed} tokens ${n} marked ${Object.values(tree).filter((c) => c.includes("<<<<<<<")).length} errs ${JSON.stringify([...errs])} BAD ${JSON.stringify(bad)}`);
  if (bad.length && process.env.OUT) fs.writeFileSync(`${process.env.OUT}/live-${MODE || "plain"}-${seed}.log`, log.join("\n") + "\n" + bad.join("\n") + "\n" + s.git("-c", "core.quotePath=false", "log", "-p", "--format=%n### %h %an %s%n%b", "main")); expect(bad).toEqual([]);
}, 600000);
