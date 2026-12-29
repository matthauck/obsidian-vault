// Things that go wrong around a sync: lost connections, restarts, restored
// servers, files that can't be synced. Each was once a real bug.

import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeIgnore } from "../src/core/ignore";
import { Device, ignoreCase, Server } from "./helpers";

let server: Server;
let phone: Device;
let mac: Device;

beforeEach(async () => {
  server = new Server();
  await server.start();
  phone = new Device("iPhone", server);
  mac = new Device("laptop", server);
});
afterEach(() => server.stop());

async function settle(...devices: Device[]) {
  for (let i = 0; i < 3; i++) for (const d of devices) await d.sync();
}
const quarantineId = () => server.ctl("quarantine", "list").split(/\s+/)[0];

describe("lost connections", () => {
  for (const restart of [false, true]) {
    it(`typing on after a lost push response adds nothing twice${restart ? " (app restarted)" : ""}`, async () => {
      phone.fs.set("d.md", "# Day\n");
      await settle(phone);
      phone.fs.set("d.md", "# Day\n- one\n");
      phone.net.loseNext("push", "after");
      await expect(phone.sync()).rejects.toThrow("connection lost");
      if (restart) phone.connect(server);
      phone.fs.set("d.md", "# Day\n- one\n- two\n");
      await settle(phone, mac);
      expect(mac.fs.get("d.md")).toBe("# Day\n- one\n- two\n");
      expect(phone.fs.get("d.md")).toBe("# Day\n- one\n- two\n");
    });
  }

  it("a device doesn't conflict with its own lost push", async () => {
    phone.fs.set("d.md", "hello\nx\n");
    await settle(phone);
    phone.fs.set("d.md", "hello wor\nx\n");
    phone.net.loseNext("push", "after");
    await expect(phone.sync()).rejects.toThrow();
    phone.fs.set("d.md", "hello world\nx\n");
    await settle(phone);
    expect(phone.fs.get("d.md")).toBe("hello world\nx\n");
  });

  it("losing the download of a merge doesn't repeat the merge", async () => {
    phone.fs.set("d.md", "# Day\n");
    await settle(phone, mac);
    phone.fs.set("d.md", "# Day\n- phone\n");
    await phone.sync();
    mac.fs.set("d.md", "# Day\n- mac\n");
    mac.net.loseNext("downloadBlob", "before");
    await expect(mac.sync()).rejects.toThrow("connection lost");
    await settle(mac, phone);
    expect(mac.fs.get("d.md")).toBe("# Day\n- phone\n- mac\n");
  });

  it("typing while a merge is on its way back adds nothing twice", async () => {
    phone.fs.set("d.md", "# Day\n");
    await settle(phone, mac);
    phone.fs.set("d.md", "# Day\n- phone\n");
    await phone.sync();
    mac.fs.set("d.md", "# Day\n- mac\n");
    mac.net.during("push", () => mac.fs.set("d.md", "# Day\n- mac\n- more\n"));
    await settle(mac, phone);
    expect(mac.fs.get("d.md")).toBe("# Day\n- phone\n- mac\n- more\n");
  });

  it("a rename survives a push that never arrived", async () => {
    phone.fs.set("a.md", "text\n");
    await settle(phone);
    phone.fs.move("a.md", "b.md");
    phone.fs.set("b.md", "text\nand more\n");
    phone.engine.noteRename("a.md", "b.md");
    phone.net.loseNext("push", "before");
    await expect(phone.sync()).rejects.toThrow();
    await settle(phone, mac);
    expect(server.git("log", "-1", "--format=%b")).toContain("R a.md -> b.md");
    expect([...mac.fs.files.keys()]).toEqual(["b.md"]);
  });
});

describe("a restored server", () => {
  it("never undoes newer notes on the devices", async () => {
    phone.fs.set("a.md", "v1\n");
    phone.fs.set("both.md", "old line\n");
    await settle(phone, mac);
    const data = join(server.dir, "data");
    const snap = join(server.dir, "snap");
    await server.down();
    cpSync(data, snap, { recursive: true });
    await server.start();
    for (const d of [phone, mac]) d.connect(server);
    phone.fs.set("a.md", "v1\nimportant new text\n");
    phone.fs.set("both.md", "rewritten line\n");
    phone.fs.set("new.md", "brand new\n");
    await settle(phone, mac);
    // Back to the snapshot, which has the same server id.
    await server.down();
    rmSync(data, { recursive: true });
    cpSync(snap, data, { recursive: true });
    await server.start();
    for (const d of [phone, mac]) d.connect(server);
    await settle(phone, mac);
    for (const d of [phone, mac]) {
      expect(d.fs.get("a.md")).toBe("v1\nimportant new text\n"); // no markers: nothing clashes
      expect(d.fs.get("new.md")).toBe("brand new\n");
      expect(d.fs.get("both.md")).toContain("rewritten line");
      expect(d.fs.get("both.md")!.match(/<<<<<<</g)).toHaveLength(1);
    }
    expect(phone.fs.snapshot()).toEqual(mac.fs.snapshot());
  });
});

