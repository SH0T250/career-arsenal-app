import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { loadMigrations, migrate } from "../arsenal/src/db/migrate.ts";
import { removeDocument, search, toFtsQuery, upsertDocument } from "../arsenal/src/db/search.ts";

let db: Database;
const open: Database[] = [];
const tempDirs: string[] = [];
afterAll(() => {
  for (const each of open) closeDatabase(each);
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  db = openDatabase(":memory:");
  open.push(db);
  migrate(db);
});

function count(): number {
  return Number(db.prepare("SELECT count(*) AS n FROM search_index").get()?.n);
}

function docCount(): number {
  return Number(db.prepare("SELECT count(*) AS n FROM search_docs").get()?.n);
}

describe("toFtsQuery", () => {
  it("quotes every word so FTS5 operators are plain text", () => {
    expect(toFtsQuery("project manager")).toBe('"project" "manager"');
    expect(toFtsQuery("  a   b ")).toBe('"a" "b"');
    expect(toFtsQuery("NOT OR AND NEAR(x)")).toBe('"NOT" "OR" "AND" "NEAR(x)"');
    expect(toFtsQuery("title:secret body*")).toBe('"title:secret" "body*"');
  });

  it("doubles quotes inside a word", () => {
    expect(toFtsQuery('say "hi"')).toBe('"say" """hi"""');
    expect(toFtsQuery('O"Brien')).toBe('"O""Brien"');
  });

  it("returns null when nothing searchable is left", () => {
    expect(toFtsQuery("")).toBeNull();
    expect(toFtsQuery('   " * ( ) - ^ :  ')).toBeNull();
  });
});

