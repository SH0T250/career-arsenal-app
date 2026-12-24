import { createHash, type Hash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { systemCode } from "./app.ts";

/** Default debounce window for collapsing rapid filesystem bursts into one refresh. */
export const DEFAULT_DEBOUNCE_MS = 200;

/** Maximum wait before firing a refresh during a continuous stream of writes. */
export const DEFAULT_MAX_WAIT_MS = 1000;

/** Safety bounds for guarded directory traversal. */
const MAX_WATCH_DEPTH = 10;
const MAX_WATCHERS = 256;

/** Workspace subdirectories watched for live updates when they exist. */
export const WATCHED_DIRS = [
  "data",
  "reports",
  "output",
  "modes",
  "config",
  "interview-prep",
] as const;

/** Root-level workspace files watched when present. */
export const WATCHED_FILES = [
  "cv.md",
  "CLAUDE.md",
  "applications.md",
  "status-log.tsv",
  "portals.yml",
] as const;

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
  /**
   * Called once when the startup replay window ends, if any burst was dropped
   * during it. Use it to reconcile quietly and tell clients only when the
   * indexed data changed. Defaults to onChange.
   */
  onStartupWindowEnd?: () => void;
  /**
   * Extra folders to watch, such as the folder holding a tracker set by
   * CAREER_OPS_TRACKER. Only folders whose real location is inside dataRoot are watched.
   */
  extraDirs?: readonly string[];
  /** Extra file names directly inside dataRoot to watch, such as a custom tracker. */
  extraRootFiles?: readonly string[];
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
  /** Directory name as spelled on disk, used to notice case-only renames. */
  diskName: string;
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

/**
 * Identity of a top-level or extra folder to watch, only when its real location
 * is the real data root or inside it. Every folder is checked by real location,
 * including a normal folder whose parent is a link, so a link higher up cannot
 * lead the watcher outside the data root. Containment is confirmed by walking up
 * with folder identity (device and file number), and letter case is never
 * folded, so a case-sensitive drive cannot confuse two folders.
 */
function confinedDirIdentity(path: string, realRoot: string | null): DirIdentity | null {
  if (realRoot === null) return null;
  try {
    const real = realpathSync.native(path);
    const stats = statSync(real, { bigint: true });
    if (!stats.isDirectory()) return null;
    if (!isRealInside(realRoot, real)) return null;
    return { dev: stats.dev, ino: stats.ino };
  } catch {
    return null;
  }
}

/** True when realCandidate is realRoot or inside it, confirmed by folder identity. */
function isRealInside(realRoot: string, realCandidate: string): boolean {
  const rootStats = statSync(realRoot, { bigint: true });
  if (rootStats.ino === 0n) return false;
  let current = realCandidate;
  for (;;) {
    const here = statSync(current, { bigint: true });
    if (here.ino === 0n) return false;
    if (here.dev === rootStats.dev && here.ino === rootStats.ino) return true;
    const above = dirname(current);
    if (above === current) return false;
    current = above;
  }
}

function isDescendantPath(parent: string, candidate: string): boolean {
  return candidate === parent || candidate.startsWith(parent + sep);
}

/** True when any path segment starts with a dot (e.g. .arsenal/arsenal.db-wal or .DS_Store). */
export function hasHiddenSegment(filename: string): boolean {
  return filename.split(/[\\/]/).some((segment) => segment.startsWith("."));
}

/** Largest watched file whose content is hashed. A bigger file makes the fingerprint incomplete. */
const MAX_HASHED_FILE_BYTES = 64 * 1024 * 1024;

/**
 * How long after the watcher starts a burst that left every watched file
 * unchanged is dropped. macOS FSEvents can replay changes made shortly before
 * fs.watch started, and those replays arrive within moments of startup. After
 * this window every burst refreshes, as before, so a file changed and restored
 * by another writer while the index moved on is still reconciled.
 */
export const STARTUP_REPLAY_WINDOW_MS = 10_000;

/** Appends one length-prefixed field, so no file name or link target can blur a boundary. */
function field(hash: Hash, value: string | bigint | number): void {
  const text = String(value);
  hash.update(String(Buffer.byteLength(text)));
  hash.update(":");
  hash.update(text);
}

/** Reads a regular file through a descriptor, refusing non-regular files without blocking. */
function digestRegularFile(path: string, size: bigint): string | null {
  let fd: number | undefined;
  try {
    const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | noFollow);
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile()) return null;
    const limit = Number(size > opened.size ? size : opened.size) + 1;
    const buffer = Buffer.alloc(Math.min(limit, MAX_HASHED_FILE_BYTES + 1));
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset > MAX_HASHED_FILE_BYTES) return null;
    return createHash("sha256").update(buffer.subarray(0, offset)).digest("hex");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Content fingerprint of everything the watcher reports on: the watched
 * top-level folders (recursively), extra folders, and watched root files.
 * Hidden segments are skipped, matching the event filter.
 *
 * macOS FSEvents can replay changes made shortly before fs.watch started, such
 * as the workspace files being copied or the index being created, so a watcher
 * can hear a "change" right after startup when nothing changed since. Windows
 * can report a folder listing as a change too. Comparing this fingerprint
 * before and after a burst tells a real change apart from such a replay.
 * Returns null when something could not be read, so callers treat it as changed.
 */
