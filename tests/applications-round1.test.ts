import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  queryApplicationDetail,
  queryApplicationsList,
} from "../arsenal/src/applications/query.ts";
import {
  decodeCapped,
  readApplicationsWorkspace,
  type ParsedStatusEvent,
} from "../arsenal/src/applications/readers.ts";
import { resolveAppliedDate, syncApplications } from "../arsenal/src/applications/sync.ts";
import { closeDatabase, MEMORY, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { rawRequest } from "./http-client.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const demoDir = resolve(repoRoot, "demo");
const staticDir = resolve(repoRoot, "arsenal", "public");

const created: string[] = [];
const opened: Database[] = [];
const servers: RunningServer[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-r1-"));
  created.push(dir);
  return dir;
}

function demoCopy(): string {
  const dir = tempDir();
  cpSync(demoDir, dir, { recursive: true });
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

function row(num: string, company: string, status = "Applied"): string {
  return (
    "| " +
    num +
    " | 2026-11-03 | " +
    company +
    " | Direct | Engineer | 4.0/5 | " +
    status +
    " | no | - | note |\n"
  );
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
      chmodSync(join(dir, "data"), 0o755);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("stable application ids", () => {
  it("keeps ids pointing at the same application after insert, delete and reorder", () => {
    const dir = demoCopy();
    const db = memoryDb();
    syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    const list = () =>
      queryApplicationsList(db, { engineDir, rawQuery: {}, now: () => new Date() });
    const before = list();
    const northwind = before.items.find((i) => i.company === "Northwind Labs")!;
    const harbor = before.items.find((i) => i.company === "Harborlight Mutual")!;
    expect(northwind.id).toBe("1");
    expect(harbor.id).toBe("5");

    writeFileSync(
      join(dir, "data", "applications.md"),
      HEADER +
        row("9", "Inserted First") +
        row("5", "Harborlight Mutual") +
        row("4", "Kindling Robotics") +
        row("3", "Blue Heron Analytics") +
        row("1", "Northwind Labs"),
    );
    syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    const detail = (id: string) =>
      queryApplicationDetail(db, { dataRoot: dir, engineDir, rawQuery: { id } });
    expect(detail(northwind.id)?.item.company).toBe("Northwind Labs");
    expect(detail(harbor.id)?.item.company).toBe("Harborlight Mutual");
    expect(detail("9")?.item.company).toBe("Inserted First");
    expect(detail("2")).toBeNull();
  });

  it("gives duplicate tracker numbers distinct stable ids and marks history ambiguous", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "data"));
    writeFileSync(
      join(dir, "data", "applications.md"),
      HEADER + row("3", "First Dup") + row("3", "Second Dup") + row("4", "Unique"),
    );
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(snap.rows.map((r) => r.key)).toEqual([
      expect.stringMatching(/^3~[0-9a-f]{12}$/),
      expect.stringMatching(/^3~[0-9a-f]{12}$/),
      "4",
    ]);
    expect(snap.rows.map((r) => r.duplicateNum)).toEqual([true, true, false]);
    const db = memoryDb();
    syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    const d = queryApplicationDetail(db, {
      dataRoot: dir,
      engineDir,
      rawQuery: { id: snap.rows[1]!.key },
    });
    expect(d?.item.company).toBe("Second Dup");
    expect(d?.item.historyAmbiguous).toBe(true);
    expect(d?.item.history).toEqual([]);
    expect(d?.item.appliedDateApprox).toBe(true);
  });
});

describe("row parsing edge cases", () => {
  it("reads rows when the # column is not first", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "data"));
    writeFileSync(
      join(dir, "data", "applications.md"),
      "| Company | # | Date | Role | Score | Status | PDF | Report | Notes |\n" +
        "|---|---|---|---|---|---|---|---|---|\n" +
        "| Moved Co | 7 | 2026-11-03 | Engineer | 4.0/5 | Applied | no | - | note |\n",
    );
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(snap.rows).toHaveLength(1);
    expect(snap.rows[0]?.num).toBe(7);
    expect(snap.rows[0]?.company).toBe("Moved Co");
  });

  it("skips #0 and oversized numbers as issues instead of indexing them", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "data"));
    writeFileSync(
      join(dir, "data", "applications.md"),
      HEADER + row("0", "Zero Co") + row("99999999999999999999", "Huge Co") + row("2", "Fine Co"),
    );
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(snap.rows.map((r) => r.company)).toEqual(["Fine Co"]);
    expect(snap.issueCount).toBe(2);
    const db = memoryDb();
    syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    const res = queryApplicationsList(db, { engineDir, rawQuery: {} });
    expect(res.total).toBe(1);
  });
});

