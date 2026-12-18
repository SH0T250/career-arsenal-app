import { existsSync, statSync, watch, type FSWatcher } from "node:fs";
import { join, resolve } from "node:path";

/** Default debounce window for collapsing rapid filesystem bursts into one refresh. */
export const DEFAULT_DEBOUNCE_MS = 200;

/** Workspace subdirectories watched for live updates when they exist. */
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

function isDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Watches the workspace folders under dataRoot using Node's built-in fs.watch.
 * Missing folders are skipped safely. Rapid bursts collapse into one onChange
 * callback after debounceMs. Ignores hidden folders such as .arsenal so SQLite
 * writes never cause self-refresh loops.
 */
export function createWorkspaceWatcher(options: WorkspaceWatcherOptions): WorkspaceWatcher {
  const root = resolve(options.dataRoot);
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const watchers = new Map<string, FSWatcher>();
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

  const attachDirWatcher = (key: string, dirPath: string, filterRootOnly: boolean): void => {
    if (closed || watchers.has(key) || !isDirectory(dirPath)) return;
    let watcher: FSWatcher;
    try {
      watcher = watch(dirPath, { persistent: false }, (_eventType, filename) => {
        if (closed) return;
        const name = typeof filename === "string" ? filename : null;
        if (name !== null && name.startsWith(".")) return;
        if (filterRootOnly) {
          if (name === null) return;
          if (WATCHED_DIR_SET.has(name)) {
            attachDirWatcher(`dir:${name}`, join(root, name), false);
            schedule();
            return;
          }
          if (!WATCHED_FILE_SET.has(name)) return;
        }
        schedule();
      });
    } catch {
      // Missing or unreadable folder: skip safely instead of crashing startup.
      return;
    }
    watcher.on("error", () => {
      watchers.delete(key);
      try {
        watcher.close();
      } catch {
        // Ignore double-close errors.
      }
    });
    watchers.set(key, watcher);
  };

  // Watch dataRoot itself only to pick up root tracked files and newly created watched dirs.
  attachDirWatcher("root", root, true);
  for (const dir of WATCHED_DIRS) {
    attachDirWatcher(`dir:${dir}`, join(root, dir), false);
  }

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
      for (const watcher of watchers.values()) {
        try {
          watcher.close();
        } catch {
          // Ignore close faults during teardown.
        }
      }
      watchers.clear();
    },
  };
}
