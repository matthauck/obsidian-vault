// More regressions from the independent review, engine and server.
import { afterEach, beforeEach, expect, it } from "vitest";
import { OfflineError } from "../src/core/http";
import { Device, Server, ignoreCase } from "./helpers";
let s: Server; beforeEach(async () => { s = new Server(); await s.start(); }); afterEach(() => s.stop());
const pair = async (files: Record<string, string | Uint8Array>) => { const a = new Device("iPhone", s), b = new Device("laptop", s); for (const [p, t] of Object.entries(files)) a.fs.set(p, t); await a.sync(); await b.sync(); return [a, b] as const; };
const main = (p: string) => s.git("show", `main:${p}`); const tree = () => s.git("ls-tree", "-r", "--name-only", "main").split("\n").filter((x) => x && x !== ".gitattributes");
const dropAfterFirstDownload = (d: Device) => { let n = 0; d.net.fault = (c, w) => { if (c === "downloadBlob" && w === "before" && n++ === 1) { d.net.fault = null; throw new OfflineError("connection lost"); } }; };
it("N1 connection drops mid-pull, then the note is deleted elsewhere: it goes away here too", async () => {
  const [a, b] = await pair({ "k.md": "k\n" }); b.fs.set("draft.md", "draft\n"); b.fs.set("other.md", "o\n"); await b.sync();
  dropAfterFirstDownload(a); await expect(a.sync()).rejects.toThrow(); 
  b.fs.del("draft.md"); await b.sync(); let r; for (let i = 0; i < 5; i++) r = await a.sync();
  console.log("N1 iPhone:", [...a.fs.files.keys()], "server:", tree(), "problems", r!.problems); expect([...a.fs.files.keys()].sort()).toEqual(tree());
});
it("N2 same, but the note is changed back elsewhere", async () => {
  const [a, b] = await pair({ "n.md": "original\n", "o.md": "o\n" }); b.fs.set("n.md", "oops, wrong text\n"); b.fs.set("o.md", "o2\n"); await b.sync();
  dropAfterFirstDownload(a); await expect(a.sync()).rejects.toThrow(); b.fs.set("n.md", "original\n"); await b.sync(); for (let i = 0; i < 5; i++) await a.sync();
  console.log("N2 iPhone:", a.fs.get("n.md"), "server:", main("n.md")); expect(a.fs.get("n.md")).toBe(main("n.md"));
});
it("N3 while one name clash is unresolved, other deletes still arrive", async () => {
  const [a, b] = await pair({ "k.md": "k\n" }); ignoreCase(b.fs); b.fs.set("clash.md", "l\n"); a.fs.set("Clash.md", "u\n"); await a.sync(); await b.sync();
  a.fs.set("new.md", "n\n"); await a.sync(); await b.sync(); a.fs.del("new.md"); await a.sync(); for (let i = 0; i < 3; i++) await b.sync();
  console.log("N3 mac:", [...b.fs.files.keys()], "server", tree()); expect([...b.fs.files.keys()]).not.toContain("new.md");
});
it("N4 attachment renamed across the LFS boundary while changed elsewhere keeps its bytes", async () => {
  const [a, b] = await pair({ "scan.pdf": new Uint8Array([0, 1, 1, 1]) }); b.fs.set("scan.pdf", new Uint8Array([0, 2, 2, 2])); await b.sync();
  a.engine.noteRename("scan.pdf", "scan.pdf.bak"); a.fs.move("scan.pdf", "scan.pdf.bak"); await a.sync(); await b.sync();
  console.log("N4 iPhone:", JSON.stringify(a.fs.get("scan.pdf.bak"))); expect(a.fs.get("scan.pdf.bak")).not.toContain("git-lfs");
});
it("N5 a delete arriving while the note is briefly edited, then undone", async () => {
  const [a, b] = await pair({ "n.md": "n\n" }); b.fs.del("n.md"); await b.sync(); a.fs.set("n.md", "nx\n"); a.net.loseNext("push", "before"); await expect(a.sync()).rejects.toThrow(); a.fs.set("n.md", "n\n"); for (let i = 0; i < 4; i++) await a.sync();
  console.log("N5 iPhone", [...a.fs.files.keys()], "server", tree()); expect([...a.fs.files.keys()].sort()).toEqual(tree());
});
it("N6 reject of a rename+delete push / start over keep text", async () => {
  const f: Record<string, string> = {}; for (let i = 0; i < 40; i++) f[`d/${i}.md`] = `T${i}\n`; const [a, b] = await pair(f);
  for (let i = 0; i < 25; i++) a.fs.del(`d/${i}.md`); a.fs.set("d/30.md", "T30\nedit in the quarantined push\n"); a.fs.set("new.md", "brand new\n");
  await expect(a.sync()).rejects.toThrow(); a.fs.set("d/31.md", "T31\nedited while stopped\n"); await expect(a.sync()).rejects.toThrow();
  s.ctl("quarantine", "reject", s.ctl("quarantine", "list").split(/\s+/)[0]); await a.sync(); await b.sync();
  expect(b.fs.get("d/30.md")).toContain("quarantined push"); expect(b.fs.get("d/31.md")).toContain("while stopped"); expect(b.fs.get("new.md")).toBe("brand new\n"); expect(a.fs.files.size).toBe(41); expect(s.git("log", "--format=%b", "main")).not.toMatch(/^[XC] /m);
});
it("N7 resume without a decision, then accept both", async () => {
  const f: Record<string, string> = {}; for (let i = 0; i < 40; i++) f[`${i}.md`] = `T${i}\n`; const [a, b] = await pair(f); for (let i = 0; i < 25; i++) a.fs.del(`${i}.md`);
  await expect(a.sync()).rejects.toThrow(); s.ctl("resume", "iPhone"); a.fs.set("39.md", "T39\nmore\n"); await new Promise((r) => setTimeout(r, 1100)); await expect(a.sync()).rejects.toThrow();
  for (const l of s.ctl("quarantine", "list").trim().split("\n")) s.ctl("quarantine", "accept", l.split(/\s+/)[0]); await a.sync(); await b.sync(); expect(b.fs.files.size).toBe(15); expect(b.fs.get("39.md")).toBe("T39\nmore\n"); expect(tree().length).toBe(15);
});
it("N8 device removed and re-added keeps syncing", async () => {
  const [a, b] = await pair({ "n.md": "1\n" }); a.fs.set("n.md", "1\n2\n"); a.net.loseNext("push", "after"); await expect(a.sync()).rejects.toThrow();
  s.ctl("device", "remove", "iPhone"); (a as any).token = s.addDevice("iPhone"); a.connect(s); await a.sync(); await b.sync(); expect(b.fs.get("n.md")).toBe("1\n2\n");
});
it("N9 settings clash: a third device ends up the same", async () => { const [a, b] = await pair({ ".obsidian/app.json": '{"a":1}' }); a.fs.set(".obsidian/app.json", '{"a":2}'); b.fs.set(".obsidian/app.json", '{"a":3}'); await a.sync(); await b.sync(); await a.sync(); expect(a.fs.snapshot()).toEqual(b.fs.snapshot()); });
