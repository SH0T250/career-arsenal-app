import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { z } from "zod";

/**
 * Real-browser tests. Playwright starts the app with npm start's own script on
 * 127.0.0.1 and a test port, runs Chromium headless, and stops the server when
 * the run ends. E2E_PORT picks another port if 7787 is taken.
 */
// A blank value means "not set", as in arsenal/src/server/config.ts.
const blankToUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;
const port = z
  .preprocess(blankToUndefined, z.coerce.number().int().min(1024).max(65535).default(7787))
  .parse(process.env.E2E_PORT);
const baseURL = `http://127.0.0.1:${port}`;
const inCi = process.env.CI === "true";

// Isolate the e2e server from any developer workspace or checkout marker.
export const E2E_DATA_ROOT = join(tmpdir(), "career-arsenal-playwright-data");
mkdirSync(join(E2E_DATA_ROOT, "data"), { recursive: true });

export default defineConfig({
  testDir: "e2e",
  globalTeardown: "./e2e/global-teardown.ts",
  fullyParallel: true,
  forbidOnly: inCi,
  retries: 0,
  timeout: 30_000,
  reporter: inCi ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "node arsenal/scripts/serve.ts",
    url: `${baseURL}/api/health`,
    env: { PORT: String(port), CAREER_OPS_ROOT: E2E_DATA_ROOT },
    reuseExistingServer: false,
    timeout: 30_000,
    stdout: "ignore",
    stderr: "pipe",
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
  },
});
