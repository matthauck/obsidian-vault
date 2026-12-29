// When notes were created and changed: carried along for sorting, through the
// real adapter on a real folder. Never a reason to lose or overwrite text.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Server } from "./helpers";
import { ObsDevice } from "./obsdev";

let s: Server, mac: ObsDevice, phone: ObsDevice;
beforeEach(async () => {
  s = new Server();
  await s.start();
  mac = new ObsDevice("laptop", s);
  phone = new ObsDevice("iPhone", s);
});
afterEach(() => {
  s.stop();
  for (const d of [mac, phone]) rmSync(d.a.root, { recursive: true, force: true });
});
const settle = async () => {
  for (let i = 0; i < 3; i++) for (const d of [mac, phone]) await d.sync();
};
const T = Date.UTC(2015, 0, 2, 3, 4, 5);
const setTime = (d: ObsDevice, p: string, ms: number) => utimesSync(join(d.a.root, p), ms / 1000, ms / 1000);
const time = (d: ObsDevice, p: string) => Math.round(statSync(join(d.a.root, p)).mtimeMs);
const stored = () => JSON.parse(readFileSync(join(s.dir, "data/state/dates.json"), "utf8"));

it("a file keeps its date on the other device, also after edits and renames", async () => {
  for (const [p, t] of [["a.md", "a\n"], ["F/pic.png", "\0pic"], [".obsidian/app.json", "{}\n"]]) {
    mac.u.set(p, t);
    setTime(mac, p, T);
  }
  await settle();
  for (const p of ["a.md", "F/pic.png", ".obsidian/app.json"]) expect(time(phone, p)).toBe(T);
  phone.u.set("a.md", "a\nmore\n");
  setTime(phone, "a.md", T + 60_000);
  await settle();
  expect(mac.u.get("a.md")).toBe("a\nmore\n");
  expect(time(mac, "a.md")).toBe(T + 60_000);
  mac.u.mv("a.md", "b.md");
  mac.engine.noteRename("a.md", "b.md");
  await settle();
  expect(time(phone, "b.md")).toBe(T + 60_000);
  expect(stored()["b.md"].ctime).toBeLessThanOrEqual(T);
  expect(stored()["a.md"]).toBeUndefined();
});

it("a new version never gets the very date the old one had, or Obsidian wouldn't see it", async () => {
  mac.u.set("a.md", "one\n");
  setTime(mac, "a.md", T);
  await settle();
  mac.u.set("a.md", "two\n"); // same size, and a tool put the date back
  setTime(mac, "a.md", T);
  mac.engine.noteRename("a.md", "a.md"); // (makes the engine read it again)
  await settle();
  expect(phone.u.get("a.md")).toBe("two\n");
  expect(Math.abs(time(phone, "a.md") - T)).toBeGreaterThanOrEqual(1000);
});

it("a merged note is as new as the merge, and a date in the future is not believed", async () => {
  mac.u.set("a.md", "1\n2\n3\n4\n5\n");
  mac.u.set("b.md", "b\n");
  setTime(mac, "a.md", T);
  setTime(mac, "b.md", Date.now() + 1e10);
  await settle();
  expect(time(phone, "b.md")).toBeLessThanOrEqual(Date.now());
  const before = Date.now();
  mac.u.set("a.md", "1 mac\n2\n3\n4\n5\n");
  phone.u.set("a.md", "1\n2\n3\n4\n5 phone\n");
  await settle();
  for (const d of [mac, phone]) expect(d.u.get("a.md")).toBe("1 mac\n2\n3\n4\n5 phone\n");
  expect(stored()["a.md"].mtime).toBeGreaterThanOrEqual(before);
  expect(stored()["a.md"].ctime).toBeLessThanOrEqual(T);
});

