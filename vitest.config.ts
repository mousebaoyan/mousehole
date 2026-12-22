import { loadEnv } from "vite";
import { configDefaults, defineConfig } from "vitest/config";

Object.assign(process.env, loadEnv("test", import.meta.dirname, ""));

export default defineConfig({
  // `~` in the pages' files.
  resolve: { tsconfigPaths: true },
  test: {
    globalSetup: "test/global-setup.ts",
    setupFiles: "test/setup.ts",
    // Only for a test that hangs: the longest take seconds against the database, more when the
    // machine is busy.
    testTimeout: 30_000,
    // The browser tests run with Playwright.
    exclude: [...configDefaults.exclude, "e2e/**"],
  },
});
