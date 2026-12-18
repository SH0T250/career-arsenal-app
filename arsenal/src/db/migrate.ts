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
 *
 * A migration must not control the transaction itself. The runner rejects
 * BEGIN, COMMIT, END, ROLLBACK, SAVEPOINT and RELEASE statements before it
 * runs anything, because one of them would end the runner's transaction early
 * and break the rollback. It also rejects bind parameters ($name, :name,
 * @name, #name, ?) and NUL characters. A migration has nothing to bind, and
 * SQLite reads a parameter as one token that may swallow quote marks, which
 * would let the scan below be fooled about what is quoted.
 *
 * PRAGMA foreign_keys cannot be changed inside a transaction: SQLite silently
 * ignores it there. Foreign keys are switched on when the database is opened,
 * so a migration cannot switch them off. A change that needs them off, such as
 * a table rebuild with dangling references, has to be planned another way.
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

const MIGRATION_NAME = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;
/** Migration files have three digits, so ids stop at 999. */
const MAX_MIGRATION_ID = 999;
const MIGRATION_NAME_HELP =
  "a name is lowercase words joined by underscores, such as add_job_leads";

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

/** Windows checkouts may use CRLF. Idempotent LF normalization so file and object SQL match. */
export function normalizeSql(sql: string): string {
  return sql.replace(/\r+\n/g, "\n");
}

/** Line endings are normalized first, so a Windows checkout with CRLF gets the same checksum. */
export function checksumOf(sql: string): string {
  return createHash("sha256").update(normalizeSql(sql), "utf8").digest("hex");
}

/** Legacy single-pass CRLF checksum kept for already-applied custom object migrations with \r\r\n. */
function legacyChecksumOf(sql: string): string {
  return createHash("sha256").update(sql.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

const TRANSACTION_WORDS = new Set(["begin", "commit", "end", "rollback", "savepoint", "release"]);

/**
 * Removes comments, quoted text and quoted names, so only SQL keywords are
 * left. A word inside a string such as 'we COMMIT later' is then ignored.
 */
function stripQuotedAndComments(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql.charAt(i);
    const next = sql.charAt(i + 1);
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end;
      out += " ";
    } else if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += " ";
    } else if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      // A doubled quote inside a quoted run is an escaped quote, not the end.
      const close = ch === "[" ? "]" : ch;
      i += 1;
      while (i < sql.length) {
        if (sql.charAt(i) === close) {
          if (close !== "]" && sql.charAt(i + 1) === close) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/**
 * Finds the first top-level transaction-control statement in a migration, or
 * undefined. A trigger body legitimately contains BEGIN and END, so the
 * statements between CREATE TRIGGER and its closing END are not checked.
 */
export function findTransactionControl(sql: string): string | undefined {
  let inTrigger = false;
  for (const statement of stripQuotedAndComments(sql).split(";")) {
    const first = /^\s*([a-z]+)/i.exec(statement)?.[1]?.toLowerCase();
    if (first === undefined) continue;
    if (inTrigger) {
      if (first === "end") inTrigger = false;
      continue;
    }
    if (TRANSACTION_WORDS.has(first)) return first.toUpperCase();
    // EXPLAIN may sit in front of CREATE TRIGGER; its body still ends with END.
    const startsTrigger =
      /^\s*(?:explain\s+(?:query\s+plan\s+)?)?create\s+(?:temp\s+|temporary\s+)?trigger\b/i;
    if (startsTrigger.test(statement)) inTrigger = true;
  }
  return undefined;
}

/** True when text outside quotes and comments holds a bind parameter marker. */
export function hasBindParameter(sql: string): boolean {
  // SQLite allows $ inside a name (a$b), so whole names are removed first.
  // A marker that is left over starts a parameter.
  // SQLite reads U+FEFF at the start of a token as a space, so a name cannot start with it.
  const withoutNames = stripQuotedAndComments(sql).replace(
    /[A-Za-z_\u0080-\ufefe\uff00-\uffff][A-Za-z0-9_$\u0080-\uffff]*/g,
    " ",
  );
  return /[$:@#?]/.test(withoutNames);
}

/** What one migration must look like, whether it came from a file or was built in code. */
export const migrationSchema = z
  .object({
    id: z
      .number()
      .int()
      .min(1, "Migration numbers start at 001")
      .max(MAX_MIGRATION_ID, "Migration numbers stop at 999"),
    name: z.string().regex(MIGRATION_NAME, MIGRATION_NAME_HELP),
    checksum: z.string(),
    sql: z.string(),
  })
  .superRefine((migration, ctx) => {
    if (migration.checksum !== checksumOf(migration.sql)) {
      ctx.addIssue({ code: "custom", path: ["checksum"], message: "checksum does not match sql" });
    }
    if (migration.sql.includes("\0")) {
      ctx.addIssue({
        code: "custom",
        path: ["sql"],
        message: "a migration must not contain a NUL character",
      });
    }
    if (hasBindParameter(migration.sql)) {
      ctx.addIssue({
        code: "custom",
        path: ["sql"],
        message: "a migration must not use bind parameters ($, :, @, # or ?) outside quotes",
      });
    }
    const control = findTransactionControl(migration.sql);
    if (control !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["sql"],
        message: `a migration must not contain ${control}: the runner owns the transaction`,
      });
    }
  });

function assertSequence(migrations: readonly Migration[]): void {
  migrations.forEach((migration, index) => {
    if (migration.id !== index + 1) {
      throw new MigrationError(
        `Migration numbers must run 001, 002, 003 with no gaps or repeats. Found ${String(migration.id).padStart(3, "0")} at position ${index + 1}.`,
        migration.id,
      );
    }
  });
}

/**
 * Checks migrations that were not read from disk: each one against the schema,
 * then the numbering. Returns a copy in number order.
 */
export function validateMigrations(migrations: readonly Migration[]): Migration[] {
  // Parse the whole list first and use only the parsed copies from here on, so
  // nothing can change between the check and the run.
  const parsed = z.array(migrationSchema).safeParse(migrations);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const position = typeof issue?.path[0] === "number" ? issue.path[0] + 1 : undefined;
    throw new MigrationError(
      `Migration ${position === undefined ? "list" : `at position ${position}`} is not valid: ${issue?.message ?? "invalid"}.`,
    );
  }
  const sorted = [...parsed.data].sort((a, b) => a.id - b.id);
  assertSequence(sorted);
  return sorted;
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
    const sql = normalizeSql(readFileSync(join(dir, file), "utf8"));
    return { id: parsed.data.id, name: parsed.data.name, checksum: checksumOf(sql), sql };
  });
  return validateMigrations(migrations);
}

