// Randomized multi-device test against a real vaultd. Three devices make
// random edits, inserts, deletes and renames, and sync in random order.
// Checked:
// 1. No text is lost: every line that was in any device's vault when that
//    device started a sync is somewhere in the server's git history (in a
//    note, a conflict-marked note, or a conflict copy).
// 2. Convergence: after everyone syncs twice more, every device holds
//    exactly the server's files.
// In the "faults" runs, connections drop at random points (also after the
// server has acted) and apps restart, on top of all that.
// Set FUZZ_SEEDS / FUZZ_STEPS to run longer. fuzz-*.test.ts each run a share
// of the seeds, because vitest runs files side by side.

import { afterEach, describe, expect, it } from "vitest";
import { OfflineError } from "../src/core/http";
import { Device, Server } from "./helpers";

const SEEDS = Number(process.env.FUZZ_SEEDS ?? 6);
const STEPS = Number(process.env.FUZZ_STEPS ?? 150);

function rng(seed: number) {
  let x = seed * 2654435761 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return ((x >>> 0) % 1_000_000) / 1_000_000;
  };
}

let server: Server | null = null;
afterEach(() => server?.stop());

/** Makes a device lose about `p` of its requests or responses. */
function flaky(d: Device, rand: () => number, p: number) {
  d.net.fault = () => {
    if (rand() < p) throw new OfflineError("connection lost");
  };
}

/** Syncs; false if a simulated fault cut it short. */
async function trySync(d: Device): Promise<boolean> {
  try {
    await d.sync();
    return true;
  } catch (e) {
    if (e instanceof OfflineError && e.message === "connection lost") return false;
    throw e;
  }
}

export function fuzz(share: number, shares: number, faults: boolean) {
  describe(faults ? "fuzz with faults" : "fuzz", () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    if (seed % shares !== share) continue;
    it(`seed ${seed}`, async () => {
      server = new Server();
      await server.start(["--max-deletes", "100000", "--max-delete-fraction", "1"]);
      const devices = ["iPhone", "laptop", "iPad"].map((n) => new Device(n, server!));
      const rand = rng(seed);
      const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
      const names = ["a", "b", "c", "d", "e", "f"].flatMap((n) => [`${n}.md`, `Folder/${n}.md`]);
      let token = 0;
      const seen = new Set<string>();
      const ops: string[] = [];

      for (let step = 0; step < STEPS; step++) {
        const d = pick(devices);
        const files = [...d.fs.files.keys()].filter((p) => p.endsWith(".md"));
        const r = rand();
        if (r < 0.22 || files.length === 0) {
          const p = pick(names);
          if (!d.fs.files.has(p)) {
            d.fs.set(p, `T${++token} created ${p} on ${d.name}\n`);
            ops.push(`${d.name} create ${p}`);
          }
        } else if (r < 0.45) {
          const p = pick(files);
          d.fs.set(p, d.fs.get(p)! + `T${++token} appended on ${d.name}\n`);
          ops.push(`${d.name} append ${p}`);
        } else if (r < 0.6) {
          const p = pick(files);
          const lines = d.fs.get(p)!.split("\n");
          lines.splice(Math.floor(rand() * lines.length), 0, `T${++token} inserted on ${d.name}`);
          d.fs.set(p, lines.join("\n"));
          ops.push(`${d.name} insert ${p}`);
        } else if (r < 0.67) {
          const p = pick(files);
          d.fs.del(p);
          ops.push(`${d.name} delete ${p}`);
        } else if (r < 0.74) {
          const from = pick(files);
          const to = pick(names);
          if (!d.fs.files.has(to)) {
            d.fs.move(from, to);
            if (rand() < 0.5) d.engine.noteRename(from, to);
            ops.push(`${d.name} rename ${from} -> ${to}`);
          }
        } else {
          if (faults) {
            if (rand() < 0.2) d.connect(server);
            flaky(d, rand, 0.06);
          }
          const now = [...d.fs.files.keys()].flatMap((f) => [...d.fs.get(f)!.matchAll(/T\d+/g)].map((m) => m[0]));
          const ok = await trySync(d);
          if (ok) for (const t of now) seen.add(t);
          ops.push(`${d.name} sync${ok ? "" : " (cut off)"}`);
        }
      }

      for (const d of devices) d.net.fault = null;
      for (let round = 0; round < 3; round++) {
        for (const d of devices) {
          for (const f of d.fs.files.keys()) {
            for (const m of d.fs.get(f)!.matchAll(/T\d+/g)) seen.add(m[0]);
          }
          await d.sync();
        }
      }

      // 1. Nothing synced is lost from history.
      const history = server.git("log", "-p", "--all", "--format=%H%n%B");
      if (process.env.FUZZ_VERBOSE) {
        const count = (re: RegExp) => (history.match(re) ?? []).length;
        console.log(
          `seed ${seed}: ${seen.size} lines, ${count(/^M .*\(merged\)$/gm)} merges, ${count(/^C /gm)} conflict copies, ${count(/^X /gm)} marked, ` +
            `${count(/^R /gm)} renames, ${count(/^F /gm)} edits followed renames, ${count(/^K /gm)} kept over delete`,
        );
      }
      const lost = [...seen].filter((t) => !new RegExp(`\\b${t}\\b`).test(history));
      expect(lost, `lost tokens; ops:\n${ops.join("\n")}`).toEqual([]);

      // 2. Everyone converged on the server's files.
      const serverPaths = server
        .git("ls-tree", "-r", "--name-only", "main")
        .split("\n")
        .filter((p) => p && p !== ".gitattributes")
        .sort();
      for (const d of devices) {
        expect(Object.keys(d.fs.snapshot()).sort(), `${d.name}; ops:\n${ops.join("\n")}`).toEqual(serverPaths);
        for (const p of serverPaths) {
          expect(d.fs.get(p), `${d.name} ${p}`).toBe(server.git("cat-file", "blob", `main:${p}`));
        }
      }
    });
  }
  });
}

