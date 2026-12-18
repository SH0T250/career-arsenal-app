import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InvalidQueryError,
  queryApplicationDetail,
  queryApplicationsList,
  queryApplicationsStates,
  safeHttpUrl,
} from "../arsenal/src/applications/query.ts";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { closeDatabase, MEMORY, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const demoDir = resolve(repoRoot, "demo");

const created: string[] = [];
const opened: Database[] = [];

function setupFromDemo(): { dir: string; db: Database } {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-query-"));
  created.push(dir);
  cpSync(demoDir, dir, { recursive: true });
  const db = openDatabase(MEMORY);
  opened.push(db);
  migrate(db);
  syncApplications(db, { dataRoot: dir, engineDir, env: {} });
  return { dir, db };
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

describe("safeHttpUrl", () => {
  it("allows http and https and rejects javascript, file, data, and invalid URLs", () => {
    expect(safeHttpUrl("https://jobs.example.com/1")).toBe("https://jobs.example.com/1");
    expect(safeHttpUrl("http://jobs.example.com/1")).toBe("http://jobs.example.com/1");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("file:///etc/passwd")).toBeNull();
    expect(safeHttpUrl("data:text/html,hi")).toBeNull();
    expect(safeHttpUrl("not a url")).toBeNull();
    expect(safeHttpUrl("")).toBeNull();
  });
});

describe("applications query layer", () => {
  it("returns full summary, states, and sorted demo rows by default", () => {
    const { db } = setupFromDemo();
    const res = queryApplicationsList(db, { engineDir, rawQuery: {} });
    expect(res.ok).toBe(true);
    expect(res.trackerFound).toBe(true);
    expect(res.total).toBe(5);
    expect(res.matched).toBe(5);
    expect(res.summary).toEqual({
      total: 5,
      byStatus: { applied: 1, evaluated: 1, interview: 1, rejected: 1, skip: 1 },
      active: 3,
      interviewing: 1,
      offers: 0,
    });
    expect(res.states.length).toBeGreaterThanOrEqual(11);
    expect(res.items.map((i) => i.num)).toEqual([5, 4, 3, 2, 1]);
  });

  it("supports FTS search, treats FTS operators as plain text, and returns 0 for punctuation-only queries", () => {
    const { db } = setupFromDemo();
    const byCompany = queryApplicationsList(db, { engineDir, rawQuery: { q: "Northwind" } });
    expect(byCompany.matched).toBe(1);
    expect(byCompany.items[0]?.company).toBe("Northwind Labs");
    expect(byCompany.summary.total).toBe(5);

    const byReport = queryApplicationsList(db, {
      engineDir,
      rawQuery: { q: "fictional evaluation" },
    });
    expect(byReport.matched).toBe(1);
    expect(byReport.items[0]?.num).toBe(1);

    const injection = queryApplicationsList(db, {
      engineDir,
      rawQuery: { q: '"Northwind" OR 1=1 NOT rejected ***' },
    });
    expect(injection.matched).toBe(0);

    const punct = queryApplicationsList(db, { engineDir, rawQuery: { q: "!!! --- ???" } });
    expect(punct.matched).toBe(0);
    expect(punct.items).toEqual([]);
  });

  it("filters by single status, multiple statuses, other, and age windows", () => {
    const { dir, db } = setupFromDemo();
    const two = queryApplicationsList(db, {
      engineDir,
      rawQuery: { status: "applied,interview" },
    });
    expect(two.matched).toBe(2);
    expect(two.items.map((i) => i.statusId).sort()).toEqual(["applied", "interview"]);

    const last7 = queryApplicationsList(db, {
      engineDir,
      rawQuery: { age: "7d" },
      now: () => new Date("2026-12-03T12:00:00.000Z"),
    });
    expect(last7.matched).toBe(1);
    expect(last7.items[0]?.num).toBe(5);

    const last30 = queryApplicationsList(db, {
      engineDir,
      rawQuery: { age: "30d" },
      now: () => new Date("2026-12-03T12:00:00.000Z"),
    });
    expect(last30.matched).toBe(5);

    // Add a row with an unknown status and null score to test "other" and null sorting.
    writeFileSync(
      join(dir, "data", "applications.md"),
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes | URL |\n" +
        "|---|---|---|---|---|---|---|---|---|---|\n" +
        "| 1 | 2026-11-03 | Alpha | Dev | N/A | Mystery | no | - | Unknown status | javascript:alert(1) |\n" +
        "| 2 | 2026-11-05 | Beta | Eng | 4.8/5 | Applied | no | - | Good | https://jobs.example.com/2 |\n",
    );
    syncApplications(db, { dataRoot: dir, engineDir, env: {} });

    const other = queryApplicationsList(db, { engineDir, rawQuery: { status: "other" } });
    expect(other.matched).toBe(1);
    expect(other.items[0]?.statusId).toBeNull();
    expect(other.items[0]?.statusLabel).toBe("Mystery");

    const byScoreAsc = queryApplicationsList(db, {
      engineDir,
      rawQuery: { sort: "score", dir: "asc" },
    });
    expect(byScoreAsc.items.map((i) => i.company)).toEqual(["Beta", "Alpha"]);

    const detailBadUrl = queryApplicationDetail(db, {
      dataRoot: dir,
      engineDir,
      rawQuery: { id: "1" },
    });
    expect(detailBadUrl?.item.url).toBeNull();

    const detailGoodUrl = queryApplicationDetail(db, {
      dataRoot: dir,
      engineDir,
      rawQuery: { id: "2" },
    });
    expect(detailGoodUrl?.item.url).toBe("https://jobs.example.com/2");
  });

  it("supports all sort fields and pagination", () => {
    const { db } = setupFromDemo();
    const byCompany = queryApplicationsList(db, {
      engineDir,
      rawQuery: { sort: "company", dir: "asc", limit: "2", offset: "1" },
    });
    expect(byCompany.matched).toBe(5);
    expect(byCompany.items).toHaveLength(2);
    expect(byCompany.items.map((i) => i.company)).toEqual([
      "Harborlight Mutual",
      "Kindling Robotics",
    ]);

    const byStatus = queryApplicationsList(db, {
      engineDir,
      rawQuery: { sort: "status", dir: "asc" },
    });
    expect(byStatus.items.map((i) => i.statusId)).toEqual([
      "evaluated",
      "applied",
      "interview",
      "rejected",
      "skip",
    ]);

    const byNum = queryApplicationsList(db, {
      engineDir,
      rawQuery: { sort: "num", dir: "asc" },
    });
    expect(byNum.items.map((i) => i.num)).toEqual([1, 2, 3, 4, 5]);
  });

  it("rejects unknown params and unknown status values", () => {
    const { db } = setupFromDemo();
    expect(() => queryApplicationsList(db, { engineDir, rawQuery: { bogus: "1" } })).toThrow(
      InvalidQueryError,
    );
    expect(() =>
      queryApplicationsList(db, { engineDir, rawQuery: { status: "nonexistent" } }),
    ).toThrow(InvalidQueryError);
  });

  it("returns detail with report text and ledger history, or null for unknown id", () => {
    const { dir, db } = setupFromDemo();
    const detail1 = queryApplicationDetail(db, { dataRoot: dir, engineDir, rawQuery: { id: "1" } });
    expect(detail1).not.toBeNull();
    expect(detail1?.item.company).toBe("Northwind Labs");
    expect(detail1?.item.report?.available).toBe(true);
    expect(detail1?.item.report?.text).toContain("Northwind Labs");
    expect(detail1?.item.history).toHaveLength(1);

    const detail2 = queryApplicationDetail(db, { dataRoot: dir, engineDir, rawQuery: { id: "2" } });
    expect(detail2?.item.history).toHaveLength(2);
    expect(detail2?.item.history[1]?.to).toBe("Interview");

    expect(
      queryApplicationDetail(db, { dataRoot: dir, engineDir, rawQuery: { id: "999" } }),
    ).toBeNull();
    expect(queryApplicationsStates(engineDir).states.length).toBeGreaterThanOrEqual(11);
  });
});
