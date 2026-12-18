import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readApplicationsWorkspace } from "../arsenal/src/applications/readers.ts";
import { APPLICATION_DOC_TYPE, syncApplications } from "../arsenal/src/applications/sync.ts";
import { closeDatabase, MEMORY, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { search } from "../arsenal/src/db/search.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const created: string[] = [];
const opened: Database[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-r5-"));
  created.push(dir);
  return dir;
}

function memoryDb(): Database {
  const db = openDatabase(MEMORY);
  opened.push(db);
  migrate(db);
  return db;
}

const HEADER =
  "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |\n" +
  "|---|---|---|---|---|---|---|---|---|---|\n";

function row(num: string, company: string, notes = "note", report = "-"): string {
  return (
    "| " +
    num +
    " | 2026-11-03 | " +
    company +
    " | Direct | Engineer | 4.0/5 | Applied | no | " +
    report +
    " | " +
    notes +
    " |\n"
  );
}

function tracker(dir: string, body: string): void {
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(join(dir, "data", "applications.md"), body);
}

afterEach(() => {
  while (opened.length > 0) {
    const db = opened.pop();
    if (db) closeDatabase(db);
  }
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("rows after blank lines and headings", () => {
  it("indexes valid rows after a blank line and a heading", () => {
    const dir = tempDir();
    tracker(
      dir,
      HEADER +
        row("1", "First Co") +
        "\n" +
        row("2", "After Blank Co") +
        "\n## Archive\n\n" +
        row("3", "After Heading Co"),
    );
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(snap.rows.map((r) => r.company)).toEqual([
      "First Co",
      "After Blank Co",
      "After Heading Co",
    ]);
    expect(snap.issueCount).toBe(0);
  });

  it("still ignores rows of an unrelated table", () => {
    const dir = tempDir();
    tracker(dir, HEADER + row("1", "First Co") + "\n| Key | Value |\n|---|---|\n| a | b |\n");
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(snap.rows.map((r) => r.company)).toEqual(["First Co"]);
    expect(snap.issueCount).toBe(0);
  });
});

describe("dangling ledger link", () => {
  it("treats a dangling status-log.tsv link as a missing ledger", () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    tracker(dir, HEADER + row("1", "Dangling Co"));
    try {
      symlinkSync("missing-ledger.tsv", join(dir, "data", "status-log.tsv"));
    } catch {
      return;
    }
    const db = memoryDb();
    const result = syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    expect(result.error).toBeUndefined();
    expect(result.rowCount).toBe(1);
  });
});

describe("per-field search cap", () => {
  it("keeps the report searchable when notes are huge", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "reports"));
    writeFileSync(join(dir, "reports", "a.md"), "UniqueReportToken77");
    tracker(dir, HEADER + row("1", "Huge Notes Co", "n".repeat(5_200_000), "[1](../reports/a.md)"));
    const db = memoryDb();
    const result = syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    expect(result.error).toBeUndefined();
    expect(search(db, { text: "UniqueReportToken77", docType: APPLICATION_DOC_TYPE }).length).toBe(
      1,
    );
  });
});