it("where dates can't be set, the content still arrives, without a complaint", async () => {
  phone.a.hooks.datesFail = true;
  mac.u.set("a.md", "one\n");
  mac.u.set("p.png", "\0one");
  setTime(mac, "a.md", T);
  await mac.sync();
  expect((await phone.sync()).problems).toEqual([]);
  mac.u.set("a.md", "two!\n");
  mac.u.set("p.png", "\0two!");
  await mac.sync();
  const r = await phone.sync();
  expect(r.problems).toEqual([]);
  expect(phone.u.get("a.md")).toBe("two!\n");
  expect(phone.u.get("p.png")).toBe("\0two!");
  expect((await phone.sync()).pushed).toEqual([]);
});

it("lost or damaged dates on the server stop nothing, and come back from a device", async () => {
  mac.u.set("a.md", "a\n");
  mac.u.set("b.md", "b\n");
  setTime(mac, "a.md", T);
  await settle();
  const file = join(s.dir, "data/state/dates.json");
  writeFileSync(file, "{ damaged");
  mac.u.set("b.md", "b2\n");
  await settle();
  expect(phone.u.get("b.md")).toBe("b2\n");
  expect(stored()["a.md"]).toBeUndefined();
  // As after a restore from the mirror: the devices start over.
  await mac.engine.resetState();
  await mac.sync();
  expect(stored()["a.md"].mtime).toBe(T);
  const ipad = new ObsDevice("iPad", s);
  await ipad.sync();
  expect(time(ipad, "a.md")).toBe(T);
  rmSync(ipad.a.root, { recursive: true });
});

it("a save by the editor just before a dated download is kept, with its own date", async () => {
  mac.u.set("a.md", "1\n2\n3\n4\n5\n");
  await settle();
  mac.u.set("a.md", "1 mac\n2\n3\n4\n5\n");
  setTime(mac, "a.md", T);
  await mac.sync();
  const before = Date.now() - 1000;
  phone.a.hooks.beforeProcess = () => {
    phone.a.hooks.beforeProcess = undefined;
    phone.u.set("a.md", "1\n2\n3\n4\n5 typed\n");
  };
  await phone.sync();
  expect(time(phone, "a.md")).toBeGreaterThan(before);
  await settle();
  for (const d of [mac, phone]) expect(d.u.get("a.md")).toBe("1 mac\n2\n3\n4\n5 typed\n");
});

it("import takes the dates of the files, or of a list made on the Mac", async () => {
  const src = join(s.dir, "src");
  mkdirSync(join(src, "d"), { recursive: true });
  for (const p of ["n.md", "d/shot 1\u202fPM.png"]) {
    writeFileSync(join(src, p), "x" + p);
    utimesSync(join(src, p), T / 1000, T / 1000);
  }
  s.ctl("import", src);
  await phone.sync();
  expect(phone.u.ls()).toEqual(["d/shot 1 PM.png", "n.md"]);
  for (const p of phone.u.ls()) expect(time(phone, p)).toBe(T);

  const list = join(s.dir, "dates.tsv");
  const C = Date.UTC(2010, 0, 1);
  writeFileSync(list, `${C / 1000}\t${T / 1000 + 5}\t./n.md\n${C / 1000}\t${T / 1000}\t./d/shot 1\u202fPM.png\n`);
  const two = new Server();
  two.ctl("import", src, "--dates", list);
  const d = JSON.parse(readFileSync(join(two.dir, "data/state/dates.json"), "utf8"));
  expect(d["n.md"]).toMatchObject({ mtime: T + 5000, ctime: C });
  expect(d["d/shot 1 PM.png"]).toMatchObject({ mtime: T, ctime: C });
  // Exported again with the dates.
  two.ctl("export", join(two.dir, "out"));
  expect(Math.round(statSync(join(two.dir, "out/n.md")).mtimeMs)).toBe(T + 5000);
  two.stop();
  // A list that lacks a file is refused before anything is imported.
  writeFileSync(list, `${C / 1000}\t${T / 1000}\t./n.md\n`);
  const three = new Server();
  expect(() => three.ctl("import", src, "--dates", list)).toThrow(/not in the list of dates/);
  three.stop();
});