describe("search", () => {
  beforeEach(() => {
    upsertDocument(db, {
      docType: "report",
      docId: "reports/001-acme.md",
      title: "Implementation lead at Acme",
      body: "Lead a software implementation for a construction firm. Training end users.",
    });
    upsertDocument(db, {
      docType: "report",
      docId: "reports/002-globex.md",
      title: "Operations coordinator at Globex",
      body: "Coordinate schedules. Some implementation support is part of the role.",
    });
    upsertDocument(db, {
      docType: "lead",
      docId: "lead-17",
      title: "Field engineer",
      body: "Site visits and inspections. Résumé review in round one.",
    });
  });

  it("finds matching documents and ranks title matches first", () => {
    const results = search(db, { text: "implementation" });
    expect(results.map((r) => r.docId)).toEqual(["reports/001-acme.md", "reports/002-globex.md"]);
    expect(results[0]?.score).toBeGreaterThan(results[1]?.score ?? Infinity);
    // The best match for this word is in the title, so the snippet comes from the title.
    expect(results[0]?.snippet).toBe("[Implementation] lead at Acme");
    // The second document only has it in the body.
    expect(results[1]?.snippet).toContain("[implementation]");
  });

  it("takes the snippet from whichever of title and body matches", () => {
    upsertDocument(db, {
      docType: "note",
      docId: "t",
      title: "Zebra crossing",
      body: "Plain text.",
    });
    upsertDocument(db, {
      docType: "note",
      docId: "b",
      title: "Plain title",
      body: "A quiet zebra.",
    });
    const byId = new Map(search(db, { text: "zebra" }).map((r) => [r.docId, r.snippet]));
    expect(byId.get("t")).toBe("[Zebra] crossing");
    expect(byId.get("b")).toBe("A quiet [zebra].");
  });

  it("requires every word", () => {
    expect(search(db, { text: "implementation construction" }).map((r) => r.docId)).toEqual([
      "reports/001-acme.md",
    ]);
    expect(search(db, { text: "implementation unicorn" })).toEqual([]);
  });

  it("filters by type and honors the limit", () => {
    expect(search(db, { text: "implementation", docType: "lead" })).toEqual([]);
    expect(search(db, { text: "implementation", limit: 1 })).toHaveLength(1);
  });

  it("ignores case and accents", () => {
    expect(search(db, { text: "RESUME" }).map((r) => r.docId)).toEqual(["lead-17"]);
  });

  it("treats quotes and operators in typed text as plain words, never as syntax", () => {
    for (const text of [
      '"',
      '"implementation',
      "implementation OR",
      "NOT implementation",
      "implementation*",
      "title:acme",
      "NEAR(implementation lead)",
      "^lead",
      "(implementation",
      "a AND",
      "-implementation",
    ]) {
      expect(() => search(db, { text }), text).not.toThrow();
    }
    // OR is a word to find, not an operator: no document has it.
    expect(search(db, { text: "implementation OR field" })).toEqual([]);
  });

  it("treats a NUL character in typed text as a space instead of failing", () => {
    expect(toFtsQuery("a\0b")).toBe('"a" "b"');
    expect(toFtsQuery("\0")).toBeNull();
    expect(() => search(db, { text: "implementation\0construction" })).not.toThrow();
    expect(search(db, { text: "implementation\0construction" }).map((r) => r.docId)).toEqual([
      "reports/001-acme.md",
    ]);
    expect(search(db, { text: "\0" })).toEqual([]);
  });

  it("returns nothing for blank or punctuation-only text", () => {
    expect(search(db, { text: "" })).toEqual([]);
    expect(search(db, { text: '  ** "" ' })).toEqual([]);
  });

  it("replaces a document with the same type and id", () => {
    expect(count()).toBe(3);
    upsertDocument(db, {
      docType: "lead",
      docId: "lead-17",
      title: "Field engineer",
      body: "Now about drones.",
    });
    expect(count()).toBe(3);
    expect(search(db, { text: "inspections" })).toEqual([]);
    expect(search(db, { text: "drones" }).map((r) => r.docId)).toEqual(["lead-17"]);
  });

  it("removes a document", () => {
    expect(removeDocument(db, "lead", "lead-17")).toBe(true);
    expect(removeDocument(db, "lead", "lead-17")).toBe(false);
    expect(count()).toBe(2);
    expect(docCount()).toBe(2);
    expect(search(db, { text: "inspections" })).toEqual([]);
  });

  it("keeps the lookup table and the index in step through adds, replaces and removes", () => {
    for (let round = 0; round < 3; round += 1) {
      upsertDocument(db, { docType: "note", docId: "n", title: `Round ${round}`, body: "same" });
      expect(count()).toBe(4);
      expect(docCount()).toBe(4);
    }
    expect(removeDocument(db, "note", "n")).toBe(true);
    expect(count()).toBe(3);
    expect(docCount()).toBe(3);
    // The same id under another type is another document.
    upsertDocument(db, { docType: "note", docId: "lead-17", title: "Other", body: "other" });
    expect(count()).toBe(4);
    expect(removeDocument(db, "note", "lead-17")).toBe(true);
    expect(search(db, { text: "inspections" }).map((r) => r.docId)).toEqual(["lead-17"]);
  });

  it("finds a document by type and id with an index, not a scan of the whole table", () => {
    const plan = db
      .prepare("EXPLAIN QUERY PLAN SELECT id FROM search_docs WHERE doc_type = ? AND doc_id = ?")
      .all("report", "x")
      .map((row) => String(row.detail))
      .join(" | ");
    expect(plan).toMatch(/SEARCH search_docs USING (COVERING )?INDEX/);
    expect(plan).not.toMatch(/SCAN/);
  });

  it("does not merge documents whose ids differ only by surrounding spaces", () => {
    for (const docId of [" a", "a ", "\ta", "a\n", " ", ""]) {
      expect(
        () => upsertDocument(db, { docType: "note", docId, title: "", body: "" }),
        JSON.stringify(docId),
      ).toThrow(/docId|too small/i);
    }
    expect(() => removeDocument(db, "note", " a")).toThrow(/whitespace/);
    upsertDocument(db, { docType: "note", docId: "a b", title: "Spaced", body: "inside is fine" });
    upsertDocument(db, { docType: "note", docId: "a", title: "Plain", body: "inside is fine" });
    expect(
      search(db, { text: "inside" })
        .map((r) => r.docId)
        .sort(),
    ).toEqual(["a", "a b"]);
  });

  it("refuses NUL characters in document titles", () => {
    expect(() =>
      upsertDocument(db, { docType: "note", docId: "nul-title", title: "Bad\0Title", body: "ok" }),
    ).toThrow(/title must not contain NUL/);
  });

  it("reads and writes main.search_index even if a temp table shadows search_index", () => {
    db.exec("CREATE TEMP TABLE search_index (doc_type TEXT, doc_id TEXT, title TEXT, body TEXT);");
    upsertDocument(db, {
      docType: "note",
      docId: "shadow-check",
      title: "Shadow check",
      body: "unique shadow token",
    });
    // Replace the same docId so the DELETE + INSERT replace path is exercised under shadowing.
    upsertDocument(db, {
      docType: "note",
      docId: "shadow-check",
      title: "Shadow check updated",
      body: "replaced shadow token",
    });
    expect(search(db, { text: "unique" })).toEqual([]);
    expect(search(db, { text: "replaced" }).map((r) => r.docId)).toEqual(["shadow-check"]);
    expect(removeDocument(db, "note", "shadow-check")).toBe(true);
    expect(search(db, { text: "replaced" })).toEqual([]);
    const remaining = db
      .prepare("SELECT count(*) AS n FROM main.search_index WHERE doc_id = ?")
      .get("shadow-check") as { n: number };
    expect(remaining.n).toBe(0);
  });

  it("refuses ids that SQLite would store as another id", () => {
    for (const docId of ["a\ud800", "\udc00b", "x\ud83d"]) {
      expect(
        () => upsertDocument(db, { docType: "note", docId, title: "", body: "" }),
        JSON.stringify(docId),
      ).toThrow(/valid text/);
    }
    upsertDocument(db, {
      docType: "note",
      docId: "caf\u00e9 \ud83d\ude00",
      title: "ok",
      body: "emoji id",
    });
    expect(search(db, { text: "emoji" }).map((r) => r.docId)).toEqual(["caf\u00e9 \ud83d\ude00"]);
  });

  it("does not leave the connection in a transaction when the cleanup itself fails", () => {
    const { mine } = twoConnections();
    const wrapped = watched(mine, {
      prefix: "zzz",
      failPrefix: "INSERT INTO main.search_index",
      failExecPrefix: "ROLLBACK TO",
    });
    expect(() =>
      upsertDocument(wrapped, { docType: "note", docId: "target", title: "T", body: "new words" }),
    ).toThrow(/simulated failure/);
    expect(mine.isTransaction).toBe(false);
    // The connection is usable straight away.
    upsertDocument(mine, { docType: "note", docId: "again", title: "A", body: "fine now" });
    expect(search(mine, { text: "fine" }).map((r) => r.docId)).toEqual(["again"]);
  });

  it("keeps the real error when SQLite undoes the savepoint itself (disk full)", (ctx) => {
    const dir = mkdtempSync(join(tmpdir(), "arsenal-full-"));
    tempDirs.push(dir);
    const small = openDatabase(join(dir, "arsenal.db"));
    open.push(small);
    migrate(small);
    const pages = Number(small.prepare("PRAGMA page_count").get()?.page_count);
    small.exec(`PRAGMA max_page_count = ${pages + 2};`);
    let caught: unknown;
    try {
      upsertDocument(small, {
        docType: "note",
        docId: "big",
        title: "t",
        body: "word ".repeat(200_000),
      });
    } catch (error) {
      caught = error;
    }
    // A SQLite build that lets the write fit would not exercise the fix, so skip there.
    if (caught === undefined) ctx.skip();
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/full/i);
    expect((caught as Error).message).not.toMatch(/savepoint/i);
    // Whether SQLite undid the savepoint itself or our cleanup did, nothing is left half done.
    expect(small.isTransaction).toBe(false);
    expect(small.prepare("SELECT count(*) AS n FROM main.search_docs").get()?.n).toBe(0);
  });

  it("drops legacy NUL ids in any database text encoding, and keeps every other row", () => {
    for (const encoding of ["UTF-8", "UTF-16le", "UTF-16be"]) {
      const fresh = openDatabase(":memory:");
      open.push(fresh);
      // The encoding can only be chosen before the first table exists.
      fresh.exec(`PRAGMA encoding = '${encoding}';`);
      const shipped = loadMigrations();
      migrate(fresh, shipped.slice(0, 1));
      expect(fresh.prepare("PRAGMA encoding").get()?.encoding, encoding).toBe(encoding);
      const insert = fresh.prepare(
        "INSERT INTO search_index (doc_type, doc_id, title, body) VALUES (?, ?, ?, ?)",
      );
      insert.run("note", "old", "Old", "plain row");
      insert.run("note", "a\0b", "Bad", "nul row");
      migrate(fresh, shipped);
      expect(
        search(fresh, { text: "plain" }).map((r) => r.docId),
        encoding,
      ).toEqual(["old"]);
      expect(search(fresh, { text: "nul" }), encoding).toEqual([]);
    }
  });

  it("refuses a NUL in an id, and drops old rows that have one when it upgrades", () => {
    expect(() =>
      upsertDocument(db, { docType: "note", docId: "a\0b", title: "", body: "" }),
    ).toThrow(/NUL/);
    expect(() => removeDocument(db, "note", "a\0b")).toThrow(/NUL/);
    const fresh = openDatabase(":memory:");
    open.push(fresh);
    const shipped = loadMigrations();
    migrate(fresh, shipped.slice(0, 1));
    const insert = fresh.prepare(
      "INSERT INTO search_index (doc_type, doc_id, title, body) VALUES (?, ?, ?, ?)",
    );
    insert.run("note", "a\0b", "Old", "old row");
    insert.run("note", "a", "Keep", "keep row");
    migrate(fresh, shipped);
    // The row whose id was cut short on read is gone, so it cannot be shown as "a" and
    // then remove the real "a". The other row is untouched.
    expect(search(fresh, { text: "old" })).toEqual([]);
    expect(search(fresh, { text: "keep" }).map((r) => r.docId)).toEqual(["a"]);
    expect(fresh.prepare("SELECT count(*) AS n FROM search_docs").get()?.n).toBe(1);
    expect(fresh.prepare("SELECT count(*) AS n FROM search_index").get()?.n).toBe(1);
  });

  it("filters by type in both directions", () => {
    const types = (docType: string): string[] =>
      search(db, { text: "implementation", docType })
        .map((r) => r.docId)
        .sort();
    upsertDocument(db, { docType: "lead", docId: "lead-18", title: "Implementation", body: "x" });
    expect(types("lead")).toEqual(["lead-18"]);
    expect(types("report")).toEqual(["reports/001-acme.md", "reports/002-globex.md"]);
    expect(types("note")).toEqual([]);
  });

  it("undoes a failed replace and a failed remove completely, with no caller transaction", () => {
    // Make the second write of each operation fail: search_index becomes a view.
    db.exec("DROP TABLE search_index; CREATE VIEW search_index AS SELECT 1 AS rowid;");
    expect(() =>
      upsertDocument(db, { docType: "note", docId: "new", title: "t", body: "b" }),
    ).toThrow(/view/);
    expect(docCount()).toBe(3);
    expect(db.isTransaction).toBe(false);
    expect(() => removeDocument(db, "lead", "lead-17")).toThrow(/view/);
    expect(docCount()).toBe(3);
    expect(db.isTransaction).toBe(false);
  });

  /**
   * Wraps a connection so that `before` runs once, right before the first
   * prepared statement whose text starts with `prefix`. `fail` can make a
   * statement throw when it runs.
   */
  function watched(
    target: Database,
    hooks: { prefix: string; before?: () => void; failPrefix?: string; failExecPrefix?: string },
  ): Database {
    let fired = false;
    return new Proxy(target, {
      get(real, name) {
        const value = Reflect.get(real, name, real) as unknown;
        if (name === "exec" && hooks.failExecPrefix !== undefined) {
          const failExec = hooks.failExecPrefix;
          return (sql: string) => {
            if (sql.startsWith(failExec)) throw new Error("simulated cleanup failure");
            return real.exec(sql);
          };
        }
        if (name !== "prepare") return typeof value === "function" ? value.bind(real) : value;
        return (sql: string) => {
          if (!fired && sql.trimStart().startsWith(hooks.prefix)) {
            fired = true;
            hooks.before?.();
          }
          const statement = real.prepare(sql);
          if (hooks.failPrefix !== undefined && sql.trimStart().startsWith(hooks.failPrefix)) {
            return new Proxy(statement, {
              get(stmt, key) {
                if (key === "run") {
                  return () => {
                    throw new Error("simulated failure");
                  };
                }
                const member = Reflect.get(stmt, key, stmt) as unknown;
                return typeof member === "function" ? member.bind(stmt) : member;
              },
            });
          }
          return statement;
        };
      },
    });
  }

  function twoConnections(): { mine: Database; other: Database } {
    const dir = mkdtempSync(join(tmpdir(), "arsenal-contend-"));
    tempDirs.push(dir);
    const file = join(dir, "arsenal.db");
    const mine = openDatabase(file);
    const other = openDatabase(file);
    open.push(mine, other);
    migrate(mine);
    upsertDocument(mine, {
      docType: "note",
      docId: "target",
      title: "Target",
      body: "original words",
    });
    return { mine, other };
  }

  it("removes a document even when another connection commits just before its first write", () => {
    const { mine, other } = twoConnections();
    // A read-first removal would hold an old snapshot here and fail with a busy-snapshot error.
    const wrapped = watched(mine, {
      prefix: "DELETE",
      before: () =>
        upsertDocument(other, { docType: "note", docId: "x", title: "X", body: "other writer" }),
    });
    expect(removeDocument(wrapped, "note", "target")).toBe(true);
    expect(search(mine, { text: "original" })).toEqual([]);
    expect(search(mine, { text: "writer" }).map((r) => r.docId)).toEqual(["x"]);
  });

  it("replaces a document even when another connection commits just before its first write", () => {
    const { mine, other } = twoConnections();
    const wrapped = watched(mine, {
      prefix: "INSERT",
      before: () =>
        upsertDocument(other, { docType: "note", docId: "x", title: "X", body: "other writer" }),
    });
    upsertDocument(wrapped, {
      docType: "note",
      docId: "target",
      title: "Target",
      body: "new words",
    });
    expect(search(mine, { text: "original" })).toEqual([]);
    expect(search(mine, { text: "new" }).map((r) => r.docId)).toEqual(["target"]);
    expect(search(mine, { text: "writer" }).map((r) => r.docId)).toEqual(["x"]);
  });

  it("keeps the old version when a replace fails halfway", () => {
    const { mine } = twoConnections();
    // The old rows are deleted first; the failing step is the insert of the new text.
    const wrapped = watched(mine, { prefix: "zzz", failPrefix: "INSERT INTO main.search_index" });
    expect(() =>
      upsertDocument(wrapped, {
        docType: "note",
        docId: "target",
        title: "Target",
        body: "new words",
      }),
    ).toThrow(/simulated failure/);
    expect(mine.isTransaction).toBe(false);
    expect(search(mine, { text: "original" }).map((r) => r.docId)).toEqual(["target"]);
    expect(search(mine, { text: "new" })).toEqual([]);
  });

  it("handles a row number from before the lookup table that is beyond 2^53", () => {
    const fresh = openDatabase(":memory:");
    open.push(fresh);
    const shipped = loadMigrations();
    migrate(fresh, shipped.slice(0, 1));
    const big = 2n ** 60n;
    fresh
      .prepare(
        "INSERT INTO search_index (rowid, doc_type, doc_id, title, body) VALUES (?, ?, ?, ?, ?)",
      )
      .run(big, "note", "huge", "Huge", "legacy row");
    migrate(fresh, shipped);
    upsertDocument(fresh, { docType: "note", docId: "huge", title: "Huge", body: "replaced row" });
    expect(search(fresh, { text: "replaced" }).map((r) => r.docId)).toEqual(["huge"]);
    expect(search(fresh, { text: "legacy" })).toEqual([]);
    expect(removeDocument(fresh, "note", "huge")).toBe(true);
    expect(search(fresh, { text: "replaced" })).toEqual([]);
  });

  it("validates input at the boundary", () => {
    expect(() =>
      upsertDocument(db, { docType: "Bad Type", docId: "x", title: "", body: "" }),
    ).toThrow(/docType is a short lowercase label/);
    expect(() => upsertDocument(db, { docType: "lead", docId: "  ", title: "", body: "" })).toThrow(
      /whitespace/,
    );
    expect(() => search(db, { text: "x", limit: 0 })).toThrow(/>=1/);
    expect(() => search(db, { text: "x".repeat(501) })).toThrow(/<=500/);
    expect(count()).toBe(3);
  });

  it("works inside a caller's transaction and rolls back with it", () => {
    db.exec("BEGIN;");
    upsertDocument(db, { docType: "note", docId: "n1", title: "Temporary", body: "gone soon" });
    expect(search(db, { text: "temporary" })).toHaveLength(1);
    db.exec("ROLLBACK;");
    expect(search(db, { text: "temporary" })).toEqual([]);
  });
});
