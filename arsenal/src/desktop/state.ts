import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { launcherLockSchema, launcherStateSchema, type LauncherState } from "./schema.ts";

export type ReadStateResult =
  | { readonly kind: "ok"; readonly state: LauncherState }
  | { readonly kind: "missing" }
  | { readonly kind: "corrupt" };

const LOCK_WRITE_GRACE_MS = 2_000;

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
 * Atomically writes launcher state using temp file + rename and 0600 permissions on POSIX.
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
  let rawText: string;
  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockFile).mtimeMs;
    rawText = readFileSync(lockFile, "utf8");
  } catch (error: unknown) {
    return errorCode(error) !== "ENOENT";
  }

  // A brand-new empty or partial file may still be mid-write by its creator.
  if (!rawText.trim()) {
    return nowMs - mtimeMs > LOCK_WRITE_GRACE_MS;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return nowMs - mtimeMs > LOCK_WRITE_GRACE_MS;
  }

  const parsed = launcherLockSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return nowMs - mtimeMs > LOCK_WRITE_GRACE_MS;
  }
  if (!isPidAliveFn(parsed.data.pid)) return true;
  const acquiredMs = Date.parse(parsed.data.acquiredAt);
  if (!Number.isFinite(acquiredMs)) return true;
  return nowMs - acquiredMs > staleMs;
}

function tryReclaimStaleLock(lockFile: string): void {
  // Atomically rename away first so two contenders never unlink a third party's fresh lock.
  const reclaimed = `${lockFile}.reclaim.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    renameSync(lockFile, reclaimed);
  } catch {
    return;
  }
  try {
    unlinkSync(reclaimed);
  } catch {
    // Ignore cleanup errors on the reclaimed copy.
  }
}

/**
 * Acquires a short-lived exclusive lock file so two quick double-clicks never
 * race to spawn duplicate servers. Default timeout exceeds the 30 s server
 * startup window so a second double-click waits and reuses the new server.
 */
export async function acquireLauncherLock(
  lockFile: string,
  options: AcquireLockOptions = {},
): Promise<() => void> {
  const timeoutMs = options.timeoutMs ?? 35_000;
  const staleMs = options.staleMs ?? 45_000;
  const pollMs = options.pollMs ?? 100;
  const now = options.now ?? (() => Date.now());
  const aliveCheck = options.isPidAliveFn ?? isPidAlive;

  ensurePrivateDir(dirname(lockFile));
  const deadline = now() + timeoutMs;

  for (;;) {
    const token = randomBytes(12).toString("hex");
    try {
      const fd = openSync(lockFile, "wx", 0o600);
      try {
        const body = JSON.stringify({
          pid: process.pid,
          acquiredAt: new Date(now()).toISOString(),
          token,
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
          const current = launcherLockSchema.safeParse(JSON.parse(readFileSync(lockFile, "utf8")));
          if (current.success && current.data.token !== token) {
            return;
          }
          unlinkSync(lockFile);
        } catch (error: unknown) {
          if (errorCode(error) !== "ENOENT") {
            // Do not crash release on transient read error.
          }
        }
      };
    } catch (error: unknown) {
      if (errorCode(error) !== "EEXIST") throw error;
      if (now() >= deadline) {
        throw new Error(
          "Timed out waiting for another Career Arsenal launcher operation to finish.",
          { cause: error },
        );
      }
      if (isLockStale(lockFile, staleMs, now(), aliveCheck)) {
        tryReclaimStaleLock(lockFile);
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
