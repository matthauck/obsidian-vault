// Random runs in which changes are undone elsewhere while the device that made
// them hasn't heard what became of them. FROM, N and STEPS choose the runs.
import { expect, it } from "vitest";
import * as nfs from "node:fs"; import { execFileSync } from "node:child_process"; import { join } from "node:path";
import { OfflineError } from "../src/core/http";
import { Device, Server } from "./helpers";
const FROM = +(process.env.FROM ?? 1), N = +(process.env.N ?? 4), STEPS = +(process.env.STEPS ?? 150);
const rng = (x: number) => () => { x |= 0; x = (x + 0x6d2b79f5) | 0; let t = Math.imul(x ^ (x >>> 15), 1 | x); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
for (let seed = FROM; seed < FROM + N; seed++) it(`seed ${seed}`, async () => {
  const s = new Server(); await s.start(["--max-deletes", "100000", "--max-delete-fraction", "1", "--max-emptied", "100000"]);
  const R = rng(seed), pick = <T,>(a: T[]) => a[Math.floor(R() * a.length)];
  const mk = (n: string) => new Device(n, s, { scope: "0", maxRemoteDeletes: 1000 });
  const devs = [mk("iPhone"), mk("laptop")]; const ops: string[] = [], bad: string[] = []; let tok = 1000;
  const names = ["a.md", "b.md", "F/a.md", "p.bin", "q.bin", "F/p.bin"]; const must = new Set<string>(); const texts: string[] = [];
  const connect = (d: Device) => d.connect(s, { scope: String(Math.floor(R() * 1.3)), maxRemoteDeletes: 1000 });
  const calm = (d: any) => { for (const st of [d.engine.state, d.store.state]) for (const f of Object.values(st?.files ?? {}) as any[]) if (f.prevAt) f.prevAt -= 60000; };
  const sync = async (d: Device, why: string) => { try { const r = await d.sync(); for (const p of d.fs.files.keys()) if (!r.problems.length) for (const t of d.fs.get(p)!.match(/T\d+E/g) ?? []) must.add(t); ops.push(`${d.name} sync ${why} ok down ${r.downloaded} push ${r.pushed} rm ${r.removed} c ${r.conflicts} m ${r.marked} ${r.problems}`); return true; } catch (e: any) { ops.push(`${d.name} sync ${why} ${e.message}`); return false; } };
  const lossy = async (d: Device) => { const m = R(); let armed = false; const at = pick(["push", "missing", "changes", "changes", "pushResult"]); 
    d.net.fault = (c, w) => { if (c === "push" && w === "after") { if (m < 0.5) throw new OfflineError("lost answer"); armed = true; } else if (armed && w === "before" && m < 0.85) throw new OfflineError("lost pull"); else if (m >= 0.85 && c === at && w === "before") throw new OfflineError("lost " + at); };
    await sync(d, "lossy"); d.net.fault = null; if (R() < 0.4) connect(d); };
  for (let i = 0; i < STEPS; i++) {
    const d = pick(devs), o = devs[0] === d ? devs[1] : devs[0]; if (R() < 0.7) calm(d); const files = [...d.fs.files.keys()], p = files.length ? pick(files) : ""; const r = R();
    const change = (d: Device, p: string, fresh = 0.5) => { const bin = p.endsWith("bin"); const back = texts.filter((t) => t.startsWith("\0") === bin); const t = back.length && R() > fresh ? pick(back.slice(-4)) : (bin ? "\0" : "-") + `T${++tok}E\n`; texts.push(t); d.fs.set(p, t); ops.push(`${d.name} set ${p} ${JSON.stringify(t)}`); };
    if (r < 0.15 || !p) change(d, pick(names));
    else if (r < 0.3) change(d, p);
    else if (r < 0.36) { d.fs.del(p); ops.push(`${d.name} rm ${p}`); }
    else if (r < 0.45) { const q = pick(names); if (!d.fs.files.has(q)) { d.fs.move(p, q); if (R() < 0.6) d.engine.noteRename(p, q); ops.push(`${d.name} mv ${p} ${q}`); } }
    else if (r < 0.62) { // directed: change, lose the answer, other undoes it
      await sync(d, "pre"); await sync(o, "pre"); await sync(d, "pre"); const was = d.fs.get(p); if (was === undefined) continue;
      const k = R(); const q = names.find((n) => !d.fs.files.has(n) && n.endsWith(p.slice(-3)));
      if (k < 0.4 || !q) change(d, p, 1); else if (k < 0.6) { d.fs.del(p); ops.push("rm " + p); } else if (k < 0.85) { d.fs.move(p, q); d.engine.noteRename(p, q); ops.push(`mv ${p} ${q}`); } else change(d, q, 1);
      if (R() < 0.3) change(d, pick(names));
      await lossy(d); await sync(o, "see"); calm(o); await sync(o, "calm");
      if (R() < 0.2) { change(d, p); if (R() < 0.5) await lossy(d); }
      o.fs.set(p, was); if (q && o.fs.files.has(q) && R() < 0.8) o.fs.del(q); ops.push(`${o.name} undo ${p} ${q}`); if (R() < 0.3) change(o, pick(names)); await sync(o, "undone"); if (R() < 0.3) await lossy(d); }
    else if (r < 0.8) await lossy(d);
    else if (r < 0.84) { connect(d); ops.push(`${d.name} restart`); }
    else await sync(d, "");
  }
  for (let k = 0; k < 6; k++) for (const d of devs) { if (!(await sync(d, "final"))) bad.push("WEDGED " + ops.at(-1)); }
  const g = join(s.dir, "data/repo.git"); const hist = execFileSync("sh", ["-c", `git --git-dir ${g} rev-list --objects --all | cut -c1-40 | git --git-dir ${g} cat-file --batch`], { maxBuffer: 1 << 29, encoding: "latin1" });
  for (const t of must) if (!hist.includes(t)) bad.push("LOST " + t);
  const [x, y] = devs.map((d) => d.fs.snapshot()); for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) if (x[k] !== y[k]) bad.push("DIVERGED " + k);
  const n = s.git("ls-tree", "-r", "--name-only", "main").split("\n").filter((l) => l && l !== ".gitattributes").length; if (n !== Object.keys(x).length) bad.push("COUNT");
  if (bad.length) nfs.writeFileSync(`${process.env.OUT ?? "."}/und-${seed}.ops`, ops.join("\n") + "\n" + bad.join("\n"));
  s.stop(); expect(bad).toEqual([]);
}, 240000);
