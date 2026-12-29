// Downloads that were only partly written, by a full disk, an I/O error or
// because the app was killed. What is left is no edit, whatever the server
// has by then.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { OfflineError, ServerError } from "../src/core/http";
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

  it(`torn at ${cut}, and put back elsewhere while completing it fails`, async () => {
    const mend = await torn();
    mac.u.set("a.md", lines);
    await mac.sync();
    await phone.sync();
    mend();
    await settle();
    expect(both("a.md")).toEqual([lines, lines]);
  });

  for (const scope of [undefined, "other"]) {
    it(`a new note torn at ${cut}, and deleted elsewhere while completing it fails (${scope})`, async () => {
      mac.u.set("k.md", "k\n");
      await settle();
      mac.u.set("n.md", second);
      await mac.sync();
      const mend = tear(cut);
      await phone.sync();
      mac.u.rm("n.md");
      await mac.sync();
      // (With other ignore rules, everything is listed again.)
      (phone.engine as unknown as { opts: { scope?: string } }).opts.scope = scope;
      await phone.sync();
      mend();
      await settle();
      expect(both("n.md")).toEqual([undefined, undefined]);
      expect(both("k.md")).toEqual(["k\n", "k\n"]);
    });
  }

  it(`torn at ${cut}, then offline and killed, and changed elsewhere`, async () => {
    mac.u.set("a.md", lines);
    await settle();
    mac.u.set("a.md", second);
    await mac.sync();
    phone.u.set("p.md", "new here\n");
    const mend = tear(cut);
    phone.net.fault = (call) => {
      if (call === "missing") throw new OfflineError("lost");
    };
    await expect(phone.sync()).rejects.toThrow("lost");
    mend();
    phone.connect(s);
    mac.u.set("a.md", third);
    await mac.sync();
    await settle();
    expect(both("a.md")).toEqual([third, third]);
  });

  it(`torn at ${cut}, and the server restored from before: not overwritten by older text`, async () => {
    mac.u.set("a.md", lines);
    await settle();
    const before = s.git("rev-parse", "main").trim();
    mac.u.set("a.md", second);
    await mac.sync();
    const mend = tear(cut);
    await phone.sync();
    s.git("update-ref", "refs/heads/main", before);
    await phone.sync(); // starts over, and can't complete the file yet
    mend();
    for (let i = 0; i < 3; i++) await phone.sync();
    expect(phone.u.get("a.md")).toContain("line 3 edited");
    await settle();
    expect(both("a.md")[0]).toBe(both("a.md")[1]);
    expect(mac.u.get("a.md")).toContain("line 3 edited");
  });

  it(`killed at ${cut} of a small note, and downloading fails after the restart`, async () => {
    mac.u.set("a.md", lines);
    await settle();
    mac.u.set("a.md", second);
    await mac.sync();
    const mend = tear(cut, () => die(phone));
    await phone.sync().catch(() => {});
    mend();
    phone.connect(s);
    failDownloads();
    expect((await phone.sync()).pushed).toEqual([]);
    phone.net.fault = null;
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

it("a note emptied or shortened on purpose, after a write that did nothing, stays so", async () => {
  for (const mine of ["", lines.slice(0, 100)]) {
    mac.u.set("a.md", lines);
    await settle();
    mac.u.set("a.md", lines + "added\n");
    await mac.sync();
    const { adapter } = phone.a.app.vault;
    const { process } = adapter;
    adapter.process = async () => {
      throw new Error("EACCES");
    };
    await phone.sync();
    adapter.process = process;
    expect(phone.store.state?.writing).toEqual({});
    phone.u.set("a.md", mine);
    // (A shorter start of the server's version still looks like a write that
    // was cut off when the app was killed; then nothing is lost either.)
    await settle();
    expect(both("a.md")[0]).toBe(both("a.md")[1]);
  }
});

it("an edit that made a note shorter goes out, even if the server lost its own version", async () => {
  mac.u.set("a.md", lines);
  await settle();
  mac.u.set("a.md", second);
  await mac.sync();
  phone.u.set("a.md", "short\n");
  phone.net.fault = (call, when) => {
    if (/^download/.test(call) && when === "before") throw new ServerError(404, "not_found", "gone");
  };
  expect((await phone.sync()).pushed).toEqual(["a.md"]);
});

it("a big write fails, and the note changes before the sync lists everything again", async () => {
  const big = (x: string) => `${x}\n${"some text\n".repeat(80_000)}`;
  mac.u.set("a.md", big("one"));
  await settle();
  mac.u.set("a.md", big("two"));
  await mac.sync();
  const mend = tear(512 * 1024);
  (phone.engine as unknown as { opts: { scope: string } }).opts.scope = "new";
  const t = (phone.engine as unknown as { t: { changes: (x: string | null) => Promise<unknown> } }).t;
  const changes = t.changes.bind(t);
  let n = 0;
  t.changes = async (since) => {
    if (n++ === 1) {
      mac.u.set("a.md", big("three"));
      await mac.sync();
    }
    return changes(since);
  };
  await phone.sync();
  mend();
  await settle();
  for (const x of both("a.md")) expect(x === big("three")).toBe(true);
});

it("a new note is torn, and deleted between the two listings of one sync", async () => {
  mac.u.set("k.md", "k\n");
  await settle();
  mac.u.set("n.md", lines);
  await mac.sync();
  const mend = tear(150);
  (phone.engine as unknown as { opts: { scope: string } }).opts.scope = "new";
  const t = (phone.engine as unknown as { t: { changes: (x: string | null) => Promise<unknown> } }).t;
  const changes = t.changes.bind(t);
  let n = 0;
  t.changes = async (since) => {
    if (n++ === 1) {
      mac.u.rm("n.md");
      await mac.sync();
    }
    return changes(since);
  };
  await phone.sync();
  mend();
  await settle();
  for (const d of [mac, phone]) expect(d.u.ls()).toEqual(["k.md"]);
});

for (const how of ["changed", "deleted"]) {
  it(`a torn new note that Obsidian lists only later, ${how} elsewhere`, async () => {
    mac.u.set("k.md", "k\n");
    await settle();
    mac.u.set("n.md", lines);
    await mac.sync();
    phone.u.set("mine.md", "mine\n");
    const { vault } = phone.a.app;
    const { getFiles } = vault;
    vault.getFiles = () => getFiles().filter((f) => f.path !== "n.md");
    const mend = tear(150);
    await phone.sync();
    mend();
    if (how === "changed") mac.u.set("n.md", third);
    else mac.u.rm("n.md");
    await mac.sync();
    vault.getFiles = getFiles;
    await settle();
    expect(both("n.md")).toEqual(Array(2).fill(how === "changed" ? third : undefined));
  });
}
