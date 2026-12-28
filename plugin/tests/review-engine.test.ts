// Regressions from the independent review, engine and server.
// Each test asserts the SAFE behaviour; a failure is a reproduced finding.
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeFileSync, readdirSync, statSync, truncateSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { Device, Server, ignoreCase } from "./helpers";
let s: Server; beforeEach(async () => { s = new Server(); await s.start(); }); afterEach(() => s.stop());
const pair = async (files: Record<string, string | Uint8Array>) => {
  const a = new Device("iPhone", s), b = new Device("laptop", s);
  for (const [p, t] of Object.entries(files)) a.fs.set(p, t);
  await a.sync(); await b.sync(); return [a, b] as const;
};
const main = (p: string) => s.git("show", `main:${p}`);

it("E1 undo of an edit after a cut-off sync still receives the other device's version", async () => {
  const [a, b] = await pair({ "n.md": "one\ntwo\n" });
  b.fs.set("n.md", "one\ntwo\nIMPORTANT from mac\n"); await b.sync();
  a.fs.set("n.md", "one\ntwo\nx"); a.net.loseNext("push", "before");
  await expect(a.sync()).rejects.toThrow();
  a.fs.set("n.md", "one\ntwo\n"); // user deletes the stray character
  const r = []; for (let i = 0; i < 4; i++) r.push(await a.sync());
  console.log("E1 iPhone:", JSON.stringify(a.fs.get("n.md")), "server:", JSON.stringify(main("n.md")), "problems", r.at(-1)!.problems);
  expect(a.fs.get("n.md")).toBe(main("n.md"));
});
it("E1b typing+undo while a merge is returning", async () => {
  const [a, b] = await pair({ "n.md": "one\ntwo\nthree\n" });
  b.fs.set("n.md", "ONE\ntwo\nthree\n"); await b.sync();
  a.fs.set("n.md", "one\ntwo\nthree\nfour\n");
  // arrives between pull and push, so push merges:
  b.fs.set("n.md", "ONE mac\ntwo\nthree\n"); await b.sync();
  a.net.during("push", () => a.fs.set("n.md", "one\ntwo\nthree\nfour\nx"));
  await a.sync(); a.fs.set("n.md", "one\ntwo\nthree\nfour\n");
  for (let i = 0; i < 4; i++) await a.sync();
  console.log("E1b iPhone:", JSON.stringify(a.fs.get("n.md")), "server:", JSON.stringify(main("n.md")));
  expect(a.fs.get("n.md")).toBe(main("n.md"));
});
it("E2 killed after a download, before state is saved: no spurious conflict", async () => {
  const [a, b] = await pair({ "n.md": "todo: x\n", "z.md": "z\n" });
  b.fs.set("n.md", "todo: x and y\n"); b.fs.set("z.md", "z2\n"); await b.sync();
  a.fs.failAfterWrites = 1; await expect(a.sync()).rejects.toThrow("killed");
  a.connect(s); // relaunched
  b.fs.set("n.md", "todo: x and y and z\n"); await b.sync();
  const r = await a.sync();
  console.log("E2 marked:", r.marked, "server:", main("n.md"));
  expect(main("n.md")).not.toContain("<<<<<<<");
});
it("E2b same, then the note is deleted on the other device: it stays deleted", async () => {
  const [a, b] = await pair({ "n.md": "v1\n", "z.md": "z\n" });
  b.fs.set("n.md", "v2\n"); b.fs.set("z.md", "z2\n"); await b.sync();
  a.fs.failAfterWrites = 1; await expect(a.sync()).rejects.toThrow("killed"); a.connect(s);
  b.fs.del("n.md"); await b.sync(); await a.sync(); await b.sync();
  console.log("E2b mac after:", b.fs.get("n.md")); expect(b.fs.get("n.md")).toBeUndefined();
});
it("E3 save by the open editor between our write and our stat is not lost/reverted", async () => {
  const [a, b] = await pair({ "n.md": "one\ntwo\n" });
  b.fs.set("n.md", "one\ntwo\nmac line\n"); await b.sync();
  const w = a.fs.write.bind(a.fs);
  a.fs.write = async (p, d, e) => { await w(p, d, e); a.fs.set(p, "one\ntwo\nPHONE TYPING\n"); return (await a.fs.stat(p))!; };
  await a.sync(); a.fs.write = w; for (let i = 0; i < 3; i++) await a.sync();
  const pushed = s.git("log", "-p", "main").includes("PHONE TYPING");
  b.fs.set("n.md", "one\ntwo\nmac line\nmac 2\n"); await b.sync(); await a.sync();
  console.log("E3 pushed:", pushed, "iPhone now:", JSON.stringify(a.fs.get("n.md")), "in history:", s.git("log", "-p", "--all").includes("PHONE TYPING"));
  expect(s.git("log", "-p", "--all").includes("PHONE TYPING") || a.fs.get("n.md")!.includes("PHONE TYPING")).toBe(true);
});
it("E4 one corrupt attachment on the server doesn't stop other notes syncing", async () => {
  const [a, b] = await pair({ "n.md": "n\n" });
  a.fs.set("pic.png", new Uint8Array([1, 0, 2, 3])); await a.sync();
  const dir = join(s.dir, "data/repo.git/lfs/objects"); const f = (readdirSync(dir, { recursive: true }) as string[]).map((x) => join(dir, x)).find((x) => statSync(x).isFile())!;
  chmodSync(f, 0o644); truncateSync(f, 0);
  b.fs.set("urgent.md", "written on mac\n");
  let err = ""; for (let i = 0; i < 3; i++) await b.sync().catch((e) => (err = String(e)));
  console.log("E4 mac sync error:", err);
  // does re-uploading heal it?
  await a.engine.resetState(); await a.sync(); console.log("E4 object size after iPhone starts over:", statSync(f).size);
  expect(s.git("ls-tree", "-r", "--name-only", "main")).toContain("urgent.md");
});
it("E5 community-plugins.json: Vault Sync stays enabled after the first sync", async () => {
  const a = new Device("import", s);
  a.fs.set(".obsidian/community-plugins.json", '[\n  "dataview"\n]'); a.fs.set("n.md", "n\n"); await a.sync();
  const b = new Device("iPhone", s); b.fs.set(".obsidian/community-plugins.json", '["vaultsync"]\n');
  await b.sync(); console.log("E5 enabled list after sync:", b.fs.get(".obsidian/community-plugins.json"));
  expect(b.fs.get(".obsidian/community-plugins.json")).toContain("vaultsync");
});
it("E6 stuck position + server rollback doesn't undo newer notes", async () => {
  const [a, b] = await pair({ "n.md": "v1\n", "k.md": "k\n" }); ignoreCase(b.fs); b.connect(s);
  a.fs.set("Clash.md", "upper\n"); await a.sync();
  b.fs.set("clash.md", "lower\n"); let r = await b.sync(); console.log("E6 problems", r.problems);
  b.fs.set("n.md", "v2\n"); await b.sync(); 
  const snap = s.git("rev-parse", "main").trim();
  b.fs.set("n.md", "v3 newest\n"); b.fs.set("new.md", "written after the snapshot\n"); await b.sync();
  s.git("update-ref", "refs/heads/main", snap); // the server restored from a snapshot
  for (let i = 0; i < 3; i++) await b.sync();
  console.log("E6 mac n.md:", b.fs.get("n.md"), "server has new.md:", s.git("ls-tree", "-r", "--name-only", "main").includes("new.md"), b.log.slice(-2));
  expect(b.fs.get("n.md")).toContain("v3 newest"); // (with v2 as a conflict: neither is lost)
  expect(s.git("show", "main:new.md")).toBe("written after the snapshot\n");
});
it("E7 stale lock left by a killed git doesn't stop syncing for good", async () => {
  const [a] = await pair({ "n.md": "n\n" });
  writeFileSync(join(s.dir, "data/repo.git/refs/heads/main.lock"), "");
  await s.down("SIGKILL"); await s.start(); a.connect(s);
  a.fs.set("n.md", "n2\n"); let err = ""; for (let i = 0; i < 3; i++) await a.sync().catch((e) => (err = String(e)));
  console.log("E7", err.slice(0, 400)); expect(main("n.md")).toBe("n2\n");
});
it("E8 file vs folder of the same name keeps both on the server or says so", async () => {
  const [a, b] = await pair({ "n.md": "n\n" });
  a.fs.set("plans", "IMPORTANT extensionless file\n"); b.fs.set("plans/x.md", "x\n");
  await a.sync(); let e = ""; let r: any; try { r = await b.sync(); } catch (x) { e = String(x); }
  console.log("E8 tree:", s.git("ls-tree", "-r", "--name-only", "main").split("\n"), "problems", r?.problems, e);
  await a.sync(); console.log("E8 iPhone 'plans':", a.fs.get("plans"));
  expect(s.git("ls-tree", "-r", "--name-only", "main").split("\n")).toContain("plans");
});
it("E9 a name starting with ':' doesn't block pushes", async () => {
  const [a, b] = await pair({ ":todo.md": "l\n", "n.md": "n\n" });
  b.fs.set(":todo.md", "mac\n"); await b.sync();
  a.fs.set(":todo.md", "phone\n"); a.fs.set("n.md", "n2\n"); let err = ""; 
  a.net.fault = null; for (let i = 0; i < 2; i++) await a.sync().catch((e) => (err = String(e)));
  console.log("E9", err.slice(0, 300)); expect(main("n.md")).toBe("n2\n");
});
it("E10 rename chain + edits elsewhere", async () => {
  const [a, b] = await pair({ "a.md": "AAA\n1\n2\n3\n", "b.md": "BBB\n1\n2\n3\n" });
  a.engine.noteRename("a.md", "t.md"); a.engine.noteRename("b.md", "a.md"); a.engine.noteRename("t.md", "b.md");
  a.fs.move("a.md", "t.md"); a.fs.move("b.md", "a.md"); a.fs.move("t.md", "b.md");
  b.fs.set("a.md", "AAA\n1\n2\n3\nmac added\n"); await b.sync(); await a.sync(); await b.sync(); await a.sync();
  console.log("E10", main("a.md"), "----", main("b.md")); expect(main("a.md") + main("b.md")).not.toContain("<<<<<<<");
});
it("E11 long attachment name: a conflict copy can be created on every device", async () => {
  const long = "x".repeat(225) + ".png"; const [a, b] = await pair({ [long]: new Uint8Array([0, 1]) });
  a.fs.set(long, new Uint8Array([0, 2])); b.fs.set(long, new Uint8Array([0, 3])); await a.sync(); await b.sync();
  const n = Math.max(...s.git("ls-tree", "-r", "--name-only", "main").split("\n").map((x) => x.length)); console.log("E11 longest name", n); expect(n).toBeLessThanOrEqual(255);
});
