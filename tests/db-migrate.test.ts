import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import {
  checksumOf,
  loadMigrations,
  migrate,
  MigrationError,
  migrationFileSchema,
  type Migration,
} from "../arsenal/src/db/migrate.ts";

const made: string[] = [];
const open: Database[] = [];
afterAll(() => {
  for (const db of open) closeDatabase(db);
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

function memoryDb(): Database {
  const db = openDatabase(":memory:");
  open.push(db);
  return db;
}

/** A temp folder of migration files, written in the order given. */
function migrationDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-migrations-"));
  made.push(dir);
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

function ledger(db: Database): { id: number; name: string }[] {
  return db
    .prepare("SELECT id, name FROM schema_migrations ORDER BY id")
    .all()
    .map((row) => ({ id: Number(row.id), name: String(row.name) }));
}

function tableNames(db: Database): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => String(row.name));
}

describe("migration files", () => {
  it("accepts numbered lowercase names and rejects anything else", () => {
    expect(migrationFileSchema.parse("001_init.sql")).toEqual({
      file: "001_init.sql",
      id: 1,
      name: "init",
    });
    expect(migrationFileSchema.parse("012_add_job_leads.sql").id).toBe(12);
    for (const bad of [
      "1_init.sql",
      "0001_init.sql",
      "001-init.sql",
      "001_Init.sql",
      "001_.sql",
      "001_init_.sql",
      "001_init.SQL",
      "000_zero.sql",
      "001_init.sql.bak",
    ]) {
      expect(migrationFileSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it("loads in number order regardless of the order on disk", () => {
    const dir = migrationDir({
      "003_c.sql": "CREATE TABLE c (x);",
      "001_a.sql": "CREATE TABLE a (x);",
      "002_b.sql": "CREATE TABLE b (x);",
      "README.md": "not a migration",
    });
    expect(loadMigrations(dir).map((m) => m.name)).toEqual(["a", "b", "c"]);
  });

  it("refuses a bad name, a gap, or a repeated number", () => {
    expect(() => loadMigrations(migrationDir({ "001_Bad.sql": "" }))).toThrow(MigrationError);
    expect(() => loadMigrations(migrationDir({ "001_a.sql": "", "003_c.sql": "" }))).toThrow(
      /no gaps or repeats/,
    );
    expect(() => loadMigrations(migrationDir({ "001_a.sql": "", "001_b.sql": "" }))).toThrow(
      /no gaps or repeats/,
    );
  });

  it("gives CRLF and LF copies of a file the same checksum", () => {
    expect(checksumOf("a;\r\nb;\r\n")).toBe(checksumOf("a;\nb;\n"));
    expect(checksumOf("a;")).not.toBe(checksumOf("b;"));
  });

  it("ships a valid first migration", () => {
    const shipped = loadMigrations();
    expect(shipped[0]?.name).toBe("init");
  });
});

describe("migrate", () => {
  it("applies the shipped migrations once, then does nothing", () => {
    const db = memoryDb();
    const first = migrate(db);
    expect(first.applied).toEqual(loadMigrations().map((m) => m.id));
    expect(tableNames(db)).toEqual(
      expect.arrayContaining(["meta", "schema_migrations", "search_index"]),
    );
    const appliedAt = db.prepare("SELECT applied_at FROM schema_migrations WHERE id = 1").get();
    expect(String(appliedAt?.applied_at)).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    expect(migrate(db)).toEqual({ applied: [] });
    expect(ledger(db)).toHaveLength(loadMigrations().length);
  });

  it("applies in order and records id and name", () => {
    const db = memoryDb();
    const dir = migrationDir({
      "002_add_b.sql": "CREATE TABLE b (a_id INTEGER REFERENCES a(id));",
      "001_add_a.sql": "CREATE TABLE a (id INTEGER PRIMARY KEY);",
    });
    expect(migrate(db, loadMigrations(dir)).applied).toEqual([1, 2]);
    expect(ledger(db)).toEqual([
      { id: 1, name: "add_a" },
      { id: 2, name: "add_b" },
    ]);
  });

  it("applies only the new ones when a later migration is added", () => {
    const db = memoryDb();
    const one = loadMigrations(migrationDir({ "001_a.sql": "CREATE TABLE a (x);" }));
    migrate(db, one);
    const two = loadMigrations(
      migrationDir({ "001_a.sql": "CREATE TABLE a (x);", "002_b.sql": "CREATE TABLE b (x);" }),
    );
    expect(migrate(db, two).applied).toEqual([2]);
  });

  it("rolls back a failing migration and stops, keeping the earlier ones", () => {
    const db = memoryDb();
    const dir = migrationDir({
      "001_good.sql": "CREATE TABLE good (x);",
      "002_bad.sql": "CREATE TABLE half_done (x);\nINSERT INTO missing_table VALUES (1);",
      "003_never.sql": "CREATE TABLE never (x);",
    });
    let caught: unknown;
    try {
      migrate(db, loadMigrations(dir));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MigrationError);
    expect((caught as MigrationError).migrationId).toBe(2);
    expect((caught as MigrationError).message).toMatch(/rolled back/);
    expect((caught as MigrationError).cause).toBeInstanceOf(Error);
    expect(db.isTransaction).toBe(false);
    expect(tableNames(db)).toContain("good");
    expect(tableNames(db)).not.toContain("half_done");
    expect(tableNames(db)).not.toContain("never");
    expect(ledger(db)).toEqual([{ id: 1, name: "good" }]);

    // Fixing the unapplied file lets the run continue from where it stopped.
    writeFileSync(join(dir, "002_bad.sql"), "CREATE TABLE half_done (x);");
    expect(migrate(db, loadMigrations(dir)).applied).toEqual([2, 3]);
  });

  it("refuses an applied migration whose file changed", () => {
    const db = memoryDb();
    const original = loadMigrations(migrationDir({ "001_a.sql": "CREATE TABLE a (x);" }));
    migrate(db, original);
    const first = original[0] as Migration;
    const tampered: Migration[] = [
      { ...first, sql: "CREATE TABLE a (x, y);", checksum: checksumOf("CREATE TABLE a (x, y);") },
    ];
    expect(() => migrate(db, tampered)).toThrow(/changed after it was applied/);
    const renamed: Migration[] = [{ ...first, name: "renamed" }];
    expect(() => migrate(db, renamed)).toThrow(/changed after it was applied/);
  });

  it("refuses a database that has a migration this version does not know", () => {
    const db = memoryDb();
    migrate(
      db,
      loadMigrations(migrationDir({ "001_a.sql": "CREATE TABLE a (x);", "002_b.sql": "" })),
    );
    const older = loadMigrations(migrationDir({ "001_a.sql": "CREATE TABLE a (x);" }));
    expect(() => migrate(db, older)).toThrow(/newer version/);
  });
});