const CREATE_LEDGER = `
CREATE TABLE IF NOT EXISTS main.schema_migrations (
  id INTEGER PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
) STRICT;`;

function readApplied(db: Database): z.infer<typeof appliedRowSchema>[] {
  const rows = db
    .prepare("SELECT id, name, checksum FROM main.schema_migrations ORDER BY id")
    .all();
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
  const checksumMatches =
    known.checksum === applied.checksum || legacyChecksumOf(known.sql) === applied.checksum;
  if (known.name !== applied.name || !checksumMatches) {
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
 *
 * Migrations passed in are validated like the ones loaded from disk, and the
 * SQL that runs is the same line-ending-normalized text the checksum covers.
 */
export function migrate(
  db: Database,
  migrations: readonly Migration[] = loadMigrations(),
): MigrateResult {
  const ordered = validateMigrations(migrations);
  // Only write when the ledger is missing, so a current database never waits on a writer.
  const hasLedger =
    db
      .prepare("SELECT 1 AS found FROM main.sqlite_master WHERE type = 'table' AND name = ?")
      .get("schema_migrations") !== undefined;
  if (!hasLedger) db.exec(CREATE_LEDGER);
  const byId = new Map(ordered.map((migration) => [migration.id, migration]));
  const appliedRows = readApplied(db);
  for (const row of appliedRows) assertMatches(row, byId.get(row.id));
  const alreadyApplied = new Set(appliedRows.map((row) => row.id));

  const applied: number[] = [];
  const record = db.prepare(
    "INSERT INTO main.schema_migrations (id, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
  );
  for (const migration of ordered) {
    // Nothing to do, so take no lock: a database that is current never waits on a writer.
    if (alreadyApplied.has(migration.id)) continue;
    // IMMEDIATE takes the write lock first, so two processes never apply the same step.
    db.exec("BEGIN IMMEDIATE;");
    try {
      // Another process may have changed the ledger while we waited for the lock, so the
      // whole ledger is checked again here: a step it added that we do not know means a
      // newer version of the app got there first.
      const rows = readApplied(db);
      for (const row of rows) assertMatches(row, byId.get(row.id));
      if (!rows.some((row) => row.id === migration.id)) {
        db.exec(normalizeSql(migration.sql));
        // Belt and braces: the pre-check should make this impossible.
        if (!db.isTransaction) {
          throw new MigrationError(
            `Migration ${migration.id} (${migration.name}) ended the transaction by itself.`,
            migration.id,
          );
        }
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
