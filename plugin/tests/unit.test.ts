import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { gitBlobSha1, sha256Hex } from "../src/core/hash";
import { globToRegExp, makeIgnore } from "../src/core/ignore";
import { enc } from "./helpers";

describe("hashes", () => {
  it("match git and sha256sum", async () => {
    const text = "hello\nworld\n";
    const git = execFileSync("git", ["hash-object", "--stdin"], { input: text }).toString().trim();
    expect(await gitBlobSha1(enc(text))).toBe(git);
    expect(await gitBlobSha1(enc(""))).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    expect(await sha256Hex(enc("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("ignore rules", () => {
  const ig = makeIgnore(".obsidian", ["Private/", "*.tmp", "Daily/**/draft-*.md"]);
  it.each([
    ["Notes/a.md", false],
    [".obsidian/app.json", false],
    [".obsidian/plugins/dataview/main.js", false],
    [".obsidian/workspace.json", true],
    [".obsidian/workspace-mobile.json", true],
    [".obsidian/plugins/vaultsync/data.json", true],
    [".obsidian/plugins/vaultsync/state.json", true],
    [".obsidian/cache/x", true],
    [".trash/old.md", true],
    [".git/config", true],
    ["Notes/.hidden.md", true],
    [".DS_Store", true],
    ["Folder/.DS_Store", true],
    ["a.md.icloud", true],
    [".gitattributes", true],
    ["Private/secret.md", true],
    ["Privateer.md", false],
    ["x/y.tmp", true],
    ["Daily/2026/12/draft-1.md", true],
    ["Daily/2026/12/final.md", false],
  ])("%s -> %s", (p, want) => {
    expect(ig(p)).toBe(want);
  });

  it("globs", () => {
    expect(globToRegExp("a/*.md").test("a/b.md")).toBe(true);
    expect(globToRegExp("a/*.md").test("a/b/c.md")).toBe(false);
    expect(globToRegExp("a/**").test("a/b/c.md")).toBe(true);
  });
});
