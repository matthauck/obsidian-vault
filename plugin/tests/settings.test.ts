// Opening the settings tab must not hang Obsidian.
import { expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ thens: 0, descs: [] as string[] }));

vi.mock("obsidian", () => {
  /** Like Obsidian's, it has a then() that calls back with itself. */
  class Setting {
    setName() { return this; }
    setDesc(d: string) { seen.descs.push(d); return this; }
    addText() { return this; }
    addTextArea() { return this; }
    addButton() { return this; }
    then(cb: (s: this) => unknown) {
      // (Obsidian's has no limit; without one a failure would hang the test.)
      if (++seen.thens < 100) cb(this);
      return this;
    }
  }
  class PluginSettingTab {
    containerEl = { empty() {} };
  }
  return { Setting, PluginSettingTab, Notice: class {} };
});

import { DEFAULT_SETTINGS, SettingsTab } from "../src/obsidian/settings";

it("shows the status without a promise waiting for a Setting", async () => {
  const plugin = { settings: { ...DEFAULT_SETTINGS }, describe: async () => "the status" };
  new SettingsTab({} as never, plugin as never).display();
  await new Promise((r) => setTimeout(r, 20));
  expect(seen.descs).toContain("the status");
  expect(seen.thens).toBe(0);
});
