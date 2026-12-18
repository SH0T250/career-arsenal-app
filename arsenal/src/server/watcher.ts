import { lstatSync, readdirSync, watch, type FSWatcher } from "node:fs";
import { join, resolve, sep } from "node:path";
import { systemCode } from "./app.ts";

/** Default debounce window for collapsing rapid filesystem bursts into one refresh. */
export const DEFAULT_DEBOUNCE_MS = 200;

/** Maximum wait before firing a refresh during a continuous stream of writes. */
export const DEFAULT_MAX_WAIT_MS = 1000;

/** Safety bounds for guarded directory traversal. */
const MAX_WATCH_DEPTH = 10;
const MAX_WATCHERS = 256;

/** Workspace subdirectories watched for live updates when they exist. */
export const WATCHED_DIRS = ["data", "reports", "output", "modes"] as const;

/** Root-level workspace files watched when present. */
export const WATCHED_FILES = ["cv.md", "CLAUDE.md"] as const;

const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";

function normalizeName(name: string): string {
  return CASE_INSENSITIVE_FS ? name.toLowerCase() : name;
}

const WATCHED_DIR_MAP = new Map<string, (typeof WATCHED_DIRS)[number]>(
  WATCHED_DIRS.map((dir) => [normalizeName(dir), dir]),
);
const WATCHED_FILE_SET = new Set<string>(WATCHED_FILES.map(normalizeName));

export interface WorkspaceWatcherOptions {
  dataRoot: string;
  debounceMs?: number;
  maxWaitMs?: number;
  onChange: () => void;
}

export interface WorkspaceWatcher {
  /** Number of active filesystem watchers. */
  readonly watchedCount: number;
  /** Stops all watchers and cancels any pending timers. Safe to call twice. */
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
    const stats = lstatSync(path, { bigint: true });
    if (stats.isSymbolicLink() || !stats.isDirectory()) return null;
    return { dev: stats.dev, ino: stats.ino };
  } catch {
    return null;
  }
}

function isDescendantPath(parent: string, candidate: string): boolean {
  return candidate === parent || candidate.startsWith(parent + sep);
}

/** True when any path segment starts with a dot (e.g. .arsenal/arsenal.db-wal or .DS_Store). */
export function hasHiddenSegment(filename: string): boolean {
  return filename.split(/[\\/]/).some((segment) => segment.startsWith("."));
}

/**
 * Watches workspace folders under dataRoot using guarded non-recursive fs.watch
 * handles (avoiding Node Linux recursive watch EACCES crashes and Node 22.18
 * atomic-replace inode stalls). Missing or unreadable folders are skipped
 * safely, hidden segments are ignored, deleted/recreated directories are
 * reconciled by inode, and bursts are debounced with a max-wait ceiling.
 */
