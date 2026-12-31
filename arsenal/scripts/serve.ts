import { resolveConfinedTrackerPath } from "../src/applications/readers.ts";
import { isRetryableRecoveryError } from "../src/applications/recovery-retry.ts";
import { recoverPendingApplicationTransaction } from "../src/applications/writer.ts";
import { getMeta, META_GENERATION, syncApplications } from "../src/applications/sync.ts";
import { DatabasePathError, MissingFts5Error } from "../src/db/database.ts";
import { openWorkspaceDatabase } from "../src/db/workspace.ts";
import { repoRootFromImport } from "../src/paths.ts";
import { DEMO_ENV_FLAG, isDemoWorkspace, removeDemoWorkspace } from "../src/demo-mode.ts";
import { PortInUseError, startServer, systemCode } from "../src/server/app.ts";
import { loadConfig, UnsafeDataRootError } from "../src/server/config.ts";
import { createLiveHub } from "../src/server/events.ts";
import { appRoutes } from "../src/server/routes.ts";
import { createWorkspaceWatcher } from "../src/server/watcher.ts";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { computeWorkspaceId } from "../src/desktop/paths.ts";
import {
  DEFAULT_APP_VERSION,
  instanceIdSchema,
  shutdownTokenSchema,
} from "../src/desktop/schema.ts";
import { basename, dirname, resolve } from "node:path";

const repoRoot = repoRootFromImport(import.meta.url);

function readAppVersion(root: string): string {
  try {
    const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" && pkg.version.trim()
      ? pkg.version.trim()
      : DEFAULT_APP_VERSION;
  } catch {
    return DEFAULT_APP_VERSION;
  }
}

const appVersion = readAppVersion(repoRoot);
const envInstanceId = instanceIdSchema.safeParse(process.env.CAREER_ARSENAL_INSTANCE_ID);
const instanceId = envInstanceId.success ? envInstanceId.data : randomUUID();
const envShutdownToken = shutdownTokenSchema.safeParse(process.env.CAREER_ARSENAL_SHUTDOWN_TOKEN);
const shutdownToken = envShutdownToken.success ? envShutdownToken.data : undefined;
delete process.env.CAREER_ARSENAL_SHUTDOWN_TOKEN;
delete process.env.CAREER_ARSENAL_INSTANCE_ID;

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(process.env, repoRoot);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not read the settings.");
  process.exit(1);
}

