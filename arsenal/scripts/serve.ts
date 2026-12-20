import { resolveConfinedTrackerPath } from "../src/applications/readers.ts";
import { isRetryableRecoveryError } from "../src/applications/recovery-retry.ts";
import { recoverPendingApplicationTransaction } from "../src/applications/writer.ts";
import { getMeta, META_GENERATION, syncApplications } from "../src/applications/sync.ts";
import { DatabasePathError, MissingFts5Error } from "../src/db/database.ts";
import { openWorkspaceDatabase } from "../src/db/workspace.ts";
import { repoRootFromImport } from "../src/paths.ts";
import { PortInUseError, startServer, systemCode } from "../src/server/app.ts";
import { loadConfig, UnsafeDataRootError } from "../src/server/config.ts";
import { createLiveHub } from "../src/server/events.ts";
import { appRoutes } from "../src/server/routes.ts";
import { createWorkspaceWatcher } from "../src/server/watcher.ts";
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

const repoRoot = repoRootFromImport(import.meta.url);

let config;
try {
  config = loadConfig(process.env, repoRoot);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not read the settings.");
  process.exit(1);
}

let workspaceDb;
try {
  workspaceDb = openWorkspaceDatabase(
    {
      dataRoot: config.dataRoot,
      engineDir: config.engineDir,
    },
    process.env,
  );
} catch (error) {
  if (error instanceof MissingFts5Error || error instanceof UnsafeDataRootError) {
    console.error(error.message);
  } else if (error instanceof DatabasePathError) {
    console.error(error.safeMessage);
  } else {
    const code = systemCode(error);
    console.error(`Could not open the local database${code ? ` (${code})` : ""}.`);
  }
  process.exit(1);
}

const syncWorkspace = (): { ok: boolean; synced: boolean; retryLedger: boolean } => {
  if (!workspaceDb.db.isOpen) return { ok: false, synced: false, retryLedger: false };
  try {
    const result = syncApplications(workspaceDb.db, {
      dataRoot: config.dataRoot,
      engineDir: config.engineDir,
    });
    if (result.error === "read_failed") {
      console.error(
        `Applications index sync could not read the workspace${result.errorCode ? ` (${result.errorCode})` : ""}; keeping the last good index.`,
      );
      return { ok: false, synced: false, retryLedger: false };
    }
    return {
      ok: true,
      synced: result.synced,
      retryLedger: result.ledgerReadFailed === true,
    };
  } catch (error) {
    const code = systemCode(error);
    console.error(`Applications index sync failed${code ? ` (${code})` : ""}.`);
    return { ok: false, synced: false, retryLedger: false };
  }
};

const liveHub = createLiveHub();
// Watch first, then build the index, so a change made during startup is not missed.
// Also watch the folder that holds the tracker (and its sibling ledger), which
// can be outside data/ when CAREER_OPS_TRACKER points elsewhere in the data root.
function trackerWatchTargets(
  dataRoot: string,
  engineDir: string,
): { dirs: string[]; rootFiles: string[] } {
  try {
    const resolved = resolveConfinedTrackerPath({ dataRoot, engineDir });
    if (resolved.kind !== "ok") return { dirs: [], rootFiles: [] };
    // Watch both the folder the tracker path names and the real folder it
    // points to, because the ledger is read from the real folder.
    const written = dirname(resolved.path);
    let real = written;
    try {
      real = resolved.exists ? dirname(realpathSync.native(resolved.path)) : written;
    } catch {
      real = written;
    }
    const root = resolve(dataRoot);
    const dirs = [written, real];
    const rootFiles: string[] = [];
    for (const dir of dirs) {
      if (dir === root) {
        rootFiles.push(basename(resolved.path), "status-log.tsv");
      }
    }
    return { dirs, rootFiles };
  } catch {
    return { dirs: [], rootFiles: [] };
  }
}

const trackerWatch = trackerWatchTargets(config.dataRoot, config.engineDir);
let retryTimer: ReturnType<typeof setTimeout> | null = null;
const clearSyncRetry = (): void => {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
};
let recoveryPending = false;
let recoveryInFlight = false;
let recoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;
let recoveryAttempt = 0;
const scheduleRecoveryRetry = (): void => {
  if (recoveryRetryTimer !== null) return;
  const delayMs = Math.min(250 * 2 ** Math.min(recoveryAttempt, 5), 5_000);
  recoveryAttempt += 1;
  recoveryRetryTimer = setTimeout(() => {
    recoveryRetryTimer = null;
    runRecovery();
  }, delayMs);
  recoveryRetryTimer.unref?.();
};
// Recovery runs independently of the index sync, so a recovery that keeps
// failing never stops SQLite from following applications.md on disk.
const runRecovery = (): void => {
  if (!recoveryPending || recoveryInFlight) return;
  if (!workspaceDb.db.isOpen || liveHub.closed) return;
  recoveryPending = false;
  recoveryInFlight = true;
  recoverPendingApplicationTransaction({
    dataRoot: config.dataRoot,
    engineDir: config.engineDir,
  }).then(
    () => {
      recoveryInFlight = false;
      recoveryAttempt = 0;
      reconcileAndBroadcast(0);
    },
    (error: unknown) => {
      recoveryInFlight = false;
      const code = systemCode(error);
      console.error(`Pending tracker transaction recovery failed${code ? ` (${code})` : ""}.`);
      if (isRetryableRecoveryError(error)) {
        recoveryPending = true;
        scheduleRecoveryRetry();
      }
    },
  );
};
const scheduleSyncRetry = (attempt: number): void => {
  const delayMs = Math.min(250 * 2 ** Math.min(attempt, 5), 5_000);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    reconcileAndBroadcast(attempt + 1);
  }, delayMs);
  retryTimer.unref?.();
};
const MAX_LEDGER_RETRIES = 12;
const reconcileAndBroadcast = (attempt = 0): void => {
  clearSyncRetry();
  if (!workspaceDb.db.isOpen || liveHub.closed) return;
  const outcome = syncWorkspace();
  if (outcome.ok) {
    // Always broadcast a successful tracker sync to open tabs, even if a
    // transient ledger read error still needs a capped background retry.
    if (outcome.synced || !outcome.retryLedger) {
      liveHub.broadcastRefresh();
    }
    if (outcome.retryLedger && attempt < MAX_LEDGER_RETRIES) {
      scheduleSyncRetry(attempt);
    }
    return;
  }
  scheduleSyncRetry(attempt);
};

