// Downloads that were only partly written, by a full disk, an I/O error or
// because the app was killed. What is left is no edit, whatever the server
// has by then.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ServerError } from "../src/core/http";
import { die, Server } from "./helpers";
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
const lines = Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join("");
const second = lines.replace("line 3\n", "line 3 edited\n");
const third = second.replace("line 0\n", "line 0 edited\n");

/** Writes to the phone stop after `cut` bytes, until the returned function
 *  is called. */
function tear(cut: number, then = () => {}) {
  const { adapter } = phone.a.app.vault;
  const { process, writeBinary } = adapter;
  const put = (p: string, d: Buffer) => {
    writeFileSync(join(phone.a.root, p), d.subarray(0, cut));
    then();
    throw new Error("EIO");
  };
  adapter.process = async (p, fn) => {
    const now = readFileSync(join(phone.a.root, p), "utf8");
    const next = fn(now);
    return next === now ? now : put(p, Buffer.from(next));
  };
  adapter.writeBinary = async (p, d) => put(p, Buffer.from(d));
  return () => Object.assign(adapter, { process, writeBinary });
}
const failDownloads = () => {
  phone.net.fault = (call, when) => {
    if (/^download/.test(call) && when === "before") throw new ServerError(500, "internal", "boom");
  };
};
const both = (p: string) => [mac, phone].map((d) => d.u.get(p));

for (const cut of [0, 150]) {
  const torn = async () => {
    mac.u.set("a.md", lines);
    await settle();
    mac.u.set("a.md", second);
    await mac.sync();
    const mend = tear(cut);
    expect((await phone.sync()).problems.join()).toMatch(/EIO/);
    return mend;
  };

  it(`torn at ${cut}, and changed again elsewhere`, async () => {
    const mend = await torn();
    mend();
    mac.u.set("a.md", third);
    await mac.sync();
    await settle();
    expect(both("a.md")).toEqual([third, third]);
  });

  it(`torn at ${cut}, and writing fails again`, async () => {
    const mend = await torn();
    const r = await phone.sync();
    expect(r.pushed).toEqual([]);
    expect(r.problems.join()).toMatch(/partly written/);
    mend();
    await settle();
    expect(both("a.md")).toEqual([second, second]);
  });

  it(`torn at ${cut}, and downloading fails for a while`, async () => {
    const mend = await torn();
    mend();
    failDownloads();
    expect((await phone.sync()).pushed).toEqual([]);
    phone.net.fault = null;
    await settle();
    expect(both("a.md")).toEqual([second, second]);
  });

  it(`torn at ${cut}, and renamed elsewhere`, async () => {
    const mend = await torn();
    mend();
    mac.u.mv("a.md", "b.md");
    mac.engine.noteRename("a.md", "b.md");
    await settle();
    for (const d of [mac, phone]) expect(d.u.ls()).toEqual(["b.md"]);
    expect(both("b.md")).toEqual([second, second]);
  });

  it(`torn at ${cut}, and this device starts over`, async () => {
    const mend = await torn();
    mend();
    await phone.engine.resetState();
    await settle();
    expect(both("a.md")).toEqual([second, second]);
  });

  it(`torn at ${cut}, and then really edited`, async () => {
    const mend = await torn();
    mend();
    phone.u.set("a.md", lines + "typed\n"); // an open editor still had it all
    await settle();
    expect(both("a.md")).toEqual([second + "typed\n", second + "typed\n"]);
  });
}

it("a new photo that is torn, with downloads failing, leaves no copies", async () => {
  mac.u.set("p.png", "\0" + "photo".repeat(1000));
  await mac.sync();
  const mend = tear(1000);
  await phone.sync();
  mend();
  failDownloads();
  await phone.sync();
  phone.net.fault = null;
  mac.u.set("p.png", "\0" + "other".repeat(900));
  await mac.sync();
  await settle();
  for (const d of [mac, phone]) expect(d.u.ls()).toEqual(["p.png"]);
  expect(both("p.png")).toEqual(Array(2).fill("\0" + "other".repeat(900)));
});

it("killed while a big note is written, and it changes again before the restart", async () => {
  const big = (x: string) => `${x}\n${"some text\n".repeat(80_000)}`;
  mac.u.set("a.md", big("one"));
  await settle();
  mac.u.set("a.md", big("two"));
  await mac.sync();
  const mend = tear(512 * 1024, () => die(phone));
  await expect(phone.sync()).rejects.toThrow();
  mend();
  phone.connect(s);
  mac.u.set("a.md", big("three"));
  await mac.sync();
  await settle();
  for (const t of both("a.md")) expect(t === big("three")).toBe(true);
});
