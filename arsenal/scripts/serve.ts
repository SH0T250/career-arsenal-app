import { resolveConfinedTrackerPath } from "../src/applications/readers.ts";
import { syncApplications } from "../src/applications/sync.ts";
import { DatabasePathError, MissingFts5Error } from "../src/db/database.ts";
import { openWorkspaceDatabase } from "../src/db/workspace.ts";
import { repoRootFromImport } from "../src/paths.ts";
import { PortInUseError, startServer, systemCode } from "../src/server/app.ts";
import { loadConfig, UnsafeDataRootError } from "../src/server/config.ts";
import { createLiveHub } from "../src/server/events.ts";
import { appRoutes } from "../src/server/routes.ts";
import { createWorkspaceWatcher } from "../src/server/watcher.ts";
import { dirname } from "node:path";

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

const syncWorkspace = (): void => {
  if (!workspaceDb.db.isOpen) return;
  try {
    const result = syncApplications(workspaceDb.db, {
      dataRoot: config.dataRoot,
      engineDir: config.engineDir,
    });
    if (result.error === "read_failed") {
      console.error(
        `Applications index sync could not read the workspace${result.errorCode ? ` (${result.errorCode})` : ""}; keeping the last good index.`,
      );
    }
  } catch (error) {
    const code = systemCode(error);
    console.error(`Applications index sync failed${code ? ` (${code})` : ""}.`);
  }
};

const liveHub = createLiveHub();
// Watch first, then build the index, so a change made during startup is not missed.
// Also watch the folder that holds the tracker (and its sibling ledger), which
// can be outside data/ when CAREER_OPS_TRACKER points elsewhere in the data root.
function trackerWatchDirs(dataRoot: string, engineDir: string): string[] {
  try {
    const resolved = resolveConfinedTrackerPath({
      dataRoot,
      engineDir,
    });
    return resolved.kind === "ok" ? [dirname(resolved.path)] : [];
  } catch {
    return [];
  }
}

const watcher = createWorkspaceWatcher({
  dataRoot: config.dataRoot,
  extraDirs: trackerWatchDirs(config.dataRoot, config.engineDir),
  onChange: () => {
    syncWorkspace();
    liveHub.broadcastRefresh();
  },
});

// Initial index build before accepting HTTP traffic.
syncWorkspace();

const server = await startServer({
  port: config.port,
  staticDir: config.staticDir,
  routes: appRoutes(repoRoot, {
    liveHub,
    applications: {
      db: workspaceDb.db,
      dataRoot: config.dataRoot,
      engineDir: config.engineDir,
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