describe("read errors keep the last good index", () => {
  it("does not fall back or wipe the index when data/ cannot be traversed", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const dir = demoCopy();
    const db = memoryDb();
    syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    chmodSync(join(dir, "data"), 0o000);
    const result = syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    chmodSync(join(dir, "data"), 0o755);
    expect(result.error).toBe("read_failed");
    expect(result.errorCode).toBe("EACCES");
    expect(queryApplicationsList(db, { engineDir, rawQuery: {} }).total).toBe(5);
  });
});

describe("report confinement", () => {
  it("refuses reports when the reports folder itself links outside the data root", () => {
    const dir = demoCopy();
    const outside = tempDir();
    writeFileSync(join(outside, "001-northwind-labs-2026-11-03.md"), "outside secret text");
    rmSync(join(dir, "reports"), { recursive: true });
    if (
      !tryLink(outside, join(dir, "reports"), process.platform === "win32" ? "junction" : "dir")
    ) {
      return;
    }
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(snap.rows[0]?.reportFile).toBeNull();
    expect(snap.rows[0]?.reportText).toBeNull();
  });

  it("still reads the tracker when data/ is a link to another folder inside the data root", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "data-real"));
    writeFileSync(join(dir, "data-real", "applications.md"), HEADER + row("1", "Linked Data Co"));
    if (
      !tryLink(
        join(dir, "data-real"),
        join(dir, "data"),
        process.platform === "win32" ? "junction" : "dir",
      )
    ) {
      return;
    }
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(snap.rows.map((r) => r.company)).toEqual(["Linked Data Co"]);
  });

  it("decodes a capped report without leaving a broken character", () => {
    const full = Buffer.from("ab\u00e9", "utf8"); // e-acute is 2 bytes
    expect(decodeCapped(full.subarray(0, 3), true)).toBe("ab");
    expect(decodeCapped(full, false)).toBe("ab\u00e9");
  });
});

describe("applied date follows the engine date order", () => {
  const ev = (
    date: string,
    toState: string,
    toId: string | null,
    source = "set-status",
  ): ParsedStatusEvent => ({
    num: 1,
    date,
    fromState: null,
    fromId: null,
    toState,
    toId,
    source,
    note: "",
    lineNo: 1,
  });

  it("picks the latest Applied by event date, not by file order", () => {
    const res = resolveAppliedDate("2026-01-01", [
      ev("2026-06-10", "Applied", "applied"),
      ev("2026-06-01", "Applied", "applied"),
    ]);
    expect(res).toEqual({ appliedDate: "2026-06-10", appliedDateApprox: false });
  });
});

describe("query validation happens before any work and rejects reserved keys", () => {
  it("answers 400 for __proto__ and bad params, with no-store on errors", async () => {
    const dir = demoCopy();
    const ws = openWorkspaceDatabase({ dataRoot: dir, engineDir });
    syncApplications(ws.db, { dataRoot: dir, engineDir, env: {} });
    const server = await startServer({
      port: 0,
      staticDir,
      routes: appRoutes(repoRoot, { applications: { db: ws.db, dataRoot: dir, engineDir } }),
      onAfterClose: () => ws.close(),
    });
    servers.push(server);

    const proto = await rawRequest(server.port, { path: "/api/applications?__proto__=x" });
    expect(proto.status).toBe(400);

    const bad = await rawRequest(server.port, { path: "/api/applications?limit=abc" });
    expect(bad.status).toBe(400);
    expect(bad.headers["cache-control"]).toBe("no-store");

    const missing = await rawRequest(server.port, { path: "/api/applications/detail?id=999" });
    expect(missing.status).toBe(404);
    expect(missing.headers["cache-control"]).toBe("no-store");

    const oldNumeric = await rawRequest(server.port, { path: "/api/applications/detail?id=1" });
    expect(oldNumeric.status).toBe(200);
    const item = (JSON.parse(oldNumeric.body) as { item: { id: string; pdfReady: boolean } }).item;
    expect(item.id).toBe("1");
    expect(typeof item.pdfReady).toBe("boolean");

    const badId = await rawRequest(server.port, { path: "/api/applications/detail?id=1%2F..%2F2" });
    expect(badId.status).toBe(400);
  });

  it("does not re-read the workspace on GET", async () => {
    const dir = demoCopy();
    const ws = openWorkspaceDatabase({ dataRoot: dir, engineDir });
    syncApplications(ws.db, { dataRoot: dir, engineDir, env: {} });
    const server = await startServer({
      port: 0,
      staticDir,
      routes: appRoutes(repoRoot, { applications: { db: ws.db, dataRoot: dir, engineDir } }),
      onAfterClose: () => ws.close(),
    });
    servers.push(server);
    writeFileSync(join(dir, "data", "applications.md"), HEADER + row("1", "Changed On Disk"));
    const res = await rawRequest(server.port, { path: "/api/applications" });
    const body = JSON.parse(res.body) as { total: number };
    // The GET serves the index as last synced; only startup and watcher syncs read files.
    expect(body.total).toBe(5);
  });
});
