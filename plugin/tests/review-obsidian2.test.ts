// Regressions from the independent review, through the real adapter.
import { afterEach, beforeEach, expect, it } from "vitest";
import { Server } from "./helpers"; import { ObsDevice } from "./obsdev";
let s: Server; beforeEach(async () => { s = new Server(); await s.start(); }); afterEach(() => s.stop());
import { mkdirSync, writeFileSync } from "node:fs"; import { join } from "node:path";
const imp = (files: Record<string, string>) => { const d = join(s.dir, "imp"); for (const [p, t] of Object.entries(files)) { mkdirSync(join(d, p, ".."), { recursive: true }); writeFileSync(join(d, p), t); } return s.ctl("import", d); };
const tree = () => s.git("ls-tree", "-r", "-z", "--name-only", "main").split("\0").filter((x) => x && x !== ".gitattributes");
it("P1 NNBSP: distinct files settle (new empty vault, as documented)", async () => {
  const f: Record<string, string> = { "Cafe\u0301.md": "c\n" }; for (let i = 0; i < 30; i++) f[`Shot ${i}\u202fPM.md`] = `n ${i}\n`;
  imp(f); const a = new ObsDevice("laptop", s), b = new ObsDevice("iPhone", s); const errs: string[] = [];
  for (let i = 0; i < 4; i++) for (const d of [a, b]) await d.sync().catch((e) => errs.push(d.name + " " + e));
  console.log("P1", JSON.stringify([errs.slice(0, 3), a.u.ls().length, b.u.ls().length, tree().length, tree().filter((x) => /\u202f/.test(x)).length])); expect(errs).toEqual([]); expect(tree().length).toBe(31);
});
it("P2 NNBSP: server holds the raw name; device has a newer edit under the normalized one", async () => {
  imp({ "Call at 1.41\u202fPM.md": "old imported text\n" });
  const d = new ObsDevice("laptop", s); d.u.set("Call at 1.41 PM.md", "NEWER local text\n");
  const e: string[] = []; for (let i = 0; i < 2; i++) await d.sync().catch((x) => e.push(String(x)));
  const hist = s.git("log", "-p", "--all").includes("NEWER local text");
  console.log("P2", JSON.stringify([d.u.get("Call at 1.41 PM.md"), tree(), e, "in history", hist])); expect(hist).toBe(true);
});
it("P3 documented restore to a point before the names were normalized", async () => {
  imp({ "Call at 1.41\u202fPM.md": "v1\n" }); const snap = s.git("rev-parse", "main").trim();
  const d = new ObsDevice("laptop", s); await d.sync(); await d.sync();
  d.u.set("Call at 1.41 PM.md", "v2, a week of edits\n"); await d.sync();
  s.git("update-ref", "refs/heads/main", snap); s.git("reflog", "expire", "--expire=now", "--all");
  for (let i = 0; i < 3; i++) await d.sync().catch((x) => console.log("P3 err", String(x)));
  console.log("P3", JSON.stringify([d.u.get("Call at 1.41 PM.md"), tree(), "on main or device?", s.git("log", "-p", "main").includes("a week of edits")]));
  expect(d.u.get("Call at 1.41 PM.md") + s.git("log", "-p", "main")).toContain("a week of edits");
});
it("P4 folder with a trailing/leading odd space or dot-names", async () => {
  const a = new ObsDevice("laptop", s), b = new ObsDevice("iPhone", s); a.u.set("dir /n .md", "x\n"); a.u.set("a\u00a0b/n.md", "y\n"); const e: string[] = [];
  for (let i = 0; i < 3; i++) for (const d of [a, b]) await d.sync().catch((x) => e.push(d.name + x)); console.log("P4", JSON.stringify([e, tree(), a.u.ls(), b.u.ls()])); expect(e).toEqual([]);
});
