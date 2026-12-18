import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { removeDocument, search, upsertDocument } from "../arsenal/src/db/search.ts";
import {
  checksumOf,
  findTransactionControl,
  hasBindParameter,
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

  it("ships the first two migrations in order", () => {
    const shipped = loadMigrations();
    expect(shipped.slice(0, 2).map((m) => m.name)).toEqual(["init", "search_docs"]);
  });

  it("reads a CRLF file as the same migration as its LF copy", () => {
    const lf = loadMigrations(migrationDir({ "001_a.sql": "CREATE TABLE a (x);\nSELECT 1;\n" }));
    const crlf = loadMigrations(
      migrationDir({ "001_a.sql": "CREATE TABLE a (x);\r\nSELECT 1;\r\n" }),
    );
    expect(crlf[0]?.checksum).toBe(lf[0]?.checksum);
    expect(crlf[0]?.sql).toBe(lf[0]?.sql);
  });
});

describe("transaction control inside a migration", () => {
  const forbidden: [string, string][] = [
    ["COMMIT", "COMMIT;"],
    ["COMMIT", "commit transaction;"],
    ["END", "END TRANSACTION;"],
    ["ROLLBACK", "ROLLBACK;"],
    ["ROLLBACK", "ROLLBACK TO sp;"],
    ["BEGIN", "BEGIN;"],
    ["BEGIN", "BEGIN DEFERRED TRANSACTION;"],
    ["SAVEPOINT", "SAVEPOINT sp;"],
    ["RELEASE", "RELEASE sp;"],
    ["COMMIT", "CREATE TABLE a (x);\nCOMMIT;\nCREATE TABLE b (x);"],
    ["COMMIT", "-- a comment first\n/* and another */ COMMIT"],
    ["BEGIN", "CREATE TABLE a (x); begin"],
  ];

  it("finds each of them, whatever the case or position", () => {
    for (const [word, sql] of forbidden) expect(findTransactionControl(sql), sql).toBe(word);
  });

  it("ignores the same words in strings, comments, quoted names and trigger bodies", () => {
    for (const sql of [
      "CREATE TABLE notes (v TEXT);\nINSERT INTO notes VALUES ('we COMMIT; then ROLLBACK; BEGIN; END');",
      "INSERT INTO notes VALUES ('it''s fine; COMMIT; really');",
      "-- COMMIT;\nCREATE TABLE a (x); /* ROLLBACK; */",
      'CREATE TABLE "begin" ("end" TEXT);',
      "CREATE TABLE [commit] (x);",
      "CREATE TABLE t (x); CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN SELECT 1; SELECT CASE WHEN 1 THEN 2 END; END; SELECT 3;",
      "SELECT CASE WHEN 1 THEN 2 END;",
      "",
    ]) {
      expect(findTransactionControl(sql), sql).toBeUndefined();
    }
  });

  it("refuses a migration file with one, before anything runs", () => {
    const dir = migrationDir({
      "001_a.sql": "CREATE TABLE first_step (x);",
      "002_sneaky.sql": "CREATE TABLE early (x);\nCOMMIT;\nCREATE TABLE late (x);",
    });
    expect(() => loadMigrations(dir)).toThrow(/must not contain COMMIT/);
  });

  it("is not fooled by a bind parameter that swallows a quote mark", () => {
    // SQLite reads $a(') as one parameter token, so the COMMIT after it is real SQL.
    const sql = "CREATE TABLE early (x); SELECT $a('); COMMIT; SELECT $b(');";
    const db = memoryDb();
    expect(() => migrate(db, [{ id: 1, name: "sneaky", checksum: checksumOf(sql), sql }])).toThrow(
      /bind parameters/,
    );
    expect(tableNames(db)).not.toContain("early");
    for (const marker of ["$a", ":a", "@a", "#1", "?", "?1"]) {
      expect(hasBindParameter(`SELECT ${marker};`), marker).toBe(true);
    }
    expect(hasBindParameter("SELECT '$a :a @a ? #1' -- ? $x\n /* @y */ ;")).toBe(false);
  });

  it("understands EXPLAIN in front of a trigger, all the way through migrate()", () => {
    const sql =
      "CREATE TABLE t (x); EXPLAIN CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN SELECT 1; END;";
    expect(findTransactionControl(sql)).toBeUndefined();
    const db = memoryDb();
    expect(
      migrate(db, [{ id: 1, name: "explained", checksum: checksumOf(sql), sql }]).applied,
    ).toEqual([1]);
    // EXPLAIN only describes the trigger; it is not created.
    expect(
      db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").get()?.n,
    ).toBe(0);
  });

  it("is not fooled by U+FEFF, which SQLite reads as a space at the start of a token", () => {
    expect(hasBindParameter("SELECT \ufeff$v;")).toBe(true);
    expect(hasBindParameter("SELECT a\ufeffb;")).toBe(false);
    const db = memoryDb();
    const sql = "CREATE TABLE early (x); SELECT \ufeff$v;";
    expect(() => migrate(db, [{ id: 1, name: "bom", checksum: checksumOf(sql), sql }])).toThrow(
      /bind parameters/,
    );
    expect(tableNames(db)).not.toContain("early");
  });

  it("allows a $ inside a name, and still refuses a real parameter", () => {
    expect(hasBindParameter("CREATE TABLE a$b (c$d INTEGER, x$ TEXT);")).toBe(false);
    expect(hasBindParameter("SELECT a$b FROM t WHERE a$b = $v;")).toBe(true);
    expect(hasBindParameter("SELECT a$b, :c;")).toBe(true);
    const db = memoryDb();
    const sql = "CREATE TABLE a$b (c$d INTEGER);";
    expect(
      migrate(db, [{ id: 1, name: "dollar", checksum: checksumOf(sql), sql }]).applied,
    ).toEqual([1]);
    expect(tableNames(db)).toContain("a$b");
  });

  it("refuses a NUL character, which would cut the SQL short without an error", () => {
    const db = memoryDb();
    const sql = "CREATE TABLE a (x);\0CREATE TABLE b (x);";
    expect(() => migrate(db, [{ id: 1, name: "nul", checksum: checksumOf(sql), sql }])).toThrow(
      /NUL character/,
    );
    expect(tableNames(db)).not.toContain("a");
  });

  it("refuses one passed in as an object, and leaves the database untouched", () => {
    const db = memoryDb();
    const sql = "CREATE TABLE early (x);\nROLLBACK;";
    const sneaky: Migration = { id: 1, name: "sneaky", checksum: checksumOf(sql), sql };
    let caught: unknown;
    try {
      migrate(db, [sneaky]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MigrationError);
    expect((caught as MigrationError).message).toMatch(/must not contain ROLLBACK/);
    expect(tableNames(db)).not.toContain("early");
    expect(db.isTransaction).toBe(false);
  });

  it("applies a migration that only mentions these words in a string", () => {
    const db = memoryDb();
    const dir = migrationDir({
      "001_notes.sql":
        "CREATE TABLE notes (v TEXT);\nINSERT INTO notes VALUES ('COMMIT; ROLLBACK; BEGIN; END');",
    });
    expect(migrate(db, loadMigrations(dir)).applied).toEqual([1]);
    expect(db.prepare("SELECT v FROM notes").get()?.v).toBe("COMMIT; ROLLBACK; BEGIN; END");
  });

  it("applies a migration with a trigger, whose body has its own BEGIN and END", () => {
    const db = memoryDb();
    const dir = migrationDir({
      "001_trigger.sql": [
        "CREATE TABLE t (x INTEGER);",
        "CREATE TABLE log (x INTEGER);",
        "CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN",
        "  INSERT INTO log VALUES (new.x);",
        "END;",
      ].join("\n"),
    });
    expect(migrate(db, loadMigrations(dir)).applied).toEqual([1]);
    db.exec("INSERT INTO t VALUES (7);");
    expect(db.prepare("SELECT x FROM log").get()?.x).toBe(7);
  });
});

describe("migrations passed in as objects", () => {
  function make(id: number, name: string, sql: string): Migration {
    return { id, name, checksum: checksumOf(sql), sql };
  }

  it("get the same checks as migration files", () => {
    const db = memoryDb();
    const good = make(1, "good", "CREATE TABLE good (x);");
    expect(() => migrate(db, [make(1, "Bad Name", "")])).toThrow(/is not valid/);
    expect(() => migrate(db, [make(1, "trailing_", "")])).toThrow(/is not valid/);
    expect(() => migrate(db, [make(0, "zero", "")])).toThrow(/is not valid/);
    expect(() => migrate(db, [{ ...good, checksum: "abc" }])).toThrow(/checksum does not match/);
    expect(() => migrate(db, [make(2, "gap", "")])).toThrow(/no gaps or repeats/);
    expect(() => migrate(db, [good, make(1, "again", "")])).toThrow(/no gaps or repeats/);
    expect(tableNames(db)).not.toContain("good");
  });

  it("reject a list with a null or a hole without a TypeError", () => {
    const db = memoryDb();
    const good = make(1, "good", "");
    const hole: unknown[] = [good];
    hole[2] = make(3, "three", "");
    for (const list of [[null], hole] as unknown as Migration[][]) {
      expect(() => migrate(db, list)).toThrow(MigrationError);
    }
  });

  it("stop at id 999, even for a list with no gaps", () => {
    const db = memoryDb();
    const all = Array.from({ length: 1000 }, (_, index) => make(index + 1, `step${index + 1}`, ""));
    expect(() => migrate(db, all)).toThrow(/stop at 999/);
    expect(tableNames(db)).not.toContain("schema_migrations");
    expect(migrate(db, all.slice(0, 999)).applied).toHaveLength(999);
  });

  it("run the checked copy, even if the caller's object changes afterwards", () => {
    const db = memoryDb();
    const sql = "CREATE TABLE checked (x);";
    let reads = 0;
    const tricky = {
      id: 1,
      name: "tricky",
      checksum: checksumOf(sql),
      get sql(): string {
        reads += 1;
        return reads === 1 ? sql : "DROP TABLE schema_migrations;";
      },
    };
    migrate(db, [tricky]);
    expect(tableNames(db)).toContain("checked");
    expect(tableNames(db)).toContain("schema_migrations");
  });

  it("produces the same checksum for \r\r\n whether loaded from a file or passed as an object", () => {
    const raw = "CREATE TABLE crlf_once (note TEXT);\r\r\n";
    const dir = migrationDir({ "001_crlf_once.sql": raw });
    const [fromFile] = loadMigrations(dir);
    const asObject = make(1, "crlf_once", raw);
    expect(fromFile?.checksum).toBe(asObject.checksum);
    const db = memoryDb();
    expect(migrate(db, [fromFile!]).applied).toEqual([1]);
    expect(migrate(db, [asObject]).applied).toEqual([]);
  });

  it("still recognizes a legacy single-pass CRLF checksum in an existing ledger", async () => {
    const { createHash } = await import("node:crypto");
    const raw = "CREATE TABLE legacy_crlf (note TEXT);\r\r\n";
    const legacyHash = createHash("sha256")
      .update(raw.replace(/\r\n/g, "\n"), "utf8")
      .digest("hex");
    const db = memoryDb();
    db.exec(`
      CREATE TABLE main.schema_migrations (
        id INTEGER PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE legacy_crlf (note TEXT);
    `);
    db.prepare(
      "INSERT INTO main.schema_migrations (id, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
    ).run(1, "legacy_crlf", legacyHash, new Date().toISOString());

    expect(migrate(db, [make(1, "legacy_crlf", raw)]).applied).toEqual([]);
    // Editing the actual SQL still fails checksum validation.
    expect(() =>
      migrate(db, [make(1, "legacy_crlf", "CREATE TABLE legacy_crlf (x TEXT);\r\r\n")]),
    ).toThrow(/changed after it was applied/);
  });

  it("run in number order whatever order they are given in", () => {
    const db = memoryDb();
    const a = make(1, "a", "CREATE TABLE a (id INTEGER PRIMARY KEY);");
    const b = make(2, "b", "CREATE TABLE b (a_id INTEGER REFERENCES a(id));");
    expect(migrate(db, [b, a]).applied).toEqual([1, 2]);
  });
});

describe("the ledger table", () => {
  it("is always the one in main, even if a migration makes a temp table with the same name", () => {
    const db = memoryDb();
    const sql =
      "CREATE TEMP TABLE schema_migrations (id INTEGER, name TEXT, checksum TEXT, applied_at TEXT);";
    expect(
      migrate(db, [{ id: 1, name: "shadow", checksum: checksumOf(sql), sql }]).applied,
    ).toEqual([1]);
    expect(db.prepare("SELECT count(*) AS n FROM main.schema_migrations").get()?.n).toBe(1);
    expect(db.prepare("SELECT count(*) AS n FROM temp.schema_migrations").get()?.n).toBe(0);
  });

  it("is found again after reopening, so nothing runs twice", () => {
    const dir = mkdtempSync(join(tmpdir(), "arsenal-ledger-"));
    made.push(dir);
    const file = join(dir, "arsenal.db");
    const sql =
      "CREATE TEMP TABLE schema_migrations (id INTEGER, name TEXT, checksum TEXT, applied_at TEXT);\nCREATE TABLE real_table (x);";
    const list = [{ id: 1, name: "shadow", checksum: checksumOf(sql), sql }];
    const first = openDatabase(file);
    open.push(first);
    migrate(first, list);
    closeDatabase(first);
    const second = openDatabase(file);
    open.push(second);
    expect(migrate(second, list)).toEqual({ applied: [] });
  });
});

describe("line endings", () => {
  it("runs the same text the checksum covers, so CRLF and LF files store the same data", () => {
    const sqlLf = "CREATE TABLE t (v TEXT);\nINSERT INTO t VALUES ('a\nb');\n";
    const sqlCrlf = sqlLf.replaceAll("\n", "\r\n");
    const stored: string[] = [];
    for (const sql of [sqlLf, sqlCrlf]) {
      const db = memoryDb();
      migrate(db, loadMigrations(migrationDir({ "001_t.sql": sql })));
      stored.push(String(db.prepare("SELECT v FROM t").get()?.v));
    }
    expect(stored).toEqual(["a\nb", "a\nb"]);
  });

  it("normalizes the text of an object passed in, too", () => {
    const db = memoryDb();
    const sql = "CREATE TABLE t (v TEXT);\r\nINSERT INTO t VALUES ('a\r\nb');";
    migrate(db, [{ id: 1, name: "t", checksum: checksumOf(sql), sql }]);
    expect(db.prepare("SELECT v FROM t").get()?.v).toBe("a\nb");
  });
});

describe("migrate", () => {
  it("applies the shipped migrations once, then does nothing", () => {
    const db = memoryDb();
    const first = migrate(db);
    expect(first.applied).toEqual(loadMigrations().map((m) => m.id));
    expect(tableNames(db)).toEqual(
      expect.arrayContaining([
        "meta",
        "schema_migrations",
        "search_index",
        "applications",
        "status_events",
      ]),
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

  it("backfills documents indexed before the search_docs step", () => {
    const db = memoryDb();
    const shipped = loadMigrations();
    expect(migrate(db, shipped.slice(0, 1)).applied).toEqual([1]);
    db.exec(
      "INSERT INTO search_index (doc_type, doc_id, title, body) VALUES ('note', 'old', 'Old', 'kept text');",
    );
    expect(migrate(db, shipped.slice(0, 2)).applied).toEqual([2]);
    const row = db.prepare("SELECT d.doc_type, d.doc_id FROM search_docs d").get();
    expect(row?.doc_type).toBe("note");
    expect(row?.doc_id).toBe("old");
    expect(search(db, { text: "kept" }).map((r) => r.docId)).toEqual(["old"]);
  });

  it("takes no write lock when there is nothing to apply", () => {
    const dir = mkdtempSync(join(tmpdir(), "arsenal-lock-"));
    made.push(dir);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "arsenal.db");
    const holder = openDatabase(file);
    const current = openDatabase(file);
    open.push(holder, current);
    migrate(holder);
    // The holder keeps the write lock; the second connection must not wait for it.
    current.exec("PRAGMA busy_timeout = 0;");
    holder.exec("BEGIN IMMEDIATE;");
    try {
      expect(migrate(current)).toEqual({ applied: [] });
    } finally {
      holder.exec("ROLLBACK;");
    }
  });

  it("notices a newer step that another process added while it waited for the write lock", () => {
    const dir = mkdtempSync(join(tmpdir(), "arsenal-stale-"));
    made.push(dir);
    const file = join(dir, "arsenal.db");
    const older = openDatabase(file);
    const newer = openDatabase(file);
    open.push(older, newer);
    const one = migrationDir({ "001_a.sql": "CREATE TABLE a (x);" });
    const two = migrationDir({
      "001_a.sql": "CREATE TABLE a (x);",
      "002_b.sql": "CREATE TABLE b (x);",
    });
    // Just before the older runner takes the lock, the newer one applies both steps.
    let fired = false;
    const wrapped = new Proxy(older, {
      get(real, name) {
        const value = Reflect.get(real, name, real) as unknown;
        if (name !== "exec") return typeof value === "function" ? value.bind(real) : value;
        return (sql: string) => {
          if (!fired && sql.startsWith("BEGIN IMMEDIATE")) {
            fired = true;
            migrate(newer, loadMigrations(two));
          }
          return real.exec(sql);
        };
      },
    });
    expect(() => migrate(wrapped, loadMigrations(one))).toThrow(/newer version/);
    expect(fired).toBe(true);
  });

  it("keeps its tables in main even if an earlier step made temp tables with the same names", () => {
    const db = memoryDb();
    const shipped = loadMigrations();
    const first = shipped[0] as Migration;
    const sql =
      first.sql +
      "\nCREATE TEMP TABLE search_docs (id INTEGER, doc_type TEXT, doc_id TEXT);" +
      "\nCREATE TEMP TABLE schema_migrations (id INTEGER, name TEXT, checksum TEXT, applied_at TEXT);";
    const shadowed: Migration = { ...first, sql, checksum: checksumOf(sql) };
    migrate(db, [shadowed]);
    db.exec(
      "INSERT INTO main.search_index (doc_type, doc_id, title, body) VALUES ('note', 'old', 'Old', 'kept text');",
    );
    expect(migrate(db, [shadowed, ...shipped.slice(1)]).applied).toEqual(
      shipped.slice(1).map((m) => m.id),
    );
    expect(db.prepare("SELECT count(*) AS n FROM main.search_docs").get()?.n).toBe(1);
    expect(db.prepare("SELECT count(*) AS n FROM temp.search_docs").get()?.n).toBe(0);
    // The search helpers also use main, not the temp copy.
    upsertDocument(db, { docType: "note", docId: "new", title: "New", body: "fresh text" });
    expect(
      search(db, { text: "text" })
        .map((r) => r.docId)
        .sort(),
    ).toEqual(["new", "old"]);
    expect(removeDocument(db, "note", "old")).toBe(true);
    expect(db.prepare("SELECT count(*) AS n FROM main.search_docs").get()?.n).toBe(1);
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
