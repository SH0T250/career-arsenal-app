import { lstatSync, mkdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { loadSqlite } from "./sqlite.ts";

/**
 * The local SQLite file. It holds an index built from the data root's files.
 * It is never the source of truth: delete it and it can be built again.
 */

export type Database = DatabaseSync;

export const MEMORY = ":memory:";
export const DATABASE_DIR = ".arsenal";
export const DATABASE_FILE = "arsenal.db";
/** How long a write waits for another connection's lock before it fails. */
export const BUSY_TIMEOUT_MS = 5000;

const locationSchema = z.union([
  z.literal(MEMORY),
  z.string().refine(isAbsolute, "The database location must be an absolute path or :memory:"),
]);

const MAX_LINK_HOPS = 40;

/**
 * Typed path validation error with a path-free safeMessage for CLI output while
 * keeping the detailed message for logs and tests.
 */
export class DatabasePathError extends Error {
  readonly code: string;
  readonly safeMessage: string;
  constructor(code: string, message: string, safeMessage: string) {
    super(message);
    this.name = "DatabasePathError";
    this.code = code;
    this.safeMessage = safeMessage;
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

/** A missing path, or a path whose parent is a file: nothing is there, so walk up. */
function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * The real location of a path, with symlinks and Windows junctions resolved.
 *
 * A part that does not exist yet is resolved through its nearest folder that
 * does. A link that points at something missing (a dangling link) is followed
 * to where it points, because creating the file would create it there. Only
 * "does not exist" is treated as missing; any other failure, such as a
 * permission error or a link loop, is thrown instead of guessed around.
 */
export function canonical(path: string): string {
  const tail: string[] = [];
  let current = resolve(path);
  let hops = 0;
  for (;;) {
    try {
      // The native form also settles letter case and Windows short names such as EXAMPL~1.
      return join(realpathSync.native(current), ...[...tail].reverse());
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    let isLink = false;
    try {
      isLink = lstatSync(current).isSymbolicLink();
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    if (isLink) {
      hops += 1;
      if (hops > MAX_LINK_HOPS) {
        throw new DatabasePathError(
          "ARSENAL_DB_TOO_MANY_LINKS",
          `Too many links while resolving ${path}.`,
          "Could not open the local database: the workspace path has too many symbolic links.",
        );
      }
      const target = readlinkSync(current);
      // The system applies ".." after following any link in front of it, but resolve() works on
      // text alone, so a target with ".." could be misjudged. Refuse it rather than guess.
      // A backslash only separates names on Windows; elsewhere it is part of a file name.
      const separators = process.platform === "win32" ? /[\\/]/ : /\//;
      if (target.split(separators).includes("..")) {
        throw new DatabasePathError(
          "ARSENAL_DB_UNSAFE_LINK",
          `The link ${current} points through "..", which cannot be checked safely.`,
          'Could not open the local database: a workspace symbolic link points through "..".',
        );
      }
      current = resolve(dirname(current), target);
      continue;
    }
    const parent = dirname(current);
    if (parent === current) return join(current, ...[...tail].reverse());
    tail.push(basename(current));
    current = parent;
  }
}

/** A data root (or its nearest existing ancestor, following links) must be a folder, not a file. */
function assertNotAFile(path: string): void {
  let current = canonical(path);
  for (;;) {
    try {
      if (!statSync(current).isDirectory()) {
        throw new DatabasePathError(
          "ARSENAL_DB_DATA_ROOT_IS_FILE",
          `The data root ${path} is not a folder (${current} is a file).`,
          "Could not open the local database: the configured data root points to a file instead of a folder.",
        );
      }
      return;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

/** Throws when `path` really lands inside `dir`, following links. */
export function assertOutside(dir: string, path: string): void {
  if (isInside(dir, path)) {
    throw new DatabasePathError(
      "ARSENAL_DB_INSIDE_ENGINE",
      `The database would land inside ${dir} (${path}), possibly through a link. Choose another location.`,
      "Could not open the local database: the database path would land inside engine/. Choose another data root.",
    );
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(canonical(parent), canonical(child));
  // A folder named "..foo" is inside; only a real step up (".." alone or "../") is outside.
  return rel === "" || !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

/**
 * Where the database file lives for a data root.
 *
 * Normally `<dataRoot>/.arsenal/arsenal.db`. When nothing names a data root,
 * the data root is the engine folder itself. We never write inside engine/,
 * so then the file goes in `.arsenal/` at the repository root instead.
 * Both places are ignored by git.
 */
export function databasePath(paths: { dataRoot: string; engineDir: string }): string {
  const dataRoot = resolve(paths.dataRoot);
  const engineDir = resolve(paths.engineDir);
  assertNotAFile(dataRoot);
  const base = isInside(engineDir, dataRoot) ? dirname(engineDir) : dataRoot;
  const file = resolve(base, DATABASE_DIR, DATABASE_FILE);
  // The folder above, or the file itself, could be a link, so check where it really lands.
  assertOutside(engineDir, file);
  return file;
}

/**
 * Throws a plain error when this Node's built-in SQLite has no FTS5 full-text
 * search. Node 22.13 and 23.11.1 are builds without it; 22.18 and later 22.x
 * and Node 24 have it.
 */
export class MissingFts5Error extends Error {
  readonly code = "ARSENAL_NO_FTS5";
  constructor() {
    super(
      "This Node.js build has no FTS5 full-text search in its built-in SQLite. Use Node 22.18 or a later 22.x release, or Node 24.",
    );
    this.name = "MissingFts5Error";
  }
}

export function assertFts5(db: Pick<DatabaseSync, "prepare">): void {
  const row = db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS used").get();
  if (z.object({ used: z.number() }).parse(row).used !== 1) {
    throw new MissingFts5Error();
  }
}

export interface OpenOptions {
  /**
   * A folder the file must never land in, such as engine/. It is checked again
   * here, right before opening, because a link may have appeared since
   * `databasePath` was asked.
   */
  keepOutOf?: string;
}

/**
 * Opens the database, creating the file and its folder when missing.
 * Pass `:memory:` for a throwaway database in tests.
 */
export function openDatabase(location: string, options: OpenOptions = {}): Database {
  const parsed = locationSchema.safeParse(location);
  if (!parsed.success)
    throw new Error("The database location must be an absolute path or :memory:.");
  const isMemory = parsed.data === MEMORY;
  // Clean the path once. The same text is checked, has its folder made, and is opened, so
  // a ".." that a link would make mean something else cannot differ between the three.
  const file = isMemory ? MEMORY : resolve(parsed.data);
  const keepOutOf = options.keepOutOf;
  if (!isMemory && keepOutOf !== undefined) assertOutside(keepOutOf, file);
  if (!isMemory) mkdirSync(dirname(file), { recursive: true });
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(file);
  try {
    // Set here, once. SQLite ignores this pragma inside a transaction, so migrations cannot change it.
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    assertFts5(db);
    if (!isMemory) {
      // WAL lets the dashboard read while a sync writes. It needs a real file.
      const row = db.prepare("PRAGMA journal_mode = WAL;").get();
      const mode = z.object({ journal_mode: z.string() }).parse(row).journal_mode;
      if (mode.toLowerCase() !== "wal") throw new Error(`SQLite refused WAL mode (got ${mode}).`);
      // With WAL, NORMAL can lose the latest commits after a power cut, but the file stays consistent.
      db.exec("PRAGMA synchronous = NORMAL;");
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** Closes the database. Safe to call twice. */
export function closeDatabase(db: Database): void {
  if (db.isOpen) db.close();
}
