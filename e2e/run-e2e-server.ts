import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Playwright webServer wrapper: sweeps stale e2e temp workspaces from any
 * prior force-killed Windows run, allocates a unique temp CAREER_OPS_ROOT,
 * starts serve.ts inside it, forwards termination signals, and deletes the
 * temp folder only AFTER serve.ts exits (avoiding Windows EBUSY on SQLite).
 */
const TEMP_PREFIX = "career-arsenal-e2e-";
const STALE_MS = 60 * 60 * 1000;

function sweepStaleTempDirs(): void {
  const base = tmpdir();
  const cutoff = Date.now() - STALE_MS;
  try {
    for (const name of readdirSync(base)) {
      if (!name.startsWith(TEMP_PREFIX)) continue;
      const full = join(base, name);
      try {
        if (statSync(full).mtimeMs < cutoff) rmSync(full, { recursive: true, force: true });
      } catch {
        // Skip busy or vanished entries.
      }
    }
  } catch {
    // Ignore temp dir listing errors.
  }
}

sweepStaleTempDirs();
const tempRoot = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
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
  process.exit(code ?? 1);
});

child.on("error", () => {
  cleanup();
  process.exit(1);
});
