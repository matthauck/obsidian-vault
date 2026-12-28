// Regressions from the independent review, through the real adapter.
import { afterEach, beforeEach, expect, it } from "vitest";
import { Server } from "./helpers"; import { ObsDevice } from "./obsdev";
let s: Server; beforeEach(async () => { s = new Server(); await s.start(); }); afterEach(() => s.stop());
import { mkdirSync, writeFileSync } from "node:fs"; import { join } from "node:path";
const imp = (files: Record<string, string>) => { const d = join(s.dir, "imp"); for (const [p, t] of Object.entries(files)) { mkdirSync(join(d, p, ".."), { recursive: true }); writeFileSync(join(d, p), t); } return s.ctl("import", d); };
const tree = () => s.git("ls-tree", "-r", "-z", "--name-only", "main").split("\0").filter((x) => x && x !== ".gitattributes");
it("O1 NNBSP name on the server vs newer local file", async () => {
  imp({ "Call at 1.41\u202fPM.md": "old imported text\n" });
  const d = new ObsDevice("laptop", s); d.u.set("Call at 1.41\u202fPM.md", "NEWER local text\n");
  const r = await d.sync().catch((e) => String(e)); await d.sync().catch(() => {});
  console.log("O1", d.u.get("Call at 1.41 PM.md"), tree(), JSON.stringify(r)); 
  expect(s.git("log", "-p", "--all") + d.u.get("Call at 1.41 PM.md")).toContain("NEWER local text");
});
it("O2 NFD + NNBSP import settles on two devices", async () => {
  const f: Record<string, string> = { "Cafe\u0301.md": "c\n" }; for (let i = 0; i < 30; i++) f[`Shot ${i}\u202fPM.md`] = "same\n";
  imp(f); const a = new ObsDevice("laptop", s), b = new ObsDevice("iPhone", s); const errs: string[] = [];
  for (let i = 0; i < 4; i++) for (const d of [a, b]) await d.sync().catch((e) => errs.push(d.name + " " + e));
  console.log("O2 errors", errs.slice(0, 3), "files", a.u.ls().length, b.u.ls().length, tree().length, "commits", s.git("rev-list", "--count", "main")); expect(errs).toEqual([]);
});
it("O3 folder on one device, file on the other", async () => {
  const a = new ObsDevice("laptop", s), b = new ObsDevice("iPhone", s); a.u.set("n.md", "n\n"); await a.sync(); await b.sync();
  a.u.set("plans", "file\n"); await a.sync(); b.u.set("plans/x.md", "x\n"); b.u.set("other.md", "unrelated\n"); const e: string[] = [];
  for (let i = 0; i < 3; i++) await b.sync().catch((x) => e.push(String(x))); console.log("O3", e, tree()); expect(tree()).toContain("other.md");
});
it("O4 a long conflict copy name", async () => {
  const long = "x".repeat(225) + ".png"; const a = new ObsDevice("laptop", s), b = new ObsDevice("iPhone", s);
  a.u.set(long, "\0a"); await a.sync(); await b.sync(); a.u.set(long, "\0b"); await a.sync(); b.u.set(long, "\0c"); const e: string[] = [];
  await b.sync().catch((x) => e.push("iPhone " + String(x).slice(-60))); a.u.set("note.md", "hi\n"); b.u.set("note2.md", "hi\n");
  for (let i = 0; i < 3; i++) for (const d of [a, b]) await d.sync().catch((x) => e.push(d.name + " " + x.code + String(x).slice(0, 60)));
  console.log("O4", e, tree().map((x) => x.length > 60 ? x.length : x)); expect(tree()).toEqual(expect.arrayContaining(["note.md", "note2.md"]));
});
it("O5 case-only folder rename settles", async () => {
  const a = new ObsDevice("laptop", s), b = new ObsDevice("iPhone", s); a.u.set("projects/x.md", "x\n"); a.u.set("projects/y.md", "y\n"); await a.sync(); await b.sync();
  b.u.set("projects/.keep", ""); // something unsynced keeps the folder alive
  a.u.mv("projects", "Projects"); for (const f of ["x.md", "y.md"]) a.engine.noteRename(`projects/${f}`, `Projects/${f}`); await a.sync(); const c: string[] = [];
  for (let i = 0; i < 6; i++) { for (const d of [b, a]) await d.sync().catch((x) => c.push(d.name + String(x))); c.push(s.git("rev-list", "--count", "main").trim()); }
  console.log("O5 commit count per round", c, a.u.ls(), b.u.ls(), tree()); expect(c.at(-1)).toBe(c.at(-3)); expect(tree()).toContain("Projects/x.md");
});