describe("guards", () => {
  it("clearing one note is an ordinary edit", async () => {
    phone.fs.set("a.md", "words\n");
    await settle(phone, mac);
    phone.fs.set("a.md", "");
    await settle(phone, mac);
    expect(mac.fs.get("a.md")).toBe("");
  });

  it("rejecting a push that emptied notes gives them back", async () => {
    for (const n of ["a", "b", "c"]) phone.fs.set(`${n}.md`, `words in ${n}\n`);
    await settle(phone);
    for (const n of ["a", "b", "c"]) phone.fs.set(`${n}.md`, "");
    await expect(phone.sync()).rejects.toThrow(/empty notes/);
    server.ctl("quarantine", "reject", quarantineId());
    await settle(phone);
    for (const n of ["a", "b", "c"]) expect(phone.fs.get(`${n}.md`)).toBe(`words in ${n}\n`);
  });

  it("being killed while getting files back doesn't delete them again", async () => {
    for (let i = 0; i < 40; i++) phone.fs.set(`n${i}.md`, `${i}\n`);
    await settle(phone);
    for (let i = 0; i < 30; i++) phone.fs.del(`n${i}.md`);
    await expect(phone.sync()).rejects.toThrow(/quarantined/);
    server.ctl("quarantine", "reject", quarantineId());
    phone.fs.failAfterWrites = 3;
    await expect(phone.sync()).rejects.toThrow("killed");
    phone.connect(server);
    await settle(phone);
    expect(phone.fs.files.size).toBe(40);
  });

  it("an edit made after an accepted quarantine doesn't conflict", async () => {
    for (let i = 0; i < 30; i++) phone.fs.set(`n${i}.md`, `${i}\n`);
    phone.fs.set("keep.md", "one\n");
    await settle(phone);
    for (let i = 0; i < 30; i++) phone.fs.del(`n${i}.md`);
    phone.fs.set("keep.md", "two\n");
    await expect(phone.sync()).rejects.toThrow(/quarantined/);
    server.ctl("quarantine", "accept", quarantineId());
    phone.fs.set("keep.md", "three\n");
    await settle(phone, mac);
    expect(mac.fs.snapshot()).toEqual({ "keep.md": Buffer.from("three\n").toString("base64") });
  });
});

describe("files that need another try", () => {
  it("a file touched during its download still gets the update", async () => {
    phone.fs.set("a.md", "v1\n");
    await settle(phone, mac);
    phone.fs.set("a.md", "v2\n");
    await phone.sync();
    mac.net.during("downloadBlob", () => mac.fs.set("a.md", "v1\n"));
    await mac.sync();
    expect(mac.fs.get("a.md")).toBe("v2\n");
  });

  it("a file edited and changed back during its download is fetched later", async () => {
    phone.fs.set("a.md", "v1\n");
    await settle(phone, mac);
    phone.fs.set("a.md", "v2\n");
    await phone.sync();
    mac.net.during("downloadBlob", () => mac.fs.set("a.md", "typing...\n"));
    await mac.sync();
    mac.fs.set("a.md", "v1\n");
    await settle(mac);
    expect(mac.fs.get("a.md")).toBe("v2\n");
  });

  for (const [from, to] of [["note.md", "Note.md"], ["Note.md", "note.md"]]) {
    it(`renaming ${from} to ${to} works where case doesn't count`, async () => {
      ignoreCase(phone.fs);
      ignoreCase(mac.fs);
      phone.fs.set(from, "text\n");
      await settle(phone, mac);
      phone.fs.move(from, to);
      phone.engine.noteRename(from, to);
      await settle(phone, mac);
      expect([...phone.fs.files.keys()]).toEqual([to]);
      expect([...mac.fs.files.keys()]).toEqual([to]);
    });
  }

  it("two files whose names differ only in case become one, with both texts", async () => {
    ignoreCase(mac.fs);
    phone.fs.set("note.md", "one\n");
    await settle(phone, mac);
    phone.fs.set("Note.md", "two\n"); // (only possible on a disk that minds case)
    phone.fs.set("other.md", "x\n");
    await settle(phone, mac);
    for (const d of [phone, mac]) {
      expect([...d.fs.files.keys()].sort()).toEqual(["note.md", "other.md"]);
      expect(d.fs.get("note.md")).toContain("one\n");
      expect(d.fs.get("note.md")).toContain("two\n");
      expect((await d.sync()).problems).toEqual([]);
    }
  });

  it("both devices make a note whose name differs in case, at the same time", async () => {
    ignoreCase(mac.fs);
    ignoreCase(phone.fs);
    phone.fs.set("Trips/Rome.md", "from phone\n");
    mac.fs.set("trips/rome.md", "from mac\n");
    await settle(phone, mac);
    expect(server.git("ls-tree", "-r", "--name-only", "main").match(/rome/gi)).toHaveLength(1);
    for (const d of [phone, mac]) {
      expect(d.fs.files.size).toBe(1);
      const [text] = [...d.fs.files.keys()].map((p) => d.fs.get(p));
      expect(text).toContain("from phone");
      expect(text).toContain("from mac");
      expect((await d.sync()).problems).toEqual([]);
    }
  });

  it("an edit made here lands in the note whose name changed case elsewhere", async () => {
    ignoreCase(mac.fs);
    ignoreCase(phone.fs);
    phone.fs.set("note.md", "1\n2\n3\n4\n5\n");
    await settle(phone, mac);
    phone.fs.move("note.md", "Note.md");
    phone.engine.noteRename("note.md", "Note.md");
    phone.fs.set("Note.md", "1 phone\n2\n3\n4\n5\n");
    await phone.sync();
    mac.fs.set("note.md", "1\n2\n3\n4\n5 mac\n");
    await settle(mac, phone);
    for (const d of [phone, mac]) {
      expect([...d.fs.files.keys()]).toEqual(["Note.md"]);
      expect(d.fs.get("Note.md")).toBe("1 phone\n2\n3\n4\n5 mac\n");
    }
  });
});

