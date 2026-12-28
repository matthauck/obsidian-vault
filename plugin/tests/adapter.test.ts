// The engine through the real Obsidian adapter: saves by an open editor,
// unreadable files, a big download cut off, and things in the way.
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
