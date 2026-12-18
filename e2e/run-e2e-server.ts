import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Playwright webServer wrapper: allocates a unique temp CAREER_OPS_ROOT per run,
 * starts serve.ts inside it, forwards termination signals, and deletes the temp
 * folder only AFTER serve.ts exits (avoiding Windows EBUSY on open SQLite files).
 */
const tempRoot = mkdtempSync(join(tmpdir(), "career-arsenal-e2e-"));
mkdirSync(join(tempRoot, "data"), { recursive: true });

const child = spawn(process.execPath, ["arsenal/scripts/serve.ts"], {
  stdio: "inherit",
  env: {
    ...process.env,
    CAREER_OPS_ROOT: tempRoot,
  },
});

const cleanup = (): void => {
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors on forced termination.
  }
};

const forward = (signal: NodeJS.Signals): void => {
  if (!child.killed) child.kill(signal);
};

process.on("SIGINT", () => forward("SIGINT"));
process.on("SIGTERM", () => forward("SIGTERM"));

child.on("exit", (code) => {
  cleanup();
  process.exit(code ?? 0);
});

child.on("error", () => {
  cleanup();
  process.exit(1);
});