/** One device alone, with faults: nobody to conflict with, so the server
 *  must end up with exactly its files and never a marker or a copy. */
export function fuzzAlone() {
  describe("fuzz alone with faults", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      it(`seed ${seed}`, async () => {
        server = new Server();
        await server.start(["--max-deletes", "100000", "--max-delete-fraction", "1"]);
        const d = new Device("iPhone", server);
        const rand = rng(seed + 1000);
        const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
        let token = 0;
        for (let step = 0; step < STEPS; step++) {
          const files = [...d.fs.files.keys()];
          const r = rand();
          if (r < 0.15 || !files.length) d.fs.set(`${pick([..."abcdefgh"])}${token}.md`, `T${++token}\n`);
          else if (r < 0.4) {
            const p = pick(files);
            d.fs.set(p, d.fs.get(p)! + `T${++token}\n`);
          } else if (r < 0.55) {
            const p = pick(files);
            const lines = d.fs.get(p)!.split("\n");
            lines[Math.floor(rand() * lines.length)] += `T${++token}`;
            d.fs.set(p, lines.join("\n"));
          } else if (r < 0.6) d.fs.del(pick(files));
          else if (r < 0.67) {
            const from = pick(files);
            const to = `r${++token}.md`;
            d.fs.move(from, to);
            if (rand() < 0.5) d.engine.noteRename(from, to);
          } else {
            if (rand() < 0.2) d.connect(server);
            flaky(d, rand, 0.12);
            await trySync(d);
          }
        }
        d.net.fault = null;
        const want = d.fs.snapshot();
        for (let i = 0; i < 2; i++) await d.sync();
        expect(d.fs.snapshot()).toEqual(want);
        const other = new Device("laptop", server);
        await other.sync();
        expect(other.fs.snapshot()).toEqual(want);
        expect(server.git("log", "--format=%b", "main")).not.toMatch(/^(C|X|K) |\(merged\)$/m);
      });
    }
  });
}
