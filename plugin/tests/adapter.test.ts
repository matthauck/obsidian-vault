// The engine through the real Obsidian adapter: saves by an open editor,
// unreadable files, a big download cut off, and things in the way.
import { chmodSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
const onServer = (p: string) => s.git("cat-file", "blob", `main:${p}`);

it("a save by the editor just before a download is written is kept", async () => {
  mac.u.set("a.md", "1\n2\n3\n4\n5\n");
  await settle();
  mac.u.set("a.md", "1 mac\n2\n3\n4\n5\n");
  await mac.sync();
  let once = true;
  phone.a.hooks.beforeProcess = () => {
    if (once) phone.u.set("a.md", "1\n2\n3\n4\n5 typed\n");
    once = false;
  };
  await phone.sync();
  expect(once).toBe(false);
  expect(phone.u.get("a.md")).toContain("5 typed");
  phone.a.hooks.beforeProcess = undefined;
  await settle();
  for (const d of [mac, phone]) expect(d.u.get("a.md")).toBe("1 mac\n2\n3\n4\n5 typed\n");
});

it("a file that can't be read is reported, not deleted elsewhere", async () => {
  mac.u.set("a.md", "text\n");
  mac.u.set("b.md", "text b\n");
  await settle();
  writeFileSync(join(mac.a.root, "a.md"), "edited\n");
  chmodSync(join(mac.a.root, "a.md"), 0);
  mac.u.set("b.md", "text b2\n");
  const r = await mac.sync();
  expect(r.problems.join()).toContain("a.md: ");
  expect(onServer("a.md")).toBe("text\n");
  expect(onServer("b.md")).toBe("text b2\n");
  chmodSync(join(mac.a.root, "a.md"), 0o600);
  await settle();
  expect(onServer("a.md")).toBe("edited\n");
});

it("a big download that was cut off is finished, not sent back as an edit", async () => {
  const big = Buffer.alloc(6 * 1024 * 1024, "vault sync ");
  writeFileSync(join(mac.a.root, "film.mov"), big);
  await mac.sync();
  phone.a.hooks.afterWrite = undefined;
  // The first piece was written when the phone killed the app.
  const write = phone.a.app.vault.createBinary;
  phone.a.app.vault.createBinary = async (p: string, d: ArrayBuffer) => {
    writeFileSync(join(phone.a.root, p), Buffer.from(d).subarray(0, 1024 * 1024));
    phone.store.dead = true;
    throw new Error("killed");
  };
  await phone.sync().catch(() => {});
  phone.a.app.vault.createBinary = write;
  phone.connect(s);
  await settle();
  expect(phone.u.ls()).toEqual(["film.mov"]);
  expect(readFileSync(join(phone.a.root, "film.mov")).equals(big)).toBe(true);
  expect(readFileSync(join(mac.a.root, "film.mov")).equals(big)).toBe(true);
});

it("a folder in the way of a file is reported, and the rest syncs", async () => {
  mkdirSync(join(phone.a.root, "a.md"));
  mac.u.set("a.md", "a\n");
  mac.u.set("b.md", "b\n");
  await mac.sync();
  const r = await phone.sync();
  expect(r.problems.join()).toContain("a.md: something else with this name");
  expect(r.waiting).toBe(1);
  expect(phone.u.get("b.md")).toBe("b\n");
  rmSync(join(phone.a.root, "a.md"), { recursive: true });
  expect((await phone.sync()).problems).toEqual([]);
  expect(phone.u.get("a.md")).toBe("a\n");
});

it("killed after a download, then edited before the next sync: no text twice", async () => {
  mac.u.set("log.md", "base\n");
  await settle();
  mac.u.set("log.md", "base\nfrom mac\n");
  await mac.sync();
  phone.killAfterWrite(0);
  await phone.sync().catch(() => {});
  expect(phone.u.get("log.md")).toBe("base\nfrom mac\n");
  phone.connect(s);
  phone.u.set("log.md", "base\nfrom mac\nfrom phone\n");
  mac.u.set("log.md", "base\nfrom mac\nmac again\n");
  await settle();
  for (const d of [mac, phone]) expect(d.u.get("log.md")).toBe("base\nfrom mac\nmac again\nfrom phone\n");
});

it("an open editor saving its old text over a download doesn't undo the other device", async () => {
  const text = (mac: string, phone: string) => `1${mac}\n2\n3\n4\n5${phone}\n`;
  mac.u.set("a.md", text("", ""));
  await settle();
  mac.u.set("a.md", text(" mac", ""));
  await mac.sync();
  // The autosave comes right after the download was written, before the
  // editor has seen it.
  phone.a.hooks.afterWrite = (p) => {
    if (p === "a.md") phone.u.set("a.md", text("", " typed"));
  };
  await phone.sync();
  phone.a.hooks.afterWrite = undefined;
  await settle();
  for (const d of [mac, phone]) expect(d.u.get("a.md")).toBe(text(" mac", " typed"));
});

it("later on, taking out what the other device wrote is a normal edit", async () => {
  mac.u.set("a.md", "1\n");
  await settle();
  mac.u.set("a.md", "1\nunwanted\n");
  await mac.sync();
  await phone.sync();
  await new Promise((r) => setTimeout(r, 4100));
  await phone.sync();
  phone.u.set("a.md", "1\n");
  await settle();
  for (const d of [mac, phone]) expect(d.u.get("a.md")).toBe("1\n");
});

it("a note that was only half written when the app died is not a cut", async () => {
  const lines = Array.from({ length: 30_000 }, (_, i) => `line ${i} of a long log`);
  mac.u.set("log.md", lines.join("\n"));
  await settle();
  lines[3] = "changed on the Mac";
  mac.u.set("log.md", lines.join("\n"));
  await mac.sync();
  phone.killAfterWrite(0);
  await phone.sync().catch(() => {});
  writeFileSync(join(phone.a.root, "log.md"), lines.join("\n").slice(0, 512 * 1024));
  phone.connect(s);
  await settle();
  for (const d of [mac, phone]) expect(d.u.get("log.md")).toBe(lines.join("\n"));
});

it("two devices typing on in the same unfinished line get a conflict, not a mix", async () => {
  mac.u.set("a.md", "- pay 1");
  await settle();
  mac.u.set("a.md", "- pay 15 to Bob");
  phone.u.set("a.md", "- pay 120 to Ann");
  await settle();
  for (const d of [mac, phone]) for (const t of ["- pay 15 to Bob", "- pay 120 to Ann", "<<<<<<<"]) expect(d.u.get("a.md")).toContain(t);
});

it("a name git won't store is reported", async () => {
  mac.u.set("GIT~1/a.md", "a\n");
  mac.u.set("ok.md", "ok\n");
  const r = await mac.sync();
  expect(r.problems.join()).toContain("GIT~1/a.md: git keeps this name");
  expect(r.pushed).toEqual(["ok.md"]);
});

it("a sync that was ended writes nothing more", async () => {
  mac.u.set("a.md", "a\n");
  await mac.sync();
  const run = phone.sync();
  phone.engine.stop();
  await expect(run).rejects.toThrow("ended");
  expect(phone.u.ls()).toEqual([]);
  phone.connect(s);
  await phone.sync();
  expect(phone.u.get("a.md")).toBe("a\n");
});

it("an open editor putting back the old text, with nothing typed, gets the new one again", async () => {
  mac.u.set("a.md", "old\nrest\n");
  mac.u.set("b.json", '{\n  "size": 14,\n  "spell": true\n}\n');
  await settle();
  mac.u.set("a.md", "new\nrest\n");
  mac.u.set("b.json", '{\n  "size": 18,\n  "spell": true\n}\n');
  await mac.sync();
  phone.a.hooks.afterWrite = (p) => {
    if (p === "a.md") phone.u.set("a.md", "old\nrest\n");
    if (p === "b.json") phone.u.set("b.json", '{\n  "size": 16,\n  "spell": true\n}\n');
  };
  await phone.sync();
  phone.a.hooks.afterWrite = undefined;
  await settle();
  for (const d of [mac, phone]) {
    expect(d.u.get("a.md")).toBe("new\nrest\n");
    expect(d.u.get("b.json")).toBe('{\n  "size": 18,\n  "spell": true\n}\n');
    expect(d.u.ls()).toHaveLength(3); // the phone's settings are in a copy
  }
});

it("a folder that became a file here holds up nothing", async () => {
  mac.u.set("F/a.md", "a\n");
  await settle();
  rmSync(join(phone.a.root, "F"), { recursive: true });
  phone.u.set("F", "a file\n");
  phone.u.set("ok.md", "ok\n");
  await phone.sync();
  expect(onServer("ok.md")).toBe("ok\n");
  expect(onServer("F")).toBe("a file\n");
});

it("two files of the same size and time that swap names", async () => {
  const at = new Date(1_700_000_000_000);
  for (const [p, t] of [["a.bin", "\0one"], ["b.bin", "\0two"]]) {
    mac.u.set(p, t);
    utimesSync(join(mac.a.root, p), at, at);
  }
  await settle();
  for (const [from, to] of [["a.bin", "tmp"], ["b.bin", "a.bin"], ["tmp", "b.bin"]]) {
    mac.u.mv(from, to);
    mac.engine.noteRename(from, to);
  }
  await settle();
  for (const d of [mac, phone]) {
    expect(d.u.get("a.bin")).toBe("\0two");
    expect(d.u.get("b.bin")).toBe("\0one");
  }
});