function snapshotWatchedState(
  root: string,
  realRoot: string | null,
  extraDirs: readonly string[],
  extraRootFiles: ReadonlySet<string>,
): string | null {
  const hash = createHash("sha256");
  let complete = true;

  const addFile = (path: string, label: string): void => {
    try {
      const stats = lstatSync(path, { bigint: true });
      if (stats.isSymbolicLink()) {
        field(hash, "l");
        field(hash, label);
        field(hash, readlinkSync(path));
        return;
      }
      if (!stats.isFile()) {
        field(hash, "o");
        field(hash, label);
        field(hash, stats.mode);
        return;
      }
      const digest = digestRegularFile(path, stats.size);
      if (digest === null) {
        complete = false;
        return;
      }
      field(hash, "f");
      field(hash, label);
      field(hash, stats.size);
      field(hash, digest);
    } catch (error) {
      if (systemCode(error) === "ENOENT") {
        field(hash, "m");
        field(hash, label);
        return;
      }
      complete = false;
    }
  };

  const addTree = (dir: string, label: string, depth: number): void => {
    let kind: string;
    try {
      const stats = lstatSync(dir, { bigint: true });
      kind = stats.isSymbolicLink() ? "s" : stats.isDirectory() ? "d" : "o";
    } catch (error) {
      if (systemCode(error) !== "ENOENT") complete = false;
      kind = "m";
    }
    const id = depth === 0 ? confinedDirIdentity(dir, realRoot) : dirIdentity(dir);
    if (id === null) {
      // Missing, a symlink, not a folder, or outside the data root: not watched.
      // The kind is kept so a missing folder and a rejected link differ.
      field(hash, kind === "d" ? "u" : kind);
      field(hash, label);
      return;
    }
    field(hash, "d");
    field(hash, label);
    field(hash, id.dev);
    field(hash, id.ino);
    if (depth >= MAX_WATCH_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      complete = false;
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const child = join(dir, entry.name);
      const childLabel = label + "/" + entry.name;
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        addTree(child, childLabel, depth + 1);
      } else {
        addFile(child, childLabel);
      }
    }
  };

  let rootNames: string[];
  try {
    rootNames = readdirSync(root);
  } catch {
    return null;
  }
  /**
   * Spelling on disk of a folder at path, read from its parent listing.
   * The exact name wins. A case variant is used only when the exact path
   * resolves to it, which happens on a case-insensitive volume. On a
   * case-sensitive volume a lone variant is a different folder that is not
   * watched, so the exact name is kept and the folder counts as missing.
   */
  const diskSpelling = (path: string, names: readonly string[] | null): string => {
    const base = basename(path);
    if (names === null || names.includes(base)) return base;
    if (!CASE_INSENSITIVE_FS) return base;
    const variant = names.find((name) => normalizeName(name) === normalizeName(base));
    if (variant === undefined) return base;
    try {
      const exact = statSync(path, { bigint: true });
      const other = statSync(join(dirname(path), variant), { bigint: true });
      if (exact.dev === other.dev && exact.ino === other.ino) return variant;
    } catch {
      // The exact path does not resolve, so the variant is a different folder.
    }
    return base;
  };
  const parentNames = (path: string): string[] | null => {
    try {
      return readdirSync(dirname(path));
    } catch {
      return null;
    }
  };

  for (const dir of WATCHED_DIRS) {
    const path = join(root, dir);
    const spelling = diskSpelling(path, rootNames);
    field(hash, "n");
    field(hash, spelling);
    addTree(join(root, spelling), dir, 0);
  }
  for (const dir of [...extraDirs].sort()) {
    field(hash, "e");
    field(hash, diskSpelling(dir, parentNames(dir)));
    addTree(dir, "extra:" + dir, 0);
  }
  const rootFiles = new Set<string>([...WATCHED_FILE_SET, ...extraRootFiles]);
  for (const name of [...rootNames].sort()) {
    if (name.startsWith(".")) continue;
    if (!rootFiles.has(normalizeName(name))) continue;
    field(hash, "r");
    field(hash, name);
    addFile(join(root, name), "root:" + normalizeName(name));
  }
  return complete ? hash.digest("hex") : null;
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
  let realRoot: string | null = null;
  try {
    realRoot = realpathSync.native(root);
  } catch {
    realRoot = null;
  }
  const extraDirs = [...new Set((options.extraDirs ?? []).map((dir) => resolve(dir)))].filter(
    (dir) => dir !== root,
  );
  // Extra root-level file names, such as a custom tracker in the data root.
  const extraRootFiles = new Set((options.extraRootFiles ?? []).map(normalizeName));
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const maxWaitMs = Math.max(debounceMs, options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
  const watchers = new Map<string, WatchedEntry>();
  let closed = false;
  let capLogged = false;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let maxWaitTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Fingerprint of the watched files as of the last refresh, or as of startup.
   * Null means the last snapshot could not be read fully.
   */
  let lastSnapshot: string | null = null;
  let startedAt = performance.now();
  let suppressedInWindow = false;
  let windowTimer: ReturnType<typeof setTimeout> | undefined;

  // Monotonic clock, so a wall-clock change cannot stretch the window.
  const inStartupWindow = (): boolean => performance.now() - startedAt <= STARTUP_REPLAY_WINDOW_MS;

  /**
   * When the startup window ends, reconcile once if any burst was dropped.
   * Another writer can change a file and restore it within the window while
   * the index moved on, and the dropped burst would otherwise leave the index
   * stale until the next change.
   */
  const endStartupWindow = (): void => {
    windowTimer = undefined;
    if (closed || !suppressedInWindow) return;
    suppressedInWindow = false;
    (options.onStartupWindowEnd ?? options.onChange)();
  };

  const flush = (): void => {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (maxWaitTimer !== undefined) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = undefined;
    }
    if (closed) return;
    // Only shortly after startup, drop bursts that left every watched file as
    // it was, such as macOS replaying writes from just before the watch started.
    if (inStartupWindow()) {
      const next = snapshotWatchedState(root, realRoot, extraDirs, extraRootFiles);
      if (next !== null && next === lastSnapshot) {
        suppressedInWindow = true;
        return;
      }
      lastSnapshot = next;
    }
    options.onChange();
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

  /** Finds the watched entry for a path, matching case-insensitively where the filesystem does. */
  const findWatchedKey = (path: string): string | undefined => {
    if (watchers.has(path)) return path;
    if (!CASE_INSENSITIVE_FS) return undefined;
    const wanted = path.toLowerCase();
    for (const key of watchers.keys()) {
      if (key !== "root" && key.toLowerCase() === wanted) return key;
    }
    return undefined;
  };

  /**
   * Checks an event that names a subdirectory. Returns true when the event can
   * be skipped: the subdirectory was already watched before the event, its
   * name on disk kept the same spelling, reconciling it completed, and the
   * watched tree under it did not change.
   *
   * On Windows, listing a non-empty directory makes the parent watcher report
   * a change for that subdirectory, so the watcher hears its own startup scan.
   * A real content change inside the subdirectory is reported by the
   * subdirectory's own watcher, and a create, delete, or replace changes the
   * signature. A case-only rename (output to OUTPUT) keeps the same identity,
   * so the spelling recorded from the event or the parent listing is compared
   * as well. A failed rescan is never treated as "no change".
   */
  const reconcileNamedSubdir = (
    childPath: string,
    depth: number,
    reportedName: string | null,
  ): boolean => {
    const keyBefore = findWatchedKey(childPath);
    const wasWatched = keyBefore !== undefined;
    const diskNameBefore = keyBefore === undefined ? undefined : watchers.get(keyBefore)?.diskName;
    const before = subtreeSignature(keyBefore ?? childPath);
    const scanned = watchTree(childPath, depth);
    if (!wasWatched || !scanned) return false;
    const keyAfter = findWatchedKey(childPath);
    if (keyAfter === undefined) return false;
    const entry = watchers.get(keyAfter);
    if (entry === undefined) return false;
    if (reportedName !== null && CASE_INSENSITIVE_FS) {
      if (diskNameBefore !== undefined && reportedName !== diskNameBefore) {
        entry.diskName = reportedName;
        return false;
      }
      entry.diskName = reportedName;
    }
    return subtreeSignature(keyAfter) === before;
  };

  /** Returns false when a directory could not be watched or listed, so callers do not assume "no change". */
  const watchTree = (dirPath: string, depth: number): boolean => {
    if (closed) return true;
    if (depth > MAX_WATCH_DEPTH) return true;
    const id = depth === 1 ? confinedDirIdentity(dirPath, realRoot) : dirIdentity(dirPath);
    // Look up case-insensitively so a case-only rename keeps the existing watcher
    // instead of adding a second one under the new spelling.
    const existingKey = findWatchedKey(dirPath) ?? dirPath;
    const existing = watchers.get(existingKey);

    if (id === null) {
      if (existing) dropSubtree(existingKey);
      return true;
    }

    const identityMatches =
      existing !== undefined &&
      existing.identity.dev === id.dev &&
      existing.identity.ino === id.ino;

    if (!identityMatches) {
      if (existing) dropSubtree(existingKey);
      if (watchers.size >= MAX_WATCHERS) {
        if (!capLogged) {
          capLogged = true;
          console.error("Workspace watcher limit reached.");
        }
        return false;
      }
      try {
        const watcher = watch(dirPath, { persistent: false }, (_eventType, filename) => {
          if (closed) return;
          const name = typeof filename === "string" ? filename : null;
          if (name !== null && hasHiddenSegment(name)) return;
          if (name !== null) {
            const childPath = join(dirPath, name);
            if (reconcileNamedSubdir(childPath, depth + 1, basename(name))) return;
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
        watchers.set(dirPath, { watcher, identity: id, diskName: basename(dirPath) });
      } catch {
        // Unreadable or vanished directory: skip safely without crashing.
        return false;
      }
    }

    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return false;
    }
    let complete = true;
    const liveChildDirs = new Set<string>();
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const childPath = join(dirPath, entry.name);
      liveChildDirs.add(childPath);
      if (!watchTree(childPath, depth + 1)) complete = false;
      const childKey = findWatchedKey(childPath);
      const childEntry = childKey === undefined ? undefined : watchers.get(childKey);
      if (childEntry !== undefined) childEntry.diskName = entry.name;
    }

    // Prune any child watchers for subdirectories that no longer exist.
    const liveNames = CASE_INSENSITIVE_FS
      ? new Set([...liveChildDirs].map((child) => child.toLowerCase()))
      : liveChildDirs;
    for (const key of [...watchers.keys()]) {
      if (key === dirPath || !key.startsWith(dirPath + sep)) continue;
      const rest = key.slice(dirPath.length + sep.length);
      const topChild = rest.split(sep, 1)[0];
      if (!topChild) continue;
      const childPath = join(dirPath, topChild);
      const lookup = CASE_INSENSITIVE_FS ? childPath.toLowerCase() : childPath;
      if (!liveNames.has(lookup)) {
        dropWatcher(key);
      }
    }
    return complete;
  };

  const reconcileAllTopDirs = (): void => {
    for (const dir of WATCHED_DIRS) {
      watchTree(join(root, dir), 1);
    }
    for (const dir of extraDirs) {
      if (confinedDirIdentity(dir, realRoot) !== null) {
        watchTree(dir, 1);
      }
    }
    recordTopDirNames();
  };

  /** Records how each watched top-level folder is spelled on disk. */
  const recordTopDirNames = (): void => {
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return;
    }
    for (const name of names) {
      const matchedDir = WATCHED_DIR_MAP.get(normalizeName(name));
      if (matchedDir === undefined) continue;
      const key = findWatchedKey(join(root, matchedDir));
      const entry = key === undefined ? undefined : watchers.get(key);
      if (entry !== undefined) entry.diskName = name;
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
          if (!reconcileNamedSubdir(join(root, matchedDir), 1, name)) schedule();
          return;
        }
        if (WATCHED_FILE_SET.has(normalized) || extraRootFiles.has(normalized)) {
          schedule();
        }
        if (extraDirs.some((dir) => dirname(dir) === root)) {
          for (const dir of extraDirs) watchTree(dir, 1);
        }
      });
      rootWatcher.on("error", (error: unknown) => {
        dropWatcher("root");
        const code = systemCode(error);
        console.error(`Workspace root watcher stopped${code ? ` (${code})` : ""}.`);
      });
      watchers.set("root", { watcher: rootWatcher, identity: rootId, diskName: basename(root) });
    } catch {
      // Unreadable root: skip safely instead of crashing startup.
    }
  }

  reconcileAllTopDirs();
  lastSnapshot = snapshotWatchedState(root, realRoot, extraDirs, extraRootFiles);
  startedAt = performance.now();
  windowTimer = setTimeout(endStartupWindow, STARTUP_REPLAY_WINDOW_MS + maxWaitMs + debounceMs);
  windowTimer.unref();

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
      if (windowTimer !== undefined) {
        clearTimeout(windowTimer);
        windowTimer = undefined;
      }
      for (const key of [...watchers.keys()]) {
        dropWatcher(key);
      }
    },
  };
}
