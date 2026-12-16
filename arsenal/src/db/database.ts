import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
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

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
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
  const base = isInside(engineDir, dataRoot) ? dirname(engineDir) : dataRoot;
  return resolve(base, DATABASE_DIR, DATABASE_FILE);
}

/**
 * Opens the database, creating the file and its folder when missing.
 * Pass `:memory:` for a throwaway database in tests.
 */
export function openDatabase(location: string): Database {
  const parsed = locationSchema.safeParse(location);
  if (!parsed.success)
    throw new Error("The database location must be an absolute path or :memory:.");
  const isMemory = parsed.data === MEMORY;
  if (!isMemory) mkdirSync(dirname(parsed.data), { recursive: true });
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(parsed.data);
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    if (!isMemory) {
      // WAL lets the dashboard read while a sync writes. It needs a real file.
      const row = db.prepare("PRAGMA journal_mode = WAL;").get();
      const mode = z.object({ journal_mode: z.string() }).parse(row).journal_mode;
      if (mode.toLowerCase() !== "wal") throw new Error(`SQLite refused WAL mode (got ${mode}).`);
      // Safe with WAL: a crash can lose the last commit, never corrupt the file.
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
