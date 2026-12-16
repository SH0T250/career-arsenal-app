import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { removeDocument, search, toFtsQuery, upsertDocument } from "../arsenal/src/db/search.ts";

let db: Database;
const open: Database[] = [];
afterAll(() => {
  for (const each of open) closeDatabase(each);
});

beforeEach(() => {
  db = openDatabase(":memory:");
  open.push(db);
  migrate(db);
});

function count(): number {
  return Number(db.prepare("SELECT count(*) AS n FROM search_index").get()?.n);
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
    expect(results[0]?.snippet).toContain("[implementation]");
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
  });

  it("validates input at the boundary", () => {
    expect(() =>
      upsertDocument(db, { docType: "Bad Type", docId: "x", title: "", body: "" }),
    ).toThrow();
    expect(() =>
      upsertDocument(db, { docType: "lead", docId: "  ", title: "", body: "" }),
    ).toThrow();
    expect(() => search(db, { text: "x", limit: 0 })).toThrow();
    expect(() => search(db, { text: "x".repeat(501) })).toThrow();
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
