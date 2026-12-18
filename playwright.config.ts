import { defineConfig, devices } from "@playwright/test";
import { z } from "zod";

/**
 * Real-browser tests. Playwright starts the app via e2e/run-e2e-server.ts on
 * 127.0.0.1 and a test port inside a unique temporary workspace, runs Chromium
 * headless, stops the server, and removes the temporary workspace after exit.
 * E2E_PORT picks another port if 7787 is taken.
 */
// A blank value means "not set", as in arsenal/src/server/config.ts.
const blankToUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;
const port = z
  .preprocess(blankToUndefined, z.coerce.number().int().min(1024).max(65535).default(7787))
  .parse(process.env.E2E_PORT);
const baseURL = `http://127.0.0.1:${port}`;
const inCi = process.env.CI === "true";

export default defineConfig({
  testDir: "e2e",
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
    command: "node e2e/run-e2e-server.ts",
    url: `${baseURL}/api/health`,
    env: { PORT: String(port) },
    reuseExistingServer: false,
    timeout: 30_000,
    stdout: "ignore",
    stderr: "pipe",
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
  },
});
