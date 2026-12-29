// A device's change is undone by another before the device has heard what
// became of it. Compared with the version it knew, nothing changed.
import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Server } from "./helpers";
import { ObsDevice } from "./obsdev";

let s: Server, mac: ObsDevice, phone: ObsDevice;
beforeEach(async () => {
  s = new Server();
  await s.start();
  mac = new ObsDevice("laptop", s);
  phone = new ObsDevice("iPhone", s);
  mac.u.set("a.md", "one\n");
  mac.u.set("p.png", "\0one");
  mac.u.set("k.md", "k\n");
  await settle();
});
afterEach(() => {
  s.stop();
  for (const d of [mac, phone]) rmSync(d.a.root, { recursive: true, force: true });
});
const settle = async () => {
  for (let i = 0; i < 3; i++) for (const d of [mac, phone]) await d.sync();
};
const both = (p: string) => [mac, phone].map((d) => d.u.get(p));

const change = {
  edited: () => {
    phone.u.set("a.md", "two\n");
    phone.u.set("p.png", "\0two");
  },
  deleted: () => {
    phone.u.rm("a.md");
    phone.u.rm("p.png");
  },
  renamed: () => {
    for (const [a, b] of [["a.md", "b.md"], ["p.png", "q.png"]]) {
      phone.u.mv(a, b);
      phone.engine.noteRename(a, b);
    }
  },
};
const undo = async () => {
  await mac.sync();
  // (Right after a download, the old text would count as a late save by an
  // open editor.)
  const { state } = mac.engine as unknown as { state: { files: Record<string, { prevAt?: number }> } };
  for (const f of Object.values(state.files)) if (f.prevAt) f.prevAt -= 60_000;
  await mac.sync();
  mac.u.set("a.md", "one\n");
  mac.u.set("p.png", "\0one");
  await mac.sync();
};
for (const [what, act] of Object.entries(change)) {
  for (const restart of [false, true]) {
    it(`${what} here, the answer is lost, and undone elsewhere (restart: ${restart})`, async () => {
      act();
      phone.net.loseNext("push", "after");
      await expect(phone.sync()).rejects.toThrow();
      if (restart) phone.connect(s);
      await undo();
      await settle();
      expect(both("a.md")).toEqual(["one\n", "one\n"]);
      expect(both("p.png")).toEqual(["\0one", "\0one"]);
      expect(mac.u.ls()).toEqual(phone.u.ls());
    });
  }

  it(`${what} here, and undone elsewhere just before the answer is worked off`, async () => {
    act();
    const t = (phone.engine as unknown as { t: { push: (r: unknown) => Promise<unknown> } }).t;
    const push = t.push.bind(t);
    t.push = async (r) => {
      const resp = await push(r);
      t.push = push;
      await undo();
      return resp;
    };
    await phone.sync();
    await settle();
    expect(both("a.md")).toEqual(["one\n", "one\n"]);
    expect(both("p.png")).toEqual(["\0one", "\0one"]);
    expect(mac.u.ls()).toEqual(phone.u.ls());
  });
}