export function createWorkspaceWatcher(options: WorkspaceWatcherOptions): WorkspaceWatcher {
  const root = resolve(options.dataRoot);
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const maxWaitMs = Math.max(debounceMs, options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
  const watchers = new Map<string, WatchedEntry>();
  let closed = false;
  let capLogged = false;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let maxWaitTimer: ReturnType<typeof setTimeout> | undefined;

  const flush = (): void => {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (maxWaitTimer !== undefined) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = undefined;
    }
    if (!closed) options.onChange();
  };

  const schedule = (): void => {
    if (closed) return;
    if (debounceTimer !== undefined) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(flush, debounceMs);
    debounceTimer.unref();
    if (maxWaitTimer === undefined) {
      maxWaitTimer = setTimeout(flush, maxWaitMs);
      maxWaitTimer.unref();
    }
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

  const dropSubtree = (prefixPath: string): void => {
    for (const key of [...watchers.keys()]) {
      if (isDescendantPath(prefixPath, key)) dropWatcher(key);
    }
  };

  /**
   * Snapshot of the watchers under one directory (paths plus identities).
   * Used to tell a real structural change apart from a notification that
   * carries no change to the watched tree.
   */
  const subtreeSignature = (prefixPath: string): string => {
    const parts: string[] = [];
    for (const [key, entry] of watchers) {
      if (isDescendantPath(prefixPath, key)) {
        parts.push(`${key}\0${entry.identity.dev}\0${entry.identity.ino}`);
      }
    }
    return parts.sort().join("\n");
  };

  /**
   * True when an event naming a subdirectory can be skipped: the subdirectory
   * was already watched before the event and reconciling it changed nothing in
   * the watched tree. On Windows and macOS, listing a non-empty directory makes
   * the parent watcher report a change for that subdirectory, so the watcher
   * hears its own startup scan. A real content change inside the subdirectory
   * is reported by the subdirectory's own watcher, and a create, delete, or
   * replace changes the signature.
   */
  const isUnchangedWatchedSubdir = (
    childPath: string,
    wasWatched: boolean,
    before: string,
  ): boolean =>
    wasWatched &&
    watchers.has(childPath) &&
    dirIdentity(childPath) !== null &&
    subtreeSignature(childPath) === before;

  const watchTree = (dirPath: string, depth: number): void => {
    if (closed || depth > MAX_WATCH_DEPTH) return;
    const id = dirIdentity(dirPath);
    const existing = watchers.get(dirPath);

    if (id === null) {
      if (existing) dropSubtree(dirPath);
      return;
    }

    const identityMatches =
      existing !== undefined &&
      existing.identity.dev === id.dev &&
      existing.identity.ino === id.ino;

    if (!identityMatches) {
      if (existing) dropSubtree(dirPath);
      if (watchers.size >= MAX_WATCHERS) {
        if (!capLogged) {
          capLogged = true;
          console.error("Workspace watcher limit reached.");
        }
        return;
      }
      try {
        const watcher = watch(dirPath, { persistent: false }, (_eventType, filename) => {
          if (closed) return;
          const name = typeof filename === "string" ? filename : null;
          if (name !== null && hasHiddenSegment(name)) return;
          if (name !== null) {
            const childPath = join(dirPath, name);
            const wasWatched = watchers.has(childPath);
            const before = subtreeSignature(childPath);
            watchTree(childPath, depth + 1);
            if (isUnchangedWatchedSubdir(childPath, wasWatched, before)) return;
          } else {
            watchTree(dirPath, depth);
          }
          schedule();
        });
        watcher.on("error", (error: unknown) => {
          dropSubtree(dirPath);
          const code = systemCode(error);
          console.error(`Workspace watcher stopped${code ? ` (${code})` : ""}.`);
        });
        watchers.set(dirPath, { watcher, identity: id });
      } catch {
        // Unreadable or vanished directory: skip safely without crashing.
        return;
      }
    }

    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    const liveChildDirs = new Set<string>();
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const childPath = join(dirPath, entry.name);
      liveChildDirs.add(childPath);
      watchTree(childPath, depth + 1);
    }

    // Prune any child watchers for subdirectories that no longer exist.
    for (const key of [...watchers.keys()]) {
      if (key === dirPath || !key.startsWith(dirPath + sep)) continue;
      const rest = key.slice(dirPath.length + sep.length);
      const topChild = rest.split(sep, 1)[0];
      if (topChild && !liveChildDirs.has(join(dirPath, topChild))) {
        dropWatcher(key);
      }
    }
  };

  const reconcileAllTopDirs = (): void => {
    for (const dir of WATCHED_DIRS) {
      watchTree(join(root, dir), 1);
    }
  };

  // Watch dataRoot non-recursively to detect tracked root files and watched dir create/delete/replace.
  const rootId = dirIdentity(root);
  if (rootId !== null) {
    try {
      const rootWatcher = watch(root, { persistent: false }, (_eventType, filename) => {
        if (closed) return;
        const name = typeof filename === "string" ? filename : null;
        if (name === null) {
          reconcileAllTopDirs();
          schedule();
          return;
        }
        if (hasHiddenSegment(name)) return;
        const normalized = normalizeName(name);
        const matchedDir = WATCHED_DIR_MAP.get(normalized);
        if (matchedDir !== undefined) {
          const dirPath = join(root, matchedDir);
          const wasWatched = watchers.has(dirPath);
          const before = subtreeSignature(dirPath);
          watchTree(dirPath, 1);
          if (!isUnchangedWatchedSubdir(dirPath, wasWatched, before)) schedule();
          return;
        }
        if (WATCHED_FILE_SET.has(normalized)) {
          schedule();
        }
      });
      rootWatcher.on("error", (error: unknown) => {
        dropWatcher("root");
        const code = systemCode(error);
        console.error(`Workspace root watcher stopped${code ? ` (${code})` : ""}.`);
      });
      watchers.set("root", { watcher: rootWatcher, identity: rootId });
    } catch {
      // Unreadable root: skip safely instead of crashing startup.
    }
  }

  reconcileAllTopDirs();

  return {
    get watchedCount(): number {
      return watchers.size;
    },
    close(): void {
      if (closed) return;
      closed = true;
      if (debounceTimer !== undefined) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
      }
      if (maxWaitTimer !== undefined) {
        clearTimeout(maxWaitTimer);
        maxWaitTimer = undefined;
      }
      for (const key of [...watchers.keys()]) {
        dropWatcher(key);
      }
    },
  };
}