it.runIf(process.platform === "darwin")("the list made on the Mac is what import reads", () => {
  mac.u.set("d/a b.md", "x");
  setTime(mac, "d/a b.md", T);
  const out = execFileSync(resolve(import.meta.dirname, "../../scripts/list-dates.sh"), [mac.a.root], { encoding: "utf8" });
  expect(out).toMatch(/^[\d.]+\t[\d.]+\t\.\/d\/a b\.md\n$/);
  expect(out.split("\t").slice(0, 2).map(Number)).toEqual([T / 1000, T / 1000]);
});

it("a file moved over another of equal size and date, outside Obsidian, is noticed", async () => {
  const content = { "a.md": "AAAA\n", "b.md": "BBBB\n", "c.md": "CCCC\n" };
  for (const [p, t] of Object.entries(content)) {
    mac.u.set(p, t);
    setTime(mac, p, T);
  }
  await settle();
  const at = (p: string) => join(mac.a.root, p);
  rmSync(at("a.md"));
  renameSync(at("b.md"), at("a.md"));
  await settle();
  expect(phone.u.ls()).toEqual(["a.md", "c.md"]);
  expect(phone.u.get("a.md")).toBe("BBBB\n");
  // Two that swapped names.
  renameSync(at("a.md"), at("x"));
  renameSync(at("c.md"), at("a.md"));
  renameSync(at("x"), at("c.md"));
  await settle();
  for (const d of [mac, phone]) expect([d.u.get("a.md"), d.u.get("c.md")]).toEqual(["CCCC\n", "BBBB\n"]);
});

it("where dates can't be set, an open editor still gets the new text", async () => {
  mac.u.set("a.md", "one\n");
  mac.u.set("p.png", "\xff");
  await settle();
  const { vault } = phone.a.app;
  const file = vault.getAbstractFileByPath("a.md") as never;
  expect(await vault.cachedRead(file)).toBe("one\n");
  const shown: Promise<string>[] = [];
  phone.a.listeners.push((f) => shown.push(vault.cachedRead(f)));
  phone.a.hooks.datesFail = true;
  mac.u.set("a.md", "two!\n");
  await mac.sync();
  await phone.sync();
  expect(await shown.at(-1)).toBe("two!\n");
});

it("also when the moved file had only just arrived, or been renamed", async () => {
  mac.u.set("a.md", "AAAA\n");
  setTime(mac, "a.md", T);
  await settle();
  phone.u.set("b.md", "BBBB\n");
  setTime(phone, "b.md", T);
  await phone.sync();
  await mac.sync();
  const at = (p: string) => join(mac.a.root, p);
  renameSync(at("b.md"), at("a.md"));
  await settle();
  expect(phone.u.ls()).toEqual(["a.md"]);
  expect(phone.u.get("a.md")).toBe("BBBB\n");

  mac.u.set("c.md", "CCCC\n");
  setTime(mac, "c.md", T);
  await settle();
  mac.u.mv("c.md", "d.md");
  mac.engine.noteRename("c.md", "d.md");
  renameSync(at("d.md"), at("a.md"));
  await settle();
  expect(phone.u.ls()).toEqual(["a.md"]);
  expect(phone.u.get("a.md")).toBe("CCCC\n");
});

it("copies of one file aren't read again at every sync", async () => {
  for (const p of ["v.mov", "v copy.mov", "w.mov"]) {
    mac.u.set(p, p === "w.mov" ? "\0other" : "\0video");
    setTime(mac, p, p === "w.mov" ? T + 5000 : T);
  }
  await settle();
  const { vault } = mac.a.app;
  const read = vault.readBinary;
  let reads = 0;
  vault.readBinary = (f) => (reads++, read(f));
  await mac.sync();
  expect(reads).toBe(0);
});

