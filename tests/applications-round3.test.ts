import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  queryApplicationDetail,
  queryApplicationsList,
} from "../arsenal/src/applications/query.ts";
import { readApplicationsWorkspace } from "../arsenal/src/applications/readers.ts";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { closeDatabase, MEMORY, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { rawRequest } from "./http-client.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const staticDir = resolve(repoRoot, "arsenal", "public");
const isRoot = process.getuid?.() === 0;

const created: string[] = [];
const opened: Database[] = [];
const servers: RunningServer[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-r3-"));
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

function row(num: string, company: string, report = "-", notes = "note"): string {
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
  writeFileSync(join(dir, "data", "applications.md"), HEADER + body);
}

function sync(db: Database, dir: string, now?: () => Date) {
  return syncApplications(db, { dataRoot: dir, engineDir, env: {}, ...(now ? { now } : {}) });
}

function detail(db: Database, id: string) {
  return queryApplicationDetail(db, { rawQuery: { id } });
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.close();
  while (opened.length > 0) {
    const db = opened.pop();
    if (db) closeDatabase(db);
  }
  while (created.length > 0) {
    const dir = created.pop();
    if (!dir) continue;
    try {
      chmodSync(join(dir, "reports"), 0o755);
      chmodSync(join(dir, "reports", "sub"), 0o755);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("sort by status before the first sync", () => {
  it("answers sort=status on a fresh index", async () => {
    const dir = tempDir();
    const ws = openWorkspaceDatabase({ dataRoot: dir, engineDir });
    opened.push(ws.db);
    const server = await startServer({
      port: 0,
      staticDir,
      routes: appRoutes(repoRoot, { applications: { db: ws.db } }),
    });
    servers.push(server);
    const res = await rawRequest(server.port, { path: "/api/applications?sort=status" });
    expect(res.status).toBe(200);
    expect(queryApplicationsList(ws.db, { rawQuery: { sort: "status" } }).items).toEqual([]);
  });
});

describe("transaction rollback", () => {
  it("never leaves the write transaction open when the clock throws", () => {
    const dir = tempDir();
    tracker(dir, row("1", "Clock Co"));
    const db = memoryDb();
    expect(() =>
      sync(db, dir, () => {
        throw new Error("bad clock");
      }),
    ).toThrow("bad clock");
    expect(db.isTransaction).toBe(false);
    expect(sync(db, dir).synced).toBe(true);
  });
});

describe("report cap", () => {
  it("stores only the first 200 KB of a large report", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "reports"));
    writeFileSync(join(dir, "reports", "big.md"), "A".repeat(300 * 1024) + "TAILMARK");
    tracker(dir, row("1", "Big Co", "[1](../reports/big.md)"));
    const db = memoryDb();
    sync(db, dir);
    const text = detail(db, "1")?.item.report?.text ?? "";
    expect(text.length).toBe(200 * 1024);
    expect(text).not.toContain("TAILMARK");
  });
});

describe("duplicate ids and aliases", () => {
  it("keeps an old duplicate link working after the duplicate becomes unique", () => {
    const dir = tempDir();
    tracker(dir, row("3", "First Dup") + row("3", "Second Dup"));
    const db = memoryDb();
    sync(db, dir);
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    const secondId = snap.rows[1]!.key;
    expect(secondId).toMatch(/^3~[0-9a-f]{12}$/);

    tracker(dir, row("3", "Second Dup"));
    sync(db, dir);
    expect(detail(db, "3")?.item.company).toBe("Second Dup");
    expect(detail(db, secondId)?.item.company).toBe("Second Dup");
  });

  it("does not resolve a plain number that is now shared", () => {
    const dir = tempDir();
    tracker(dir, row("3", "Only One"));
    const db = memoryDb();
    sync(db, dir);
    expect(detail(db, "3")?.item.company).toBe("Only One");
    tracker(dir, row("3", "Only One") + row("3", "New Dup"));
    sync(db, dir);
    expect(detail(db, "3")).toBeNull();
  });

  it("keeps duplicate ids when only notes differ and rows are reordered (identical rows are interchangeable)", () => {
    const dir = tempDir();
    tracker(dir, row("3", "Same Co", "-", "alpha") + row("3", "Same Co", "-", "beta"));
    const a = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    tracker(dir, row("3", "Same Co", "-", "beta") + row("3", "Same Co", "-", "alpha"));
    const b = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(new Set(b.rows.map((r) => r.key))).toEqual(new Set(a.rows.map((r) => r.key)));
  });
});

describe("blank and letter # cells", () => {
  it("counts blank and letter # cells in data rows as issues", () => {
    const dir = tempDir();
    tracker(dir, row("", "Blank Co") + row("abc", "Letter Co") + row("2", "Fine Co"));
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(snap.rows.map((r) => r.company)).toEqual(["Fine Co"]);
    expect(snap.issueCount).toBe(2);
  });
});

describe("stored report kept on read errors", () => {
  it("keeps stored text when the link label changes and the report is unreadable", () => {
    if (process.platform === "win32" || isRoot) return;
    const dir = tempDir();
    mkdirSync(join(dir, "reports"));
    writeFileSync(join(dir, "reports", "a.md"), "stored report body");
    tracker(dir, row("1", "Keep Co", "[old label](../reports/a.md)"));
    const db = memoryDb();
    sync(db, dir);
    chmodSync(join(dir, "reports", "a.md"), 0o000);
    tracker(dir, row("1", "Keep Co", "[new label](../reports/a.md)"));
    sync(db, dir);
    chmodSync(join(dir, "reports", "a.md"), 0o644);
    expect(detail(db, "1")?.item.report?.text).toBe("stored report body");
  });

  it("keeps the index updating when a report subfolder cannot be read", () => {
    if (process.platform === "win32" || isRoot) return;
    const dir = tempDir();
    mkdirSync(join(dir, "reports", "sub"), { recursive: true });
    writeFileSync(join(dir, "reports", "sub", "a.md"), "sub report body");
    tracker(dir, row("1", "Before Co", "[1](../reports/sub/a.md)"));
    const db = memoryDb();
    sync(db, dir);
    chmodSync(join(dir, "reports", "sub"), 0o000);
    tracker(dir, row("1", "After Co", "[1](../reports/sub/a.md)"));
    const result = sync(db, dir);
    chmodSync(join(dir, "reports", "sub"), 0o755);
    expect(result.error).toBeUndefined();
    expect(detail(db, "1")?.item.company).toBe("After Co");
    expect(detail(db, "1")?.item.report?.text).toBe("sub report body");
  });
});
