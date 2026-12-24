import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { launcherLockSchema, launcherStateSchema, type LauncherState } from "./schema.ts";

export type ReadStateResult =
  | { readonly kind: "ok"; readonly state: LauncherState }
  | { readonly kind: "missing" }
  | { readonly kind: "corrupt" };

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

export function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(dirPath, 0o700);
    } catch {
      // Best-effort tightening on existing directories.
    }
  }
}

export function readLauncherState(stateFile: string): ReadStateResult {
  let rawText: string;
  try {
    rawText = readFileSync(stateFile, "utf8");
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") return { kind: "missing" };
    return { kind: "corrupt" };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return { kind: "corrupt" };
  }

  const parsed = launcherStateSchema.safeParse(parsedJson);
  if (!parsed.success) return { kind: "corrupt" };
  return { kind: "ok", state: parsed.data };
}

/**
 * Atomically writes launcher-state.json using temp file + rename and 0600 permissions on POSIX.
 */
export function writeLauncherState(stateFile: string, state: LauncherState): void {
  const validated = launcherStateSchema.parse(state);
  ensurePrivateDir(dirname(stateFile));
  const suffix = randomBytes(6).toString("hex");
  const tmpFile = `${stateFile}.tmp.${process.pid}.${suffix}`;
  const payload = `${JSON.stringify(validated, null, 2)}\n`;
  try {
    writeFileSync(tmpFile, payload, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        chmodSync(tmpFile, 0o600);
      } catch {
        // Ignore if filesystem does not support POSIX chmod.
      }
    }
    renameSync(tmpFile, stateFile);
  } catch (error) {
    try {
      unlinkSync(tmpFile);
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
}

export function removeLauncherState(stateFile: string): void {
  try {
    unlinkSync(stateFile);
  } catch (error: unknown) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    // EPERM means the process exists but belongs to another user/privilege level.
    return errorCode(error) === "EPERM";
  }
}

export interface AcquireLockOptions {
  readonly timeoutMs?: number;
  readonly staleMs?: number;
  readonly pollMs?: number;
  readonly now?: () => number;
  readonly isPidAliveFn?: (pid: number) => boolean;
}

function isLockStale(
  lockFile: string,
  staleMs: number,
  nowMs: number,
  isPidAliveFn: (pid: number) => boolean,
): boolean {
  try {
    const raw: unknown = JSON.parse(readFileSync(lockFile, "utf8"));
    const parsed = launcherLockSchema.safeParse(raw);
    if (!parsed.success) return true;
    if (!isPidAliveFn(parsed.data.pid)) return true;
    const acquiredMs = Date.parse(parsed.data.acquiredAt);
    if (!Number.isFinite(acquiredMs)) return true;
    return nowMs - acquiredMs > staleMs;
  } catch (error: unknown) {
    // ENOENT means lock was just released; corrupt JSON means stale.
    return errorCode(error) !== "ENOENT";
  }
}

/**
 * Acquires a short-lived exclusive lock file so two quick double-clicks never
 * race to spawn duplicate servers.
 */
export async function acquireLauncherLock(
  lockFile: string,
  options: AcquireLockOptions = {},
): Promise<() => void> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const staleMs = options.staleMs ?? 45_000;
  const pollMs = options.pollMs ?? 100;
  const now = options.now ?? (() => Date.now());
  const aliveCheck = options.isPidAliveFn ?? isPidAlive;

  ensurePrivateDir(dirname(lockFile));
  const deadline = now() + timeoutMs;

  for (;;) {
    try {
      const fd = openSync(lockFile, "wx", 0o600);
      try {
        const body = JSON.stringify({
          pid: process.pid,
          acquiredAt: new Date(now()).toISOString(),
        });
        writeFileSync(fd, `${body}\n`, "utf8");
      } finally {
        closeSync(fd);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          unlinkSync(lockFile);
        } catch (error: unknown) {
          if (errorCode(error) !== "ENOENT") throw error;
        }
      };
    } catch (error: unknown) {
      if (errorCode(error) !== "EEXIST") throw error;
      if (isLockStale(lockFile, staleMs, now(), aliveCheck)) {
        try {
          unlinkSync(lockFile);
        } catch (unlinkErr: unknown) {
          if (errorCode(unlinkErr) !== "ENOENT") throw unlinkErr;
        }
        continue;
      }
      if (now() >= deadline) {
        throw new Error(
          "Timed out waiting for another Career Arsenal launcher operation to finish.",
          {
            cause: error,
          },
        );
      }
      await new Promise<void>((resolveWait) => {
        setTimeout(resolveWait, pollMs);
      });
    }
  }
}
