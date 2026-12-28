import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Tests of the real adapter run on a model of Obsidian over a real folder.
  resolve: { alias: { obsidian: resolve(import.meta.dirname, "tests/obsidian.ts") } },
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
