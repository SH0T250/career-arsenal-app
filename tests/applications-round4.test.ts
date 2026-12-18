import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { queryApplicationDetail } from "../arsenal/src/applications/query.ts";
import { readApplicationsWorkspace } from "../arsenal/src/applications/readers.ts";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { closeDatabase, MEMORY, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { createWorkspaceWatcher } from "../arsenal/src/server/watcher.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");

const created: string[] = [];
const opened: Database[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-r4-"));
  created.push(dir);
  return dir;
}

function memoryDb(): Database {
  const db = openDatabase(MEMORY);
  opened.push(db);
  migrate(db);
  return db;
}

function tryLink(target: string, link: string, type: "dir" | "file" | "junction"): boolean {
  try {
    symlinkSync(target, link, type);
    return true;
  } catch {
    return false;
  }
}

const HEADER =
  "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |\n" +
  "|---|---|---|---|---|---|---|---|---|---|\n";

function row(
  num: string,
  company: string,
  status = "Applied",
  notes = "note",
  report = "-",
): string {
  return (
    "| " +
    num +
    " | 2026-11-03 | " +
    company +
    " | Direct | Engineer | 4.0/5 | " +
    status +
    " | no | " +
    report +
    " | " +
    notes +
    " |\n"
  );
}

function tracker(dir: string, body: string): void {
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(join(dir, "data", "applications.md"), HEADER + body);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

describe("custom root tracker is watched", () => {
  it("fires a refresh when a custom tracker in the data root changes", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "my-tracker.md"), HEADER + row("1", "A"));
    let changes = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: dir,
      debounceMs: 30,
      extraRootFiles: ["my-tracker.md"],
      onChange: () => (changes += 1),
    });
    try {
      await sleep(300);
      writeFileSync(join(dir, "my-tracker.md"), HEADER + row("1", "B"));
      const deadline = Date.now() + 4000;
      while (changes === 0 && Date.now() < deadline) await sleep(50);
      expect(changes).toBeGreaterThan(0);
    } finally {
      watcher.close();
    }
  });
});

describe("watcher confinement", () => {
  it("does not watch a normal folder whose parent links outside the data root", async () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    const outside = tempDir();
    mkdirSync(join(outside, "sub"));
    if (!tryLink(outside, join(dir, "linked"), "dir")) return;
    let changes = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: dir,
      debounceMs: 30,
      extraDirs: [join(dir, "linked", "sub")],
      onChange: () => (changes += 1),
    });
    try {
      await sleep(300);
      writeFileSync(join(outside, "sub", "applications.md"), "x");
      await sleep(800);
      expect(changes).toBe(0);
    } finally {
      watcher.close();
    }
  });
});

describe("duplicate ids ignore mutable fields", () => {
  it("keeps duplicate ids when status or notes change", () => {
    const dir = tempDir();
    tracker(dir, row("3", "First Dup") + row("3", "Second Dup"));
    const before = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    tracker(dir, row("3", "First Dup", "Interview", "changed notes") + row("3", "Second Dup"));
    const after = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(after.rows.map((r) => r.key)).toEqual(before.rows.map((r) => r.key));
  });

  it("keeps rows that differ only by inner spacing distinct across reorder", () => {
    const dir = tempDir();
    tracker(dir, row("3", "Same Co") + row("3", "Same  Co"));
    const a = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(a.rows[0]!.key).not.toBe(a.rows[1]!.key);
    tracker(dir, row("3", "Same  Co") + row("3", "Same Co"));
    const b = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(b.rows[0]!.key).toBe(a.rows[1]!.key);
    expect(b.rows[1]!.key).toBe(a.rows[0]!.key);
  });
});

describe("other markdown tables", () => {
  it("does not count rows of unrelated tables as issues", () => {
    const dir = tempDir();
    tracker(dir, row("1", "Fine Co") + "\n| Key | Value |\n|---|---|\n| a | b |\n| c | d |\n");
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(snap.rows.map((r) => r.company)).toEqual(["Fine Co"]);
    expect(snap.issueCount).toBe(0);
  });
});

describe("ledger folder follows the engine", () => {
  it("reads the ledger from the folder the tracker path names when the tracker is a link", () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    mkdirSync(join(dir, "data", "archive"), { recursive: true });
    writeFileSync(join(dir, "data", "archive", "2026.md"), HEADER + row("1", "Linked Tracker Co"));
    if (!tryLink(join("archive", "2026.md"), join(dir, "data", "applications.md"), "file")) return;
    writeFileSync(
      join(dir, "data", "status-log.tsv"),
      "1\t2026-10-01\t-\tApplied\tset-status\twritten folder\n",
    );
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(snap.rows.map((r) => r.company)).toEqual(["Linked Tracker Co"]);
    expect(snap.events).toHaveLength(1);
  });
});

describe("safe tracker open", () => {
  it("refuses a tracker that is a link to a file outside the data root", () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    const outside = tempDir();
    mkdirSync(join(dir, "data"));
    writeFileSync(join(outside, "applications.md"), HEADER + row("1", "Outside Co"));
    if (!tryLink(join(outside, "applications.md"), join(dir, "data", "applications.md"), "file")) {
      return;
    }
    let refused = false;
    let rows: unknown[] = [];
    try {
      rows = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} }).rows;
    } catch {
      refused = true;
    }
    expect(refused || rows.length === 0).toBe(true);
  });
});

describe("large cells", () => {
  it("syncs a tracker row with a huge notes cell", () => {
    const dir = tempDir();
    tracker(dir, row("1", "Huge Co", "Applied", "n".repeat(5_200_000)));
    const db = memoryDb();
    const result = syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    expect(result.error).toBeUndefined();
    expect(result.rowCount).toBe(1);
    expect(queryApplicationDetail(db, { rawQuery: { id: "1" } })?.item.company).toBe("Huge Co");
  });
});
