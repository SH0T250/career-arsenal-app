import { statSync, watch, type FSWatcher } from "node:fs";
import { join, resolve } from "node:path";

/** Default debounce window for collapsing rapid filesystem bursts into one refresh. */
export const DEFAULT_DEBOUNCE_MS = 200;

/** Workspace subdirectories watched recursively for live updates when they exist. */
export const WATCHED_DIRS = ["data", "reports", "output", "modes"] as const;

/** Root-level workspace files watched when present. */
export const WATCHED_FILES = ["cv.md", "CLAUDE.md"] as const;

const WATCHED_DIR_SET = new Set<string>(WATCHED_DIRS);
const WATCHED_FILE_SET = new Set<string>(WATCHED_FILES);

export interface WorkspaceWatcherOptions {
  dataRoot: string;
  debounceMs?: number;
  onChange: () => void;
}

export interface WorkspaceWatcher {
  /** Number of active filesystem watchers. */
  readonly watchedCount: number;
  /** Stops all watchers and cancels any pending debounce timer. Safe to call twice. */
  close: () => void;
}

interface DirIdentity {
  dev: bigint;
  ino: bigint;
}

interface WatchedEntry {
  watcher: FSWatcher;
  identity: DirIdentity;
}

function dirIdentity(path: string): DirIdentity | null {
  try {
    const stats = statSync(path, { bigint: true });
    if (!stats.isDirectory()) return null;
    return { dev: stats.dev, ino: stats.ino };
  } catch {
    return null;
  }
}

/** True when any path segment starts with a dot (e.g. .arsenal/arsenal.db-wal or .DS_Store). */
export function hasHiddenSegment(filename: string): boolean {
  return filename.split(/[\\/]/).some((segment) => segment.startsWith("."));
}

/**
 * Watches the workspace folders under dataRoot using Node's built-in fs.watch.
 * Missing folders are skipped safely. Subdirectories are watched recursively,
 * hidden path segments such as .arsenal are ignored, and deleted/recreated
 * directories are reconciled by inode so updates never go stale.
 */
export function createWorkspaceWatcher(options: WorkspaceWatcherOptions): WorkspaceWatcher {
  const root = resolve(options.dataRoot);
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const watchers = new Map<string, WatchedEntry>();
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = (): void => {
    if (closed) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (!closed) options.onChange();
    }, debounceMs);
    timer.unref();
  };

  const dropWatcher = (key: string): void => {
    const entry = watchers.get(key);
    if (!entry) return;
    watchers.delete(key);
    try {
      entry.watcher.close();
    } catch {
      // Ignore double-close errors.
    }
  };

  const reconcileSubdir = (name: string): void => {
    if (closed) return;
    const key = `dir:${name}`;
    const dirPath = join(root, name);
    const id = dirIdentity(dirPath);
    const existing = watchers.get(key);

    if (id === null) {
      if (existing) dropWatcher(key);
      return;
    }
    if (existing && existing.identity.dev === id.dev && existing.identity.ino === id.ino) {
      return;
    }
    if (existing) dropWatcher(key);

    let watcher: FSWatcher;
    try {
      watcher = watch(dirPath, { persistent: false, recursive: true }, (_eventType, filename) => {
        if (closed) return;
        const rel = typeof filename === "string" ? filename : null;
        if (rel !== null && hasHiddenSegment(rel)) return;
        schedule();
      });
    } catch {
      return;
    }
    watcher.on("error", () => dropWatcher(key));
    watchers.set(key, { watcher, identity: id });
  };

  const reconcileAllSubdirs = (): void => {
    for (const dir of WATCHED_DIRS) reconcileSubdir(dir);
  };

  // Watch dataRoot non-recursively to detect root tracked files and watched dir create/delete/replace.
  const rootId = dirIdentity(root);
  if (rootId !== null) {
    try {
      const rootWatcher = watch(root, { persistent: false }, (_eventType, filename) => {
        if (closed) return;
        const name = typeof filename === "string" ? filename : null;
        if (name === null) {
          reconcileAllSubdirs();
          schedule();
          return;
        }
        if (hasHiddenSegment(name)) return;
        if (WATCHED_DIR_SET.has(name)) {
          reconcileSubdir(name);
          schedule();
          return;
        }
        if (WATCHED_FILE_SET.has(name)) {
          schedule();
        }
      });
      rootWatcher.on("error", () => dropWatcher("root"));
      watchers.set("root", { watcher: rootWatcher, identity: rootId });
    } catch {
      // Unreadable root: skip safely instead of crashing startup.
    }
  }

  reconcileAllSubdirs();

  return {
    get watchedCount(): number {
      return watchers.size;
    },
    close(): void {
      if (closed) return;
      closed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const key of [...watchers.keys()]) {
        dropWatcher(key);
      }
    },
  };
}
