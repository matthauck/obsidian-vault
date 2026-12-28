// Regressions from the independent review, through the real adapter.
import { afterEach, beforeEach, expect, it } from "vitest";
import { chmodSync, truncateSync, mkdirSync } from "node:fs"; import { join } from "node:path";
import { Device, Server } from "./helpers"; import { ObsDevice } from "./obsdev";
let s: Server; beforeEach(async () => { s = new Server(); await s.start(); }); afterEach(() => s.stop());
const n = () => s.git("rev-list", "--count", "main").trim();
it("Q1 case-only folder rename when both folders hold something unsynced (.DS_Store, empty subfolder)", async () => {
  const a = new ObsDevice("laptop", s), b = new ObsDevice("iPhone", s); a.u.set("projects/x.md", "x\n"); a.u.set("projects/.DS_Store", "ds"); await a.sync(); await b.sync(); mkdirSync(join(b.a.root, "projects/empty"));
  a.u.mv("projects", "Projects"); const c: string[] = []; for (let i = 0; i < 12; i++) { await a.sync(); await b.sync(); c.push(n()); } console.log("Q1 commits after each quiet round:", c.join(" ")); expect(c.at(-1)).toBe(c.at(-2));
});
it("Q2 editor save lands between the check and our write", async () => {
  const [a, b] = [new Device("iPhone", s), new Device("laptop", s)]; a.fs.set("n.md", "one\n"); await a.sync(); await b.sync(); b.fs.set("n.md", "one\nmac\n"); await b.sync();
  const st = a.fs.stat.bind(a.fs); let k = 0; a.fs.stat = async (p) => { const r = await st(p); if (k++ === 0) a.fs.set("n.md", "one\nTYPED ON PHONE\n"); return r; };
  await a.sync(); a.fs.stat = st; await a.sync(); console.log("Q2", JSON.stringify(a.fs.get("n.md")), "in history", s.git("log", "-p", "--all").includes("TYPED")); expect(a.fs.get("n.md") + s.git("log", "-p", "--all")).toContain("TYPED ON PHONE");
});
it("Q3 a damaged note on the server is reported, holds up nothing else, and an edit repairs it", async () => {
  const a = new Device("iPhone", s); a.fs.set("n.md", "hello\n"); await a.sync(); const oid = s.git("rev-parse", "main:n.md").trim(); const f = join(s.dir, "data/repo.git/objects", oid.slice(0, 2), oid.slice(2)); chmodSync(f, 0o644); truncateSync(f, 0);
  const b = new Device("laptop", s); b.fs.set("mac.md", "m\n"); const r = await b.sync();
  expect(r.problems.join()).toContain("n.md"); expect(r.waiting).toBe(1); expect(s.git("show", "main:mac.md")).toBe("m\n");
  a.fs.set("n.md", "hello again\n"); await a.sync(); expect((await b.sync()).problems).toEqual([]); expect(b.fs.get("n.md")).toBe("hello again\n");
});
