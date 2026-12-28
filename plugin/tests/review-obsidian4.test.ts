// Regressions from the independent review, through the real adapter.
import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs"; import { join } from "node:path";
import { Server } from "./helpers"; import { ObsDevice } from "./obsdev";
let s: Server; beforeEach(async () => { s = new Server(); await s.start(); }); afterEach(() => s.stop());
const t = () => s.git("ls-tree", "-r", "--name-only", "main").split("\n").slice(1, -1).join(","); const n = () => s.git("rev-list", "--count", "main").trim();
it("R1 case-only folder rename, both folders kept alive", async () => {
  const a = new ObsDevice("laptop", s), b = new ObsDevice("iPhone", s); a.u.set("projects/x.md", "x\n"); a.u.set("projects/y.md", "y\n"); await a.sync(); await b.sync(); writeFileSync(join(a.a.root, "projects/.DS_Store"), "d"); mkdirSync(join(b.a.root, "projects/empty"));
  a.u.mv("projects", "Projects"); const c: string[] = []; for (let i = 0; i < 10; i++) { await a.sync(); await b.sync(); c.push(n() + ":" + t()); } console.log("R1", c.join(" | ")); expect(c.at(-1)).toBe(c.at(-2));
});
it("R2 both devices make the same folder with different case while offline", async () => {
  const a = new ObsDevice("laptop", s), b = new ObsDevice("iPhone", s); a.u.set("Trips/a.md", "a\n"); a.u.set("Trips/.DS_Store", "d"); b.u.set("trips/b.md", "b\n"); mkdirSync(join(b.a.root, "trips/e"));
  const c: string[] = []; const pr = new Set<string>(); for (let i = 0; i < 10; i++) { for (const d of [a, b]) (await d.sync()).problems.forEach((x) => pr.add(d.name + " " + x)); c.push(n() + ":" + t()); } console.log("R2", c.join(" | "), [...pr]); expect(c.at(-1)).toBe(c.at(-2));
});
