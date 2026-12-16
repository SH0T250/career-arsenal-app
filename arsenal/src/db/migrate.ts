import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Database } from "./database.ts";

/**
 * Numbered migrations. Each file in migrations/ is one step, named
 * `NNN_name.sql`, applied once, in order, inside its own transaction.
 * An applied file must never change: add a new file instead.
 * A migration file must not hold BEGIN, COMMIT or ROLLBACK of its own.
 */

export const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));

export interface Migration {
  id: number;
  name: string;
  checksum: string;
  sql: string;
}

export interface MigrateResult {
  /** Ids applied by this run, in order. Empty when the database was already current. */
  applied: number[];
}

export class MigrationError extends Error {
  readonly migrationId: number | undefined;
  constructor(message: string, migrationId?: number, options?: { cause: unknown }) {
    super(message, options);
    this.name = "MigrationError";
    this.migrationId = migrationId;
  }
}

export const migrationFileSchema = z
  .string()
  .regex(
    /^(\d{3})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/,
    "Migration files are named like 001_init.sql: three digits, an underscore, then lowercase words joined by underscores",
  )
  .transform((file) => {
    const [, digits = "", name = ""] = /^(\d{3})_(.+)\.sql$/.exec(file) ?? [];
    return { file, id: Number(digits), name };
  })
  .refine((parsed) => parsed.id >= 1, "Migration numbers start at 001");

const appliedRowSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  checksum: z.string(),
});

/** Line endings are normalized first, so a Windows checkout with CRLF gets the same checksum. */
export function checksumOf(sql: string): string {
  return createHash("sha256").update(sql.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

/** Reads every .sql file in the folder, checks the names, and returns them in order. */
export function loadMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(dir).filter((file) => file.toLowerCase().endsWith(".sql"));
  const migrations = files.map((file): Migration => {
    const parsed = migrationFileSchema.safeParse(file);
    if (!parsed.success) {
      throw new MigrationError(
        `Bad migration file name ${file}: ${parsed.error.issues[0]?.message ?? "invalid"}.`,
      );
    }
    const sql = readFileSync(join(dir, file), "utf8");
    return { id: parsed.data.id, name: parsed.data.name, checksum: checksumOf(sql), sql };
  });
  migrations.sort((a, b) => a.id - b.id);
  migrations.forEach((migration, index) => {
    if (migration.id !== index + 1) {
      throw new MigrationError(
        `Migration numbers must run 001, 002, 003 with no gaps or repeats. Found ${String(migration.id).padStart(3, "0")} at position ${index + 1}.`,
        migration.id,
      );
    }
  });
  return migrations;
}

const CREATE_LEDGER = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id INTEGER PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
) STRICT;`;

function readApplied(db: Database): z.infer<typeof appliedRowSchema>[] {
  const rows = db.prepare("SELECT id, name, checksum FROM schema_migrations ORDER BY id").all();
  return z.array(appliedRowSchema).parse(rows);
}

function assertMatches(
  applied: z.infer<typeof appliedRowSchema>,
  known: Migration | undefined,
): void {
  if (!known) {
    throw new MigrationError(
      `The database has migration ${applied.id} (${applied.name}), which this version of the app does not have. It was likely opened by a newer version.`,
      applied.id,
    );
  }
  if (known.name !== applied.name || known.checksum !== applied.checksum) {
    throw new MigrationError(
      `Migration ${known.id} (${known.name}) changed after it was applied. Applied migrations must never be edited; add a new migration instead.`,
      known.id,
    );
  }
}

/**
 * Brings the database up to date. Already applied migrations are checked
 * against their checksum, pending ones run in order. A failing migration is
 * rolled back and stops the run; the ones before it stay applied.
 */
export function migrate(
  db: Database,
  migrations: readonly Migration[] = loadMigrations(),
): MigrateResult {
  db.exec(CREATE_LEDGER);
  const byId = new Map(migrations.map((migration) => [migration.id, migration]));
  for (const row of readApplied(db)) assertMatches(row, byId.get(row.id));

  const applied: number[] = [];
  const findApplied = db.prepare("SELECT id, name, checksum FROM schema_migrations WHERE id = ?");
  const record = db.prepare(
    "INSERT INTO schema_migrations (id, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
  );
  for (const migration of migrations) {
    // IMMEDIATE takes the write lock first, so two processes never apply the same step.
    db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = findApplied.get(migration.id);
      if (existing) {
        assertMatches(appliedRowSchema.parse(existing), migration);
      } else {
        db.exec(migration.sql);
        record.run(migration.id, migration.name, migration.checksum, new Date().toISOString());
        applied.push(migration.id);
      }
      db.exec("COMMIT;");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK;");
      if (error instanceof MigrationError) throw error;
      throw new MigrationError(
        `Migration ${migration.id} (${migration.name}) failed and was rolled back.`,
        migration.id,
        { cause: error },
      );
    }
  }
  return { applied };
}
