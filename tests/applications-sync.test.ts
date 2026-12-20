import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  APPLICATION_DOC_TYPE,
  resolveAppliedDate,
  syncApplications,
} from "../arsenal/src/applications/sync.ts";
import { closeDatabase, MEMORY, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { search } from "../arsenal/src/db/search.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const demoDir = resolve(repoRoot, "demo");

const created: string[] = [];
const opened: Database[] = [];

function tempWorkspaceFromDemo(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-sync-"));
  created.push(dir);
  cpSync(demoDir, dir, { recursive: true });
  return dir;
}

function openMigratedMemory(): Database {
  const db = openDatabase(MEMORY);
  opened.push(db);
  migrate(db);
  return db;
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

describe("resolveAppliedDate", () => {
  it("uses the last surviving Applied event from the ledger", () => {
    const res = resolveAppliedDate("2026-11-01", [
      {
        num: 1,
        date: "2026-11-03",
        fromState: null,
        fromId: null,
        toState: "Applied",
        toId: "applied",
        source: "set-status",
        note: "",
        lineNo: 1,
      },
      {
        num: 1,
        date: "2026-11-05",
        fromState: "Applied",
        fromId: "applied",
        toState: "Interview",
        toId: "interview",
        source: "web",
        note: "",
        lineNo: 2,
      },
    ]);
    expect(res).toEqual({ appliedDate: "2026-11-03", appliedDateApprox: false });
  });

  it("applies correction and retraction ledger lines", () => {
    const corrected = resolveAppliedDate("2026-11-01", [
      {
        num: 1,
        date: "2026-11-03",
        fromState: null,
        fromId: null,
        toState: "Applied",
        toId: "applied",
        source: "set-status",
        note: "",
        lineNo: 1,
      },
      {
        num: 1,
        date: "2026-11-02",
        fromState: null,
        fromId: null,
        toState: "Applied",
        toId: "applied",
        source: "correction",
        note: "fix",
        lineNo: 2,
      },
    ]);
    expect(corrected).toEqual({ appliedDate: "2026-11-02", appliedDateApprox: false });

    const retracted = resolveAppliedDate("2026-11-01", [
      {
        num: 1,
        date: "2026-11-03",
        fromState: null,
        fromId: null,
        toState: "Applied",
        toId: "applied",
        source: "set-status",
        note: "",
        lineNo: 1,
      },
      {
        num: 1,
        date: "2026-11-04",
        fromState: "Applied",
        fromId: "applied",
        toState: "-",
        toId: null,
        source: "set-status",
        note: "undo",
        lineNo: 2,
      },
    ]);
    expect(retracted).toEqual({ appliedDate: "2026-11-01", appliedDateApprox: true });
  });

  it("falls back to approximate tracker date or null when invalid", () => {
    expect(resolveAppliedDate("2026-11-10", [])).toEqual({
      appliedDate: "2026-11-10",
      appliedDateApprox: true,
    });
    expect(resolveAppliedDate("not-a-date", [])).toEqual({
      appliedDate: null,
      appliedDateApprox: true,
    });
  });
});

describe("syncApplications", () => {
  it("indexes demo applications, status events, and FTS documents, then skips unchanged files", () => {
    const dir = tempWorkspaceFromDemo();
    const db = openMigratedMemory();

    const first = syncApplications(db, {
      dataRoot: dir,
      engineDir,
      env: {},
      now: () => new Date("2026-12-17T12:00:00.000Z"),
    });
    expect(first).toEqual({
      synced: true,
      skipped: false,
      rowCount: 5,
      eventCount: 4,
      issueCount: 0,
      syncedAt: "2026-12-17T12:00:00.000Z",
    });

    // FTS finds company, notes, and report body.
    expect(search(db, { text: "Northwind", docType: APPLICATION_DOC_TYPE })).toHaveLength(1);
    expect(search(db, { text: "scheduling", docType: APPLICATION_DOC_TYPE })).toHaveLength(1);
    expect(search(db, { text: "evaluation", docType: APPLICATION_DOC_TYPE })).toHaveLength(1);

    // Second sync with unchanged files skips writes and preserves syncedAt.
    const second = syncApplications(db, {
      dataRoot: dir,
      engineDir,
      env: {},
      now: () => new Date("2026-12-17T13:00:00.000Z"),
    });
    expect(second.synced).toBe(false);
    expect(second.skipped).toBe(true);
    expect(second.syncedAt).toBe("2026-12-17T12:00:00.000Z");
  });

  it("removes stale FTS documents when rows are deleted and updates FTS when reports change", () => {
    const dir = tempWorkspaceFromDemo();
    const db = openMigratedMemory();

    syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    expect(search(db, { text: "Harborlight", docType: APPLICATION_DOC_TYPE })).toHaveLength(1);

    // Edit report to include a new unique token and drop row 5 (Harborlight).
    writeFileSync(
      join(dir, "reports", "001-northwind-labs-2026-11-03.md"),
      "# Report\n\nUniqueReportKeyword99\n",
    );
    writeFileSync(
      join(dir, "data", "applications.md"),
      "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |\n" +
        "|---|---|---|---|---|---|---|---|---|---|\n" +
        "| 1 | 2026-11-03 | Northwind Labs | Direct | Platform Engineer | 4.4/5 | Applied | no | [1](../reports/001-northwind-labs-2026-11-03.md) | Updated note |\n",
    );

    const res = syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    expect(res.synced).toBe(true);
    expect(res.rowCount).toBe(1);
    expect(search(db, { text: "Harborlight", docType: APPLICATION_DOC_TYPE })).toHaveLength(0);
    expect(
      search(db, { text: "UniqueReportKeyword99", docType: APPLICATION_DOC_TYPE }),
    ).toHaveLength(1);
  });

  it("preserves the last good index if reading the tracker fails", () => {
    const dir = tempWorkspaceFromDemo();
    const db = openMigratedMemory();

    syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    // Replace applications.md with a folder, which the reader refuses because it is not a regular file.
    rmSync(join(dir, "data", "applications.md"));
    mkdirSync(join(dir, "data", "applications.md"));

    const failed = syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    expect(failed.synced).toBe(false);
    expect(failed.skipped).toBe(false);
    expect(failed.error).toBe("read_failed");
    expect(failed.rowCount).toBe(5);
    expect(search(db, { text: "Northwind", docType: APPLICATION_DOC_TYPE })).toHaveLength(1);
  });
});

describe("ledger source isolation", () => {
  it("does not reuse another tracker's cached events when the new ledger is unreadable", () => {
    const root = mkdtempSync(join(tmpdir(), "arsenal-ledger-source-"));
    created.push(root);
    const header = "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |";
    const sep = "|---|---|---|---|---|---|---|---|---|";
    mkdirSync(join(root, "data"), { recursive: true });
    mkdirSync(join(root, "other"), { recursive: true });
    writeFileSync(
      join(root, "data", "applications.md"),
      [
        header,
        sep,
        "| 1 | 2026-11-01 | First Co | Engineer | 4/5 | Applied | no | - | One |",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "data", "status-log.tsv"),
      "1\t2026-11-02\tApplied\tInterview\tweb\t\n",
    );
    writeFileSync(
      join(root, "other", "applications.md"),
      [
        header,
        sep,
        "| 1 | 2026-11-05 | Second Co | Designer | 3/5 | Applied | no | - | Two |",
        "",
      ].join("\n"),
    );
    // A directory at the new ledger makes it unreadable.
    mkdirSync(join(root, "other", "status-log.tsv"));
    const db = openMigratedMemory();
    const count = (): number =>
      (db.prepare("SELECT COUNT(*) AS c FROM main.status_events").get() as { c: number }).c;
    syncApplications(db, { dataRoot: root, engineDir, env: {} });
    expect(count()).toBe(1);
    syncApplications(db, {
      dataRoot: root,
      engineDir,
      env: { CAREER_OPS_TRACKER: join(root, "other", "applications.md") },
    });
    expect(count()).toBe(0);
  });
});