// Demo mode is only honored for a workspace the demo launcher created and marked.
const demoRequested = process.env[DEMO_ENV_FLAG]?.trim() === "1";
const demoMode = isDemoWorkspace(process.env, config.dataRoot);
if (demoRequested && !demoMode) {
  console.error(
    "Demo mode refused to start because this workspace was not created by npm run demo. Nothing was changed.",
  );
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
/** True while retryTimer runs the loud reconcile instead of the quiet startup window reconcile. */
let retryTimerLoud = false;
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
  retryTimerLoud = true;
  const delayMs = Math.min(250 * 2 ** Math.min(attempt, 5), 5_000);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    reconcileAndBroadcast(attempt + 1);
  }, delayMs);
  retryTimer.unref?.();
};
const MAX_LEDGER_RETRIES = 12;
const reconcileAndBroadcast = (attempt = 0): void => {
  // Carry a queued quiet startup window check forward instead of dropping it.
  if (retryTimer !== null && !retryTimerLoud) quietReconcilePending = true;
  clearSyncRetry();
  if (!workspaceDb.db.isOpen || liveHub.closed) return;
  const outcome = syncWorkspace();
  if (outcome.ok) {
    // Read the generation once, so the comparison and the recorded value agree.
    const current = indexGeneration();
    const movedMeanwhile = quietReconcilePending && generationDiffers(current);
    // Keep a pending quiet check until the generation can be read, because a
    // refresh sent while reads fail can reach pages before they can reload.
    if (current !== null) quietReconcilePending = false;
    // Always broadcast a successful tracker sync to open tabs, even if a
    // transient ledger read error still needs a capped background retry.
    const broadcast = outcome.synced || !outcome.retryLedger || movedMeanwhile;
    if (broadcast) liveHub.broadcastRefresh();
    // Record the generation only when open pages were told about this state,
    // and only from a successful read.
    if (broadcast && current !== null) announcedGeneration = current;
    if (outcome.retryLedger && attempt < MAX_LEDGER_RETRIES) {
      scheduleSyncRetry(attempt);
    } else if (quietReconcilePending && current === null && retryTimer === null) {
      scheduleQuietRetry(1);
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
/**
 * Index generation last known to open pages of this server. Null until startup
 * finishes, because recovery can hold startup past the end of the window.
 */
let announcedGeneration: string | null = null;
/** True once startup has tried to record the generation, even if that read failed. */
let startupGenerationRecorded = false;
/** Set when the startup window reconcile had to wait for a pending retry. */
let quietReconcilePending = false;

/** Current index generation, or null when it cannot be read. */
const indexGeneration = (): string | null => {
  if (!workspaceDb.db.isOpen) return null;
  try {
    return getMeta(workspaceDb.db, META_GENERATION) ?? "0";
  } catch {
    return null;
  }
};

/**
 * True when the index moved since this server last announced it. An unreadable
 * generation or an unknown baseline counts as moved, so open pages refresh
 * instead of staying stale. The caller passes the one generation value it read
 * for this decision, and records that same value after it broadcasts.
 */
const generationDiffers = (current: string | null): boolean =>
  announcedGeneration === null || current === null || current !== announcedGeneration;

/**
 * Broadcasts for the startup window reconcile only when this sync changed the
 * index, or when the index generation moved since this server last announced
 * it, for example when another server sharing the index synced an edit and a
 * later restore. A dropped replay alone changes neither. An unknown baseline
 * counts as moved. When the generation cannot be read and this sync changed
 * nothing, it retries until a read succeeds, so a change made by another
 * process is not missed. If this sync changed the index, open pages already
 * refresh and the last announced generation stays, so a later check compares
 * against it.
 */
const broadcastIfIndexMoved = (synced: boolean, attempt: number): void => {
  const current = indexGeneration();
  if (current === null) {
    // Keep checking until the generation can be read, even when this sync
    // changed the index and already sent a refresh, because that refresh can
    // reach open pages while reads still fail.
    if (synced) liveHub.broadcastRefresh();
    if (retryTimer === null) scheduleQuietRetry(attempt + 1);
    // A loud retry owns the timer. Let it run the generation check afterward.
    else if (retryTimerLoud) quietReconcilePending = true;
    return;
  }
  const moved =
    announcedGeneration === null || (current !== null && current !== announcedGeneration);
  if (synced || moved) liveHub.broadcastRefresh();
  if (current !== null) announcedGeneration = current;
};

const reconcileAfterStartupWindow = (): void => {
  if (!workspaceDb.db.isOpen || liveHub.closed) return;
  // Startup has not finished recording the generation yet. Check again later.
  if (!startupGenerationRecorded) {
    if (retryTimer === null) scheduleQuietRetry(1);
    else quietReconcilePending = true;
    return;
  }
  const outcome = syncWorkspace();
  if (!outcome.ok) {
    // Keep the quiet policy on retry. A pending retry keeps running and the
    // generation check happens after it.
    if (retryTimer === null) scheduleQuietRetry(1);
    else quietReconcilePending = true;
    return;
  }
  broadcastIfIndexMoved(outcome.synced, 0);
  if (outcome.retryLedger && retryTimer === null) scheduleQuietRetry(1);
};

const scheduleQuietRetry = (attempt: number): void => {
  if (retryTimer !== null) return;
  retryTimerLoud = false;
  const delayMs = Math.min(250 * 2 ** Math.min(attempt, 5), 5_000);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (!workspaceDb.db.isOpen || liveHub.closed) return;
    if (!startupGenerationRecorded) {
      // Startup is still recovering. Wait without syncing.
      scheduleQuietRetry(attempt + 1);
      return;
    }
    const outcome = syncWorkspace();
    if (!outcome.ok) {
      scheduleQuietRetry(attempt + 1);
      return;
    }
    broadcastIfIndexMoved(outcome.synced, attempt);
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
announcedGeneration = indexGeneration();
startupGenerationRecorded = true;
if (retryTimer !== null && !retryTimerLoud) {
  // The startup window ended during recovery. Reconcile now instead of waiting
  // for the next quiet retry.
  clearSyncRetry();
  reconcileAfterStartupWindow();
}

const server = await startServer({
  port: config.port,
  staticDir: config.staticDir,
  routes: appRoutes(repoRoot, {
    liveHub,
    demo: demoMode,
    desktop: {
      instanceId,
      version: appVersion,
      workspaceId: computeWorkspaceId(config.dataRoot),
      ...(shutdownToken
        ? {
            shutdownToken,
            onShutdown: () => stop("DESKTOP_SHUTDOWN"),
          }
        : {}),
    },
    actionQueue: {
      db: workspaceDb.db,
      liveHub,
    },
    applications: {
      db: workspaceDb.db,
      workspace: {
        dataRoot: config.dataRoot,
        engineDir: config.engineDir,
        liveHub,
      },
    },
    interviews: {
      db: workspaceDb.db,
      liveHub,
    },
    leads: {
      db: workspaceDb.db,
      liveHub,
    },
    mail: {
      db: workspaceDb.db,
      liveHub,
    },
    profile: {
      dataRoot: config.dataRoot,
      engineDir: config.engineDir,
    },
    documents: {
      db: workspaceDb.db,
      dataRoot: config.dataRoot,
      liveHub,
    },
    answers: {
      db: workspaceDb.db,
      dataRoot: config.dataRoot,
      liveHub,
    },
    learn: {
      db: workspaceDb.db,
      dataRoot: config.dataRoot,
      liveHub,
    },
    platforms: {
      db: workspaceDb.db,
      dataRoot: config.dataRoot,
      liveHub,
    },
    websites: {
      dataRoot: config.dataRoot,
    },
    targeting: {
      dataRoot: config.dataRoot,
      engineDir: config.engineDir,
      liveHub,
    },
    scans: {
      db: workspaceDb.db,
      dataRoot: config.dataRoot,
    },
    tools: {
      db: workspaceDb.db,
      dataRoot: config.dataRoot,
      repoRoot,
      engineDir: config.engineDir,
      liveHub,
    },
    edit: {
      dataRoot: config.dataRoot,
      engineDir: config.engineDir,
      liveHub,
    },
    prep: {
      db: workspaceDb.db,
      dataRoot: config.dataRoot,
      repoRoot,
      engineDir: config.engineDir,
      liveHub,
    },
    ready: {
      db: workspaceDb.db,
      dataRoot: config.dataRoot,
      liveHub,
    },
    topbar: {
      db: workspaceDb.db,
      dataRoot: config.dataRoot,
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
let launcherGone = false;
function stop(signal: string): void {
  // The handlers stay on, so a second signal during the drain is ignored instead of killing the process.
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, finishing open requests...`);
  server.close().then(
    () => {
      console.log("Stopped.");
      if (launcherGone) removeDemoWorkspace(config.dataRoot);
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

// Demo mode only: the launcher starts this server with an IPC channel. If the
// launcher goes away (closed terminal or hard kill), the channel disconnects,
// so stop the server and delete the throwaway demo workspace.
if (demoMode && typeof process.send === "function") {
  process.on("disconnect", () => {
    launcherGone = true;
    stop("Demo launcher closed");
    // Safety net if open connections keep the drain from finishing.
    setTimeout(() => {
      removeDemoWorkspace(config.dataRoot);
      process.exit(0);
    }, 5000).unref();
  });
}
