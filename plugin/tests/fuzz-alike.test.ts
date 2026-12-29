// Random runs with files of equal size and few dates, moved, copied and
// swapped in and outside Obsidian, with restarts, lost connections and writes
// that stop halfway, failing downloads, and texts put back to what they were. FROM, N and STEPS choose the runs.
import { expect, it } from "vitest";
import * as fs from "node:fs"; import { join } from "node:path"; import { execFileSync } from "node:child_process";
import { OfflineError, ServerError } from "../src/core/http";
import { Server } from "./helpers"; import { ObsDevice } from "./obsdev";
const FROM = +(process.env.FROM ?? 1), N = +(process.env.N ?? 4), STEPS = +(process.env.STEPS ?? 150);
const rng = (x: number) => () => { x |= 0; x = (x + 0x6d2b79f5) | 0; let t = Math.imul(x ^ (x >>> 15), 1 | x); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const T = Date.UTC(2015, 0, 2);
/** The next writes to `d` stop after a part of the file. */
function tear(d: ObsDevice, part: number, times: number) {
  const { adapter } = d.a.app.vault, { process, writeBinary } = adapter;
  const put = (p: string, b: Buffer) => { fs.mkdirSync(join(d.a.root, p, ".."), { recursive: true }); fs.writeFileSync(join(d.a.root, p), b.subarray(0, Math.floor(b.length * part))); throw new Error("EIO"); };
  adapter.process = async (p, fn, o) => { const now = fs.readFileSync(join(d.a.root, p), "utf8"), next = fn(now); return next === now ? now : times-- > 0 ? put(p, Buffer.from(next)) : process(p, fn, o); };
  adapter.writeBinary = async (p, b, o) => (times-- > 0 ? put(p, Buffer.from(b)) : writeBinary(p, b, o));
  return () => Object.assign(adapter, { process, writeBinary });
}
for (let seed = FROM; seed < FROM + N; seed++) it(`seed ${seed}`, async () => {
  const s = new Server(); const big = ["--max-deletes", "100000", "--max-delete-fraction", "1", "--max-emptied", "100000"]; await s.start(big);
  const devs = ["iPhone", "laptop"].map((n) => new ObsDevice(n, s)); const R = rng(seed); const pick = <T,>(a: T[]) => a[Math.floor(R() * a.length)];
  const names = ["a.md", "b.md", "c.md", "F/a.md", "F/b.md", "p.bin", "q.bin"]; const ops: string[] = [], texts: string[] = []; const bad: string[] = [];
  const seen = new Map(devs.map((d) => [d, new Set<string>()])); let tok = 1000; const must = new Set<string>(); let over = 0;
  const at = (d: ObsDevice, p: string) => join(d.a.root, p);
  const st = (d: ObsDevice, p: string) => `${Math.round(fs.statSync(at(d, p)).mtimeMs)} ${fs.readFileSync(at(d, p), "latin1")}`;
  const used = new Set<string>(); const use = () => { for (const d of devs) for (const p of d.u.ls()) used.add(d.name + p + " " + Math.round(fs.statSync(at(d, p)).mtimeMs)); };
  const time = (d: ObsDevice, p: string, _not?: number) => { let k = Math.floor(R() * 3); while (used.has(d.name + p + " " + (T + 1000 * k))) k++; const t = T + 1000 * k; fs.utimesSync(at(d, p), t / 1000, t / 1000); };
  const sync = async (d: ObsDevice, why = "") => { try { const r = await d.sync(); seen.set(d, new Set(d.u.ls().map((p) => st(d, p)))); for (const p of d.u.ls()) if (!r.problems.some((x) => x.startsWith(p + ":"))) for (const t of d.u.get(p)!.match(/T\d+E/g) ?? []) must.add(t); ops.push(`${d.name} sync ${why} ok down ${r.downloaded} push ${r.pushed} rm ${r.removed} ${r.problems}`); return true; } catch (e: any) { ops.push(`${d.name} sync ${why} ${e.message}`); return false; } };
  for (let i = 0; i < STEPS; i++) {
    use(); const d = pick(devs), files = d.u.ls(), torn = files.some((f) => !d.u.get(f)!.endsWith("\n")); let r = R(); if (torn && r >= 0.27 && r < 0.56) r = 0.9; const p = files.length ? pick(files) : "";
    if (r < 0.15 || !p) { const q = pick(names); if (!files.includes(q)) { d.u.set(q, (q.endsWith("bin") ? "\0" : "-") + `T${++tok}E\n`); time(d, q); ops.push(`${d.name} new ${q} ${st(d, q)}`); } }
    else if (r < 0.27) { const was = Math.round(fs.statSync(at(d, p)).mtimeMs); const back = R() < 0.35 ? texts.filter((t) => t.startsWith("\0") === p.endsWith("bin") && t !== d.u.get(p)) : []; d.u.set(p, back.length ? pick(back.slice(-4)) : (p.endsWith("bin") ? "\0" : "-") + `T${++tok}E\n`); texts.push(d.u.get(p)!); time(d, p, was); ops.push(`${d.name} edit ${p} ${st(d, p)}`); }
    else if (r < 0.30) { d.u.rm(p); ops.push(`${d.name} rm ${p}`); }
    else if (r < 0.33) { const q = pick(names); if (!files.includes(q)) { fs.mkdirSync(join(at(d, q), ".."), { recursive: true }); fs.copyFileSync(at(d, p), at(d, q)); const t = fs.statSync(at(d, p)).mtimeMs / 1000; fs.utimesSync(at(d, q), t, t); ops.push(`${d.name} cp ${p} ${q}`); } }
    else if (r < 0.50) { const q = pick(names); if (q !== p && (!files.includes(q) || seen.get(d)!.has(st(d, p)))) { const tell = R() < 0.35; if (files.includes(q)) over++; d.u.mv(p, q); if (tell) d.engine.noteRename(p, q); ops.push(`${d.name} mv ${p} ${q} ${tell ? "app" : "outside"} ${st(d, q)}`); } }
    else if (r < 0.56) { const q = pick(files); if (q !== p && seen.get(d)!.has(st(d, p)) && seen.get(d)!.has(st(d, q))) { d.u.mv(p, "tmp"); d.u.mv(q, p); d.u.mv("tmp", q); const app = R() < 0.3; if (app) { d.engine.noteRename(p, "tmp"); d.engine.noteRename(q, p); d.engine.noteRename("tmp", q); } over++; ops.push(`${d.name} swap ${p} ${q} ${app}`); } }
    else if (r < 0.60) { d.connect(s); ops.push(`${d.name} restart`); }
    else { const m = R(); d.net.fault = null;
      if (m < 0.15) { let n = Math.floor(R() * 12); d.net.fault = () => { if (n-- === 0) throw new OfflineError("lost"); }; await sync(d, "drop"); d.net.fault = null; if (R() < 0.4) d.connect(s); }
      else if (m < 0.27) { d.killAfterWrite(Math.floor(R() * 2)); const ok = await sync(d, "crash"); d.a.hooks.afterWrite = undefined; if (!ok) d.connect(s); }
      else if (m < 0.42) { const mend = tear(d, R() * 0.99, 1 + Math.floor(R() * 2)); const lose = R(); if (lose < 0.2) d.net.fault = (c) => { if (c === "missing") throw new OfflineError("lost"); }; await sync(d, "torn"); mend(); d.net.fault = null; if (R() < 0.4) d.connect(s); }
      else if (m < 0.57) { d.net.fault = (c, w) => { if (/^download/.test(c) && w === "before" && R() < 0.6) throw new ServerError(500, "internal", "boom"); }; await sync(d, "no downloads"); d.net.fault = null; }
      else await sync(d); }
  }
  for (let k = 0; k < 6; k++) for (const d of devs) if (!(await sync(d, "final"))) bad.push("WEDGED " + ops.at(-1));
  const g = join(s.dir, "data/repo.git"); const hist = execFileSync("sh", ["-c", `git --git-dir ${g} rev-list --objects --all | cut -c1-40 | git --git-dir ${g} cat-file --batch`], { maxBuffer: 1 << 29, encoding: "latin1" });
  for (const t of must) if (!hist.includes(t)) bad.push("LOST " + t);
  for (const d of devs) for (const p of d.u.ls()) if (!d.u.get(p)!.endsWith("\n")) bad.push(`TORN ${d.name} ${p}`);
  const srv: Record<string, string> = {}; for (const l of s.git("ls-tree", "-r", "-z", "main").split("\0").filter(Boolean)) { const [m, q] = l.split("\t"); if (q !== ".gitattributes") srv[q] = s.git("cat-file", "blob", m.split(" ")[2]); }
  for (const d of devs) { const mine = Object.fromEntries(d.u.ls().map((p) => [p, d.u.get(p)])); for (const k of new Set([...Object.keys(mine), ...Object.keys(srv)])) if (mine[k] !== srv[k]) bad.push(`DIVERGED ${d.name} ${k} ${JSON.stringify([mine[k], srv[k]])}`); }
  console.log(`RES seed ${seed} moved-over ${over} tokens ${must.size} BAD ${JSON.stringify(bad)}`);
  if (bad.length) fs.writeFileSync(`${process.env.OUT ?? "."}/alike-${seed}.ops`, ops.join("\n") + "\n" + bad.join("\n"));
  s.stop(); for (const d of devs) fs.rmSync(d.a.root, { recursive: true, force: true });
  expect(bad).toEqual([]);
}, 240000);
