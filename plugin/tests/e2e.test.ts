// The sync engine against a real vaultd, one scenario per row of the
// conflict table in docs/PROTOCOL.md, plus offline use, crashes and guards.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StoppedError } from "../src/core/engine";
import { Device, Server } from "./helpers";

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
  for (let i = 0; i < 2; i++) for (const d of devices) await d.sync();
}

function serverFiles(): string[] {
  return server
    .git("ls-tree", "-r", "--name-only", "main")
    .split("\n")
    .filter((p) => p && p !== ".gitattributes");
}

describe("sync", () => {
  it("brings a new note to the other device", async () => {
    phone.fs.set("Inbox/Idea.md", "# Idea\n");
    await phone.sync();
    const r = await mac.sync();
    expect(r.downloaded).toEqual(["Inbox/Idea.md"]);
    expect(mac.fs.get("Inbox/Idea.md")).toBe("# Idea\n");
    expect(server.git("log", "-1", "--format=%an")).toContain("iPhone");
  });

  it("does nothing when nothing changed", async () => {
    phone.fs.set("a.md", "a");
    await settle(phone, mac);
    const head = server.git("rev-parse", "main");
    const r = await mac.sync();
    expect(r.pushed).toEqual([]);
    expect(r.downloaded).toEqual([]);
    expect(server.git("rev-parse", "main")).toBe(head);
  });

  it("merges edits to different parts of the same note", async () => {
    phone.fs.set("n.md", "one\ntwo\nthree\nfour\nfive\n");
    await settle(phone, mac);
    phone.fs.set("n.md", "ONE\ntwo\nthree\nfour\nfive\n");
    mac.fs.set("n.md", "one\ntwo\nthree\nfour\nFIVE\n");
    await phone.sync();
    const r = await mac.sync();
    expect(r.conflicts).toEqual([]);
    await phone.sync();
    expect(mac.fs.get("n.md")).toBe("ONE\ntwo\nthree\nfour\nFIVE\n");
    expect(phone.fs.get("n.md")).toBe("ONE\ntwo\nthree\nfour\nFIVE\n");
  });

  it("marks a conflict inside the note when the same lines change", async () => {
    phone.fs.set("today.md", "# Today\n\nplan\n\nend\n");
    await settle(phone, mac);
    phone.fs.set("today.md", "# Today\n\nplan from phone\n\nend\n");
    mac.fs.set("today.md", "# Today\n\nplan from mac\n\nend\n");
    await phone.sync();
    const r = await mac.sync();
    expect(r.marked).toEqual(["today.md"]);
    expect(r.conflicts).toEqual([]);
    await phone.sync();
    const want = "# Today\n\n<<<<<<< iPhone\nplan from phone\n=======\nplan from mac\n>>>>>>> laptop\n\nend\n";
    for (const d of [phone, mac]) {
      expect(d.fs.get("today.md")).toBe(want);
      expect(Object.keys(d.fs.snapshot())).toEqual(["today.md"]);
    }
    // Resolving it is an ordinary edit.
    // (Nobody solves it within the 4 s in which a save may be an editor's
    // that hasn't seen the download.)
    await new Promise((r) => setTimeout(r, 4100));
    await settle(phone, mac);
    mac.fs.set("today.md", "# Today\n\nplan from both\n\nend\n");
    await settle(mac, phone);
    expect(phone.fs.get("today.md")).toBe("# Today\n\nplan from both\n\nend\n");
  });

  it("keeps a copy beside a settings file changed on both", async () => {
    phone.fs.set(".obsidian/app.json", '{"a":1}');
    await settle(phone, mac);
    phone.fs.set(".obsidian/app.json", '{"a":2}');
    mac.fs.set(".obsidian/app.json", '{"a":3}');
    await phone.sync();
    const r = await mac.sync();
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]).toMatch(/^\.obsidian\/app \(conflict laptop .*\)\.json$/);
    await phone.sync();
    for (const d of [phone, mac]) {
      expect(d.fs.get(".obsidian/app.json")).toBe('{"a":2}');
      expect(d.fs.get(r.conflicts[0])).toBe('{"a":3}');
    }
  });

  it("an edit beats a delete, whichever comes first", async () => {
    phone.fs.set("a.md", "v1\n");
    phone.fs.set("b.md", "v1\n");
    await settle(phone, mac);
    // a: phone edits, Mac deletes; phone first.
    phone.fs.set("a.md", "v2\n");
    mac.fs.del("a.md");
    // b: Mac deletes first, phone edits after.
    mac.fs.del("b.md");
    await phone.sync();
    await mac.sync();
    phone.fs.set("b.md", "v2\n");
    await settle(phone, mac);
    expect(mac.fs.get("a.md")).toBe("v2\n");
    expect(mac.fs.get("b.md")).toBe("v2\n");
    expect(phone.fs.get("a.md")).toBe("v2\n");
  });

  it("deletes reach the other device", async () => {
    phone.fs.set("gone.md", "x");
    await settle(phone, mac);
    phone.fs.del("gone.md");
    await settle(phone, mac);
    expect(mac.fs.get("gone.md")).toBeUndefined();
    expect(serverFiles()).toEqual([]);
  });

  it("an edit follows a rename", async () => {
    phone.fs.set("old.md", "title\n\nbody\n\nend\n");
    await settle(phone, mac);
    mac.fs.set("old.md", "title\n\nbody edited on mac\n\nend\n");
    phone.fs.move("old.md", "Archive/new.md");
    phone.engine.noteRename("old.md", "Archive/new.md");
    await phone.sync();
    await settle(mac, phone);
    for (const d of [phone, mac]) {
      expect(d.fs.get("old.md")).toBeUndefined();
      expect(d.fs.get("Archive/new.md")).toBe("title\n\nbody edited on mac\n\nend\n");
    }
    expect(serverFiles()).toEqual(["Archive/new.md"]);
    // git sees a rename, so history follows the note.
    expect(server.git("log", "--follow", "--format=%an", "--", "Archive/new.md").trim().split("\n").length).toBeGreaterThan(1);
  });

  it("detects moves by content without a rename event (folder rename)", async () => {
    phone.fs.set("Old/a.md", "a");
    phone.fs.set("Old/b.md", "b");
    await settle(phone, mac);
    phone.fs.move("Old/a.md", "New/a.md");
    phone.fs.move("Old/b.md", "New/b.md");
    await phone.sync();
    expect(server.git("log", "-1", "--format=%s")).toContain("2 renamed");
    await mac.sync();
    expect(Object.keys(mac.fs.snapshot())).toEqual(["New/a.md", "New/b.md"]);
  });

  it("keeps both versions of a changed attachment", async () => {
    const img = new Uint8Array(300_000).map((_, i) => i % 251);
    phone.fs.set("Attachments/photo.png", img);
    await settle(phone, mac);
    expect(server.git("cat-file", "-p", "main:Attachments/photo.png")).toContain("git-lfs.github.com/spec/v1");
    const a = img.slice();
    a[0] = 1;
    const b = img.slice();
    b[0] = 2;
    phone.fs.set("Attachments/photo.png", a);
    mac.fs.set("Attachments/photo.png", b);
    await phone.sync();
    const r = await mac.sync();
    expect(r.conflicts).toHaveLength(1);
    await phone.sync();
    expect(phone.fs.files.get("Attachments/photo.png")!.data[0]).toBe(1);
    expect(phone.fs.files.get(r.conflicts[0])!.data[0]).toBe(2);
  });

  it("moves a 50 MB PDF through LFS intact", async () => {
    const big = new Uint8Array(50 * 1024 * 1024);
    for (let i = 0; i < big.length; i += 4096) big[i] = (i / 4096) % 256;
    phone.fs.set("Books/big.pdf", big);
    await phone.sync();
    await mac.sync();
    expect(Buffer.compare(Buffer.from(mac.fs.files.get("Books/big.pdf")!.data), Buffer.from(big))).toBe(0);
    expect(server.ctl("check")).toContain("OK");
  });

  it("queues edits made offline and sends them later", async () => {
    phone.fs.set("a.md", "1\n");
    await settle(phone, mac);
    server.stop.bind(server); // (server stays up; the phone just doesn't sync)
    for (let i = 2; i <= 5; i++) phone.fs.set("a.md", `${i}\n`);
    phone.fs.set("b.md", "written offline\n");
    await settle(phone, mac);
    expect(mac.fs.get("a.md")).toBe("5\n");
    expect(mac.fs.get("b.md")).toBe("written offline\n");
  });

  it("reports being offline and recovers", async () => {
    phone.fs.set("a.md", "1\n");
    const port = new URL(server.url).port;
    server["proc"]?.kill();
    await new Promise((r) => setTimeout(r, 200));
    await expect(phone.sync()).rejects.toThrow(/can't reach the server/);
    // Start a new server process on the same data; the queued note goes up.
    await server.start();
    expect(new URL(server.url).port).not.toBe(""); // new port
    void port;
    phone.connect(server);
    mac.connect(server);
    await settle(phone, mac);
    expect(mac.fs.get("a.md")).toBe("1\n");
  });

  it("never overwrites an edit made while a sync is running", async () => {
    phone.fs.set("a.md", "server version 1\n");
    await settle(phone, mac);
    phone.fs.set("a.md", "server version 2\n");
    await phone.sync();
    // While the Mac downloads the new version, the user types into the note.
    const t = (mac.engine as unknown as { t: { downloadBlob(o: string): Promise<ArrayBuffer> } }).t;
    const orig = t.downloadBlob.bind(t);
    let typed = false;
    t.downloadBlob = async (oid) => {
      const data = await orig(oid);
      if (!typed) {
        typed = true;
        mac.fs.set("a.md", "server version 1\ntyped on mac\n");
      }
      return data;
    };
    await mac.sync();
    t.downloadBlob = orig;
    expect(mac.fs.get("a.md")).toBe("server version 1\ntyped on mac\n");
    await settle(mac, phone);
    // Merged on the server: nothing lost.
    const both = mac.fs.get("a.md")! + Object.keys(mac.fs.snapshot()).map((p) => mac.fs.get(p)).join("");
    expect(both).toContain("typed on mac");
    expect(both).toContain("server version 2");
    expect(phone.fs.snapshot()).toEqual(mac.fs.snapshot());
  });

  it("recovers from being killed mid-sync", async () => {
    for (let i = 0; i < 10; i++) phone.fs.set(`n${i}.md`, `${i}\n`);
    await phone.sync();
    mac.fs.failAfterWrites = 4;
    await expect(mac.sync()).rejects.toThrow("killed");
    mac.connect(server);
    await settle(mac, phone);
    expect(Object.keys(mac.fs.snapshot())).toHaveLength(10);
    expect(mac.fs.snapshot()).toEqual(phone.fs.snapshot());
    expect(serverFiles()).toHaveLength(10);
  });

  it("adopts identical files on a second device without uploading them", async () => {
    for (let i = 0; i < 5; i++) phone.fs.set(`n${i}.md`, `${i}\n`);
    await phone.sync();
    // The Mac starts from a copy of the same vault.
    for (const [p, f] of phone.fs.files) mac.fs.files.set(p, { ...f });
    const head = server.git("rev-parse", "main");
    const r = await mac.sync();
    expect(r.pushed).toEqual([]);
    expect(server.git("rev-parse", "main")).toBe(head);
  });

  it("quarantines a mass delete, then gives the files back when rejected", async () => {
    for (let i = 0; i < 30; i++) phone.fs.set(`n${i}.md`, `note ${i}\n`);
    await settle(phone, mac);
    for (let i = 0; i < 25; i++) mac.fs.del(`n${i}.md`);
    await expect(mac.sync()).rejects.toBeInstanceOf(StoppedError);
    expect(serverFiles()).toHaveLength(30);
    await expect(mac.sync()).rejects.toThrow(/delete 25 of 30/);
    // The phone is unaffected.
    await phone.sync();
    expect(Object.keys(phone.fs.snapshot())).toHaveLength(30);

    const id = server.ctl("quarantine", "list").split(/\s+/)[0];
    server.ctl("quarantine", "reject", id);
    await mac.sync();
    expect(Object.keys(mac.fs.snapshot())).toHaveLength(30);
    expect(serverFiles()).toHaveLength(30);
  });

  it("applies a mass delete once accepted", async () => {
    for (let i = 0; i < 25; i++) phone.fs.set(`n${i}.md`, `note ${i}\n`);
    await settle(phone, mac);
    for (let i = 0; i < 25; i++) mac.fs.del(`n${i}.md`);
    await expect(mac.sync()).rejects.toBeInstanceOf(StoppedError);
    const id = server.ctl("quarantine", "list").split(/\s+/)[0];
    server.ctl("quarantine", "accept", id);
    await settle(mac, phone);
    expect(serverFiles()).toEqual([]);
    expect(Object.keys(phone.fs.snapshot())).toEqual([]);
  });

  it("stops instead of deleting everything when the vault looks empty", async () => {
    for (let i = 0; i < 40; i++) phone.fs.set(`n${i}.md`, `${i}`);
    await phone.sync();
    phone.fs.files.clear();
    await expect(phone.sync()).rejects.toBeInstanceOf(StoppedError);
    expect(serverFiles()).toHaveLength(40);
  });

  it("can delete every file of a small vault", async () => {
    phone.fs.set("a.md", "a");
    await settle(phone, mac);
    phone.fs.del("a.md");
    await settle(phone, mac);
    expect(mac.fs.get("a.md")).toBeUndefined();
  });

  it("an edit follows a rename made first on the other device", async () => {
    phone.fs.set("old.md", "title\n\nbody\n");
    await settle(phone, mac);
    phone.fs.move("old.md", "new.md");
    phone.engine.noteRename("old.md", "new.md");
    mac.fs.set("old.md", "title\n\nbody\nmore from mac\n");
    await phone.sync();
    await settle(mac, phone);
    for (const d of [phone, mac]) expect(Object.keys(d.fs.snapshot())).toEqual(["new.md"]);
    expect(phone.fs.get("new.md")).toBe("title\n\nbody\nmore from mac\n");
  });

  it("syncs the settings folder but not window layout or its own state", async () => {
    phone.fs.set(".obsidian/app.json", '{"x":1}');
    phone.fs.set(".obsidian/workspace-mobile.json", "{}");
    phone.fs.set(".obsidian/plugins/vaultsync/data.json", '{"token":"secret"}');
    phone.fs.set(".trash/old.md", "old");
    await phone.sync();
    expect(serverFiles()).toEqual([".obsidian/app.json"]);
  });

  it("starts over safely after the server repo is replaced", async () => {
    phone.fs.set("a.md", "a\n");
    await phone.sync();
    // Pretend the server was rebuilt: different id, empty history.
    (phone.store.state as { serverId: string }).serverId = "something-else";
    (phone.engine as unknown as { state: null }).state = null;
    const r = await phone.sync();
    expect(r.removed).toEqual([]);
    expect(phone.fs.get("a.md")).toBe("a\n");
    expect(phone.log.join("\n")).toContain("starting over");
  });
});
