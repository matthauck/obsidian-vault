// Randomized test through the real Obsidian adapter on a real folder (which
// ignores case on a Mac): attachments, settings, canvases, folder renames,
// swaps, undo, lost connections, the app killed after a write, the server
// killed mid-push. From the independent review.
// Checked: no text that a sync finished with, or that vanished from a
// device, is missing from the server; devices end up equal to the server or
// say which file is the problem; no text twice; syncing settles;
// `vaultctl check` passes. FROM, N, STEPS and OUT (a folder for logs of
// failures) can be set.
import { expect, it } from "vitest";
import { OfflineError } from "../src/core/http";
import * as fs from "node:fs"; import { join } from "node:path"; import { execFileSync } from "node:child_process";
import { Server } from "./helpers"; import { ObsDevice } from "./obsdev";
const FROM = +(process.env.FROM ?? 1), N = +(process.env.N ?? 6), STEPS = +(process.env.STEPS ?? 100);
const rng = (x: number) => () => { x |= 0; x = (x + 0x6d2b79f5) | 0; let t = Math.imul(x ^ (x >>> 15), 1 | x); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const fold = (p: string) => p.normalize("NFC").toLowerCase();
export function fuzzDisk({ clash: CLASH = false, startOver: OVER = false }) {
for (let seed = FROM; seed < FROM + N; seed++) it(`seed ${seed}`, async () => {
  const s = new Server(); const big = ["--max-deletes", "100000", "--max-delete-fraction", "1", "--max-emptied", "100000"]; await s.start(big);
  const devs = ["iPhone", "laptop"].map((n) => new ObsDevice(n, s)); const R = rng(seed); const pick = <T,>(a: T[]) => a[Math.floor(R() * a.length)];
  const names = ["a.md", "b.md", "F/a.md", "F/b.md", "F/G/c.txt", "H/b.canvas", "H/pic.png", "pic.png", "doc.pdf", "raw.bin", "Caf\u00e9.md", "H/d.json"].concat(CLASH ? ["A.md", "f/a.md", "F", "a.md/x.md"] : []);
  let tok = 0; const must = new Map<string, string>(); const ops: string[] = []; const undo = new Map<string, string>(); const errs = new Map<string, number>();
  const toks = (d: ObsDevice) => new Set(d.u.ls().flatMap((p) => (fs.readFileSync(join(d.a.root, p), "latin1").match(/T\d+E/g) ?? [])));
  const said = new Map<string, string[]>();
  const w = (d: ObsDevice, p: string, t: string) => { try { d.u.set(p, t); return true; } catch { return false; } };
  const sync = async (d: ObsDevice, why: string) => {
    const before = toks(d); let ok = true, e: any; const held = new Set<string>();
    // What a sync names as a problem it doesn't claim to have synced.
    try { const pr = (await d.sync()).problems; said.set(d.name, pr); for (const x of pr) for (const t of (d.u.get(x.slice(0, x.indexOf(": "))) ?? "").match(/T\d+E/g) ?? []) held.add(t); } catch (x: any) { ok = false; e = x; const k = String(x.message).replace(/[0-9a-f]{12,}|\/\S+|T\d+E/g, "#").slice(0, 110); errs.set(k, (errs.get(k) ?? 0) + 1); }
    const after = toks(d); for (const t of before) if ((ok && !held.has(t)) || !after.has(t)) must.set(t, `${ok ? "synced" : "vanished"} at op ${ops.length} on ${d.name}`);
    ops.push(`${d.name} sync ${why} ${ok ? "ok" : String(e.message).slice(0, 60)}`); return ok;
  };
  for (let i = 0; i < STEPS; i++) {
    const d = pick(devs), files = d.u.ls(), r = R(); const p = files.length ? pick(files) : ""; const bin = /png|pdf|bin/.test(p);
    if (r < 0.16 || !files.length) { const q = pick(names); if (!fs.existsSync(join(d.a.root, q))) { w(d, q, (/png|pdf|bin/.test(q) ? "\0" : "") + `T${++tok}E new\nmid\nend\n`); ops.push(`${d.name} new ${q} T${tok}`); } }
    else if (r < 0.40) { const old = d.u.get(p) ?? ""; undo.set(d.name + p, old); const l = old.split("\n"); const how = R();
      if (bin) w(d, p, `\0T${++tok}E bin\n`); else if (how < 0.4) w(d, p, old + `T${++tok}E app\n`); else if (how < 0.7) { l.splice(Math.floor(R() * l.length), 0, `T${++tok}E ins`); w(d, p, l.join("\n")); } else { l[Math.floor(R() * l.length)] += ` T${++tok}E`; w(d, p, l.join("\n")); }
      ops.push(`${d.name} edit ${p} T${tok}`); }
    else if (r < 0.45) { const u = undo.get(d.name + p); if (u !== undefined) { w(d, p, u); ops.push(`${d.name} undo ${p}`); } }
    else if (r < 0.50) { d.u.rm(p); ops.push(`${d.name} del ${p}`); }
    else if (r < 0.56) { const q = pick(names); if (!fs.existsSync(join(d.a.root, q))) { try { d.u.mv(p, q); if (R() < 0.6) d.engine.noteRename(p, q); ops.push(`${d.name} mv ${p} -> ${q}`); } catch {} } }
    else if (r < 0.60) { const [x, y] = [pick(["F", "H", "K"]), pick(["F", "H", "K", "f", "h"])]; if (x !== y && fs.existsSync(join(d.a.root, x)) && (x.toLowerCase() === y.toLowerCase() || !fs.existsSync(join(d.a.root, y)))) { try { d.u.mv(x, y); ops.push(`${d.name} mvdir ${x} -> ${y}`); } catch {} } }
    else if (r < 0.63 && files.length > 1) { const q = pick(files); if (q !== p) { d.u.mv(p, "tmp.swap"); d.u.mv(q, p); d.u.mv("tmp.swap", q); d.engine.noteRename(p, "tmp.swap"); d.engine.noteRename(q, p); d.engine.noteRename("tmp.swap", q); ops.push(`${d.name} swap ${p} ${q}`); } }
    else if (OVER && r < 0.65) { await d.engine.resetState(); ops.push(`${d.name} START OVER`); }
    else {
      const m = R(); d.net.fault = null; d.a.hooks.afterWrite = undefined;
      if (m < 0.2) { let n = Math.floor(R() * 12); d.net.fault = () => { if (n-- === 0) throw new OfflineError("connection lost"); }; await sync(d, "drop"); d.net.fault = null; if (R() < 0.5) d.connect(s); }
      else if (m < 0.35) { d.killAfterWrite(Math.floor(R() * 3)); const ok = await sync(d, "crash"); d.a.hooks.afterWrite = undefined; if (!ok) d.connect(s); }
      else if (m < 0.45) { let pr: any; const del = R() * 120; d.net.fault = (c, when) => { if (c === "push" && when === "before") pr = new Promise((res) => setTimeout(res, del)).then(() => s.down("SIGKILL")); }; await sync(d, "kill-9"); d.net.fault = null; if (pr) { await pr; const lk = execFileSync("find", [s.dir, "-name", "*.lock"], { encoding: "utf8" }).trim(); if (lk) { ops.push("STALE LOCK " + lk); errs.set("stale lock " + lk.split("repo.git/")[1], 1); await new Promise((r) => setTimeout(r, 300)); for (const l of lk.split("\n")) fs.rmSync(l, { force: true }); } await s.start(big); for (const x of devs) x.connect(s); } }
      else await sync(d, "");
    }
  }
  const bad: string[] = [];
  const cc: string[] = []; for (let k = 0; k < 8; k++) for (const d of devs) { cc.push(s.git("log", "-1", "--format=%h %s", "main").trim()); if (!(await sync(d, "final")) && k >= 3) bad.push(`WEDGED ${ops.at(-1)}`); }
  if (new Set(cc.slice(-6)).size > 1) bad.push("PINGPONG " + JSON.stringify(cc.slice(-5)));
  // reachable history + LFS
  const g = join(s.dir, "data/repo.git"); const oids = execFileSync("sh", ["-c", `git --git-dir ${g} rev-list --objects --all | cut -c1-40 | git --git-dir ${g} cat-file --batch`], { maxBuffer: 1 << 29, encoding: "latin1" });
  const lfs = (fs.readdirSync(g + "/lfs/objects", { recursive: true }) as string[]).map((x) => join(g, "lfs/objects", x)).filter((x) => fs.statSync(x).isFile()).map((x) => fs.readFileSync(x, "latin1")).join("");
  const have = new Set((oids + lfs).match(/T\d+E/g)); const devhave = devs.map(toks);
  for (const [t, why] of must) if (!have.has(t)) bad.push(`${devhave.some((x) => x.has(t)) ? "only on a device" : "LOST"} ${t} ${why}`);
  const exp: Record<string, string> = {}; for (const l of s.git("ls-tree", "-r", "-z", "main").split("\0").filter(Boolean)) { const [m, q] = l.split("\t"); if (q === ".gitattributes") continue; let b = execFileSync("git", ["--git-dir", g, "cat-file", "blob", m.split(" ")[2]], { encoding: "latin1" }); const o = b.match(/oid sha256:(\w+)/)?.[1]; if (o) b = fs.readFileSync(join(g, "lfs/objects", o.slice(0, 2), o.slice(2, 4), o), "latin1"); exp[fold(q)] = b; }
  // A clash may stay unsolved, but only if some device names the file.
  const told = (k: string) => CLASH && [...said.values()].flat().some((p) => { const q = fold(p.slice(0, p.indexOf(": "))); return q === k || q.startsWith(k + "/") || k.startsWith(q + "/"); });
  for (const d of devs) { const mine: Record<string, string> = {}; for (const x of d.u.ls()) mine[fold(x)] = fs.readFileSync(join(d.a.root, x), "latin1");
    // A rename that can't be stored leaves the old name on the server.
    const stuck = CLASH && (said.get(d.name) ?? []).some((p) => { const q = fold(p.slice(0, p.indexOf(": "))); return q in mine && !(q in exp); });
    for (const k of new Set([...Object.keys(mine), ...Object.keys(exp)])) if (mine[k] !== exp[k] && !told(k) && !(stuck && mine[k] === undefined)) bad.push(`DIVERGED ${d.name} ${k}: ${mine[k] === undefined ? "missing here" : exp[k] === undefined ? "only here" : "stale/different " + JSON.stringify([mine[k], exp[k]])}`); }
  for (const [k, v] of Object.entries(exp)) { const m = v.match(/T\d+E/g) ?? []; if (new Set(m).size !== m.length && !v.includes("<<<<<<<")) bad.push(`DUPTEXT ${k}`); }
  const chk = (() => { try { return s.ctl("check"); } catch (e: any) { return "CHECK " + e.stderr; } })(); if (!chk.startsWith("OK")) bad.push(chk);
  const marks = (s.git("log", "--format=%b", "main").match(/^X /gm) ?? []).length;
  console.log(`RES seed ${seed} tokens ${must.size} marked ${marks} errs ${JSON.stringify([...errs])} BAD ${JSON.stringify(bad)}`);
  if (bad.length) { ops.push("SERVER TREE " + s.git("-c", "core.quotePath=false", "ls-tree", "-r", "main")); for (const d of devs) ops.push(d.name + " DISK " + JSON.stringify(d.u.ls()) + " STATE " + JSON.stringify(Object.fromEntries(Object.entries(d.store.state!.files).map(([k, v]) => [k, v.blob.slice(0, 7)])))); ops.push(s.git("-c", "core.quotePath=false", "log", "--name-status", "--format=--- %h %an%n%b", "main")); }
  s.stop(); for (const d of devs) fs.rmSync(d.a.root, { recursive: true, force: true });
  if (bad.length && process.env.OUT) fs.writeFileSync(`${process.env.OUT}/${CLASH ? "clash-" : OVER ? "over-" : ""}seed-${seed}.ops`, ops.join("\n") + "\n" + bad.join("\n"));
  expect(bad).toEqual([]);
});
}