/**
 * Startup window reconcile. Another writer can change a file and restore it
 * while a replayed burst was dropped, so the index is synced again. Clients
 * hear about it only when the sync changed the indexed data, so a dropped
 * replay alone never makes open pages reload.
 */
const reconcileAfterStartupWindow = (): void => {
  if (!workspaceDb.db.isOpen || liveHub.closed) return;
  const outcome = syncWorkspace();
  if (!outcome.ok) {
    // Keep the quiet policy on retry, and never replace a pending retry timer.
    if (retryTimer === null) scheduleQuietRetry(1);
    return;
  }
  // Broadcast when this sync changed the index, or when the index generation
  // moved since startup, for example when another server sharing the index
  // synced an edit and a later restore. A dropped replay alone changes neither.
  if (outcome.synced || indexGeneration() !== startupGeneration) liveHub.broadcastRefresh();
  if (outcome.retryLedger && retryTimer === null) scheduleQuietRetry(1);
};

const scheduleQuietRetry = (attempt: number): void => {
  if (retryTimer !== null) return;
  const delayMs = Math.min(250 * 2 ** Math.min(attempt, 5), 5_000);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (!workspaceDb.db.isOpen || liveHub.closed) return;
    const outcome = syncWorkspace();
    if (!outcome.ok) {
      scheduleQuietRetry(attempt + 1);
      return;
    }
    if (outcome.synced || indexGeneration() !== startupGeneration) liveHub.broadcastRefresh();
    if (outcome.retryLedger && attempt < MAX_LEDGER_RETRIES) scheduleQuietRetry(attempt + 1);
  }, delayMs);
  retryTimer.unref?.();
};

const watcher = createWorkspaceWatcher({
  dataRoot: config.dataRoot,
  extraDirs: trackerWatch.dirs,
  extraRootFiles: trackerWatch.rootFiles,
  onChange: () => {
    reconcileAndBroadcast(0);
  },
  onStartupWindowEnd: () => {
    reconcileAfterStartupWindow();
  },
});

// Replay any interrupted two-file commit before the initial index build.
try {
  await recoverPendingApplicationTransaction({
    dataRoot: config.dataRoot,
    engineDir: config.engineDir,
  });
} catch (error) {
  const code = systemCode(error);
  console.error(`Pending tracker transaction recovery failed${code ? ` (${code})` : ""}.`);
  if (isRetryableRecoveryError(error)) {
    recoveryPending = true;
  }
}

const indexGeneration = (): string =>
  workspaceDb.db.isOpen ? (getMeta(workspaceDb.db, META_GENERATION) ?? "0") : "0";

// Initial index build before accepting HTTP traffic. If it fails or hits a
// transient ledger error, keep retrying with capped backoff through the same
// coordinator the watcher uses.
const initialSync = syncWorkspace();
if (!initialSync.ok || initialSync.retryLedger) {
  reconcileAndBroadcast(0);
}
if (recoveryPending) {
  scheduleRecoveryRetry();
}
const startupGeneration = indexGeneration();

const server = await startServer({
  port: config.port,
  staticDir: config.staticDir,
  routes: appRoutes(repoRoot, {
    liveHub,
    applications: {
      db: workspaceDb.db,
      workspace: {
        dataRoot: config.dataRoot,
        engineDir: config.engineDir,
        liveHub,
      },
    },
    getStatus: () => ({
      ok: true,
      live: !liveHub.closed && watcher.watchedCount > 0,
      dbReady: workspaceDb.db.isOpen,
      watchedCount: watcher.watchedCount,
      lastChangeAt: liveHub.lastChangeAt,
    }),
  }),
  onBeforeClose: () => {
    clearSyncRetry();
    if (recoveryRetryTimer !== null) {
      clearTimeout(recoveryRetryTimer);
      recoveryRetryTimer = null;
    }
    watcher.close();
    liveHub.close();
  },
  onAfterClose: () => {
    workspaceDb.close();
  },
}).catch((error: unknown) => {
  watcher.close();
  liveHub.close();
  workspaceDb.close();
  // Our port message is plain words. Any other error prints a system code only, never a path.
  const code = systemCode(error);
  console.error(
    error instanceof PortInUseError
      ? error.message
      : `Could not start the server${code ? ` (${code})` : ""}.`,
  );
  process.exit(1);
});

console.log(`Career Arsenal is running at ${server.url}  (Ctrl+C to stop)`);

let stopping = false;
function stop(signal: string): void {
  // The handlers stay on, so a second signal during the drain is ignored instead of killing the process.
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, finishing open requests...`);
  server.close().then(
    () => {
      console.log("Stopped.");
      process.exit(0);
    },
    () => {
      console.error("Stopped with an error.");
      process.exit(1);
    },
  );
}

process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