it("a full disk halfway a download doesn't put a torn note in the open editor", async () => {
  const old = Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join("");
  mac.u.set("a.md", old);
  await settle();
  const { vault } = phone.a.app;
  const { adapter } = vault;
  let editor = await vault.cachedRead(vault.getAbstractFileByPath("a.md") as never);
  phone.a.listeners.push((f) => { editor = readFileSync(join(phone.a.root, f.path), "utf8"); });
  mac.u.set("a.md", old.replace("line 3\n", "line 3 edited on the mac\n"));
  await mac.sync();
  const real = adapter.process;
  adapter.process = async (p, fn, o) => {
    const now = readFileSync(join(phone.a.root, p), "utf8");
    const next = fn(now);
    if (next === now) return now;
    writeFileSync(join(phone.a.root, p), next.slice(0, 150));
    throw new Error("ENOSPC: no space left on device, write");
  };
  expect((await phone.sync()).problems.join()).toMatch(/ENOSPC/);
  adapter.process = real;
  expect(editor).toBe(old);
  phone.u.set("a.md", editor + "typed\n");
  await settle();
  for (const d of [mac, phone]) expect(d.u.get("a.md")).toBe(old.replace("line 3\n", "line 3 edited on the mac\n") + "typed\n");
});

it("another file that takes the place, size and date of one moved away is sent", async () => {
  mac.u.set("a.md", "AAAA\n");
  mac.engine.noteRename("x", "a.md");
  setTime(mac, "a.md", T);
  await mac.sync();
  mac.u.mv("a.md", "b.md");
  await mac.sync();
  mac.u.set("a.md", "CCCC\n");
  setTime(mac, "a.md", T);
  await settle();
  expect(phone.u.get("a.md")).toBe("CCCC\n");
  expect(phone.u.get("b.md")).toBe("AAAA\n");
});

it("a new file moved over another before it was ever sent is noticed", async () => {
  mac.u.set("a.md", "AAAA\n");
  setTime(mac, "a.md", T);
  await settle();
  mac.u.set("b.md", "BBBB\n");
  setTime(mac, "b.md", T);
  mac.net.loseNext("missing", "before"); // the sync has seen it, but can't send it
  await expect(mac.sync()).rejects.toThrow();
  renameSync(join(mac.a.root, "b.md"), join(mac.a.root, "a.md"));
  await settle();
  expect(phone.u.ls()).toEqual(["a.md"]);
  expect(phone.u.get("a.md")).toBe("BBBB\n");
});

it("a file replaced by one of equal size and date before it was sent isn't stuck", async () => {
  mac.u.set("a.md", "AAAA\n");
  setTime(mac, "a.md", T);
  mac.net.loseNext("missing", "before");
  await expect(mac.sync()).rejects.toThrow();
  mac.u.set("a.md", "BBBB\n");
  setTime(mac, "a.md", T);
  await settle();
  expect(phone.u.get("a.md")).toBe("BBBB\n");
});

it("a file moved over one that can't be read at first is noticed later", async () => {
  mac.u.set("a.md", "AAAA\n");
  setTime(mac, "a.md", T);
  await settle();
  mac.u.set("b.md", "BBBB\n");
  setTime(mac, "b.md", T);
  mac.net.loseNext("missing", "before");
  await expect(mac.sync()).rejects.toThrow();
  renameSync(join(mac.a.root, "b.md"), join(mac.a.root, "a.md"));
  const { vault } = mac.a.app;
  const { readBinary } = vault;
  vault.readBinary = async (f) => {
    if (f.path === "a.md") throw new Error("EACCES");
    return readBinary(f);
  };
  expect((await mac.sync()).problems.join()).toMatch(/can't be read/);
  vault.readBinary = readBinary;
  await settle();
  expect(phone.u.get("a.md")).toBe("BBBB\n");
});