describe("files that can't be synced", () => {
  it("a name the server refuses doesn't hold up the rest", async () => {
    phone.fs.set("bad\\name.md", "x\n");
    phone.fs.set("good.md", "y\n");
    const r = await phone.sync();
    expect(r.problems).toHaveLength(1);
    await mac.sync();
    expect([...mac.fs.files.keys()]).toEqual(["good.md"]);
    expect(phone.fs.get("bad\\name.md")).toBe("x\n");
  });

  it("nor does a file over the size limit", async () => {
    await server.down();
    await server.start(["--max-upload-mb", "1"]);
    for (const d of [phone, mac]) d.connect(server);
    phone.fs.set("big.pdf", new Uint8Array(3 << 20).fill(7));
    phone.fs.set("good.md", "y\n");
    const r = await phone.sync();
    expect(r.problems.join()).toMatch(/big\.pdf.*limit of 1 MB/);
    await mac.sync();
    expect([...mac.fs.files.keys()]).toEqual(["good.md"]);
  });
});

describe("changing what is synced", () => {
  const some = { isIgnored: makeIgnore(["Big/"]), scope: "some" };
  const all = { isIgnored: makeIgnore(), scope: "all" };

  it("leaving a folder out deletes nothing, and taking it back catches up", async () => {
    for (const d of [phone, mac]) d.connect(server, all);
    phone.fs.set("Big/a.md", "1\n");
    await settle(phone, mac);
    mac.connect(server, some);
    await settle(mac, phone);
    expect(phone.fs.get("Big/a.md")).toBe("1\n");
    phone.fs.set("Big/a.md", "2\n");
    phone.fs.set("Big/b.md", "b\n");
    await settle(phone, mac);
    expect(mac.fs.get("Big/a.md")).toBe("1\n");
    mac.connect(server, all);
    await settle(mac);
    expect(mac.fs.get("Big/a.md")).toBe("2\n");
    expect(mac.fs.get("Big/b.md")).toBe("b\n");
  });

  it("settings that were synced before stay on every device, and go their own way", async () => {
    const app = ".obsidian/app.json";
    for (const d of [phone, mac]) d.connect(server, { isIgnored: () => false, scope: "old" });
    phone.fs.set(app, "{}\n");
    await settle(phone, mac);
    for (const d of [phone, mac]) d.connect(server, all);
    phone.fs.files.delete(app);
    mac.fs.set(app, '{"a":1}\n');
    await settle(phone, mac);
    expect(phone.fs.get(app)).toBeUndefined();
    expect(mac.fs.get(app)).toBe('{"a":1}\n');
  });

  it("a stolen token puts no plugin or setting on another device", async () => {
    const main = ".obsidian/plugins/dataview/main.js";
    // Someone with the phone's token can send anything: no rules at all.
    phone.connect(server, { isIgnored: () => false, scope: "none" });
    mac.connect(server, all);
    mac.fs.set(main, "good\n");
    await settle(mac);
    phone.fs.set(main, "evil\n");
    phone.fs.set(".obsidian/Plugins/new/main.js", "evil\n");
    phone.fs.set(".Obsidian/community-plugins.json", "evil\n");
    phone.fs.set("a.md", "hi\n");
    await settle(phone, mac);
    expect(server.git("ls-tree", "-r", "--name-only", "main")).toContain(main);
    expect([...mac.fs.files.keys()].sort()).toEqual([main, "a.md"]);
    expect(mac.fs.get(main)).toBe("good\n");
    phone.fs.files.delete(main);
    await settle(phone, mac);
    expect(mac.fs.get(main)).toBe("good\n");
  });
});

describe("the server process", () => {
  it("stops cleanly on SIGTERM, as sent by docker stop", async () => {
    expect(await server.down("SIGTERM")).toBe(0);
  });
});
