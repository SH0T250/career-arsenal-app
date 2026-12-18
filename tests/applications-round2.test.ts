import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  queryApplicationDetail,
  queryApplicationsStates,
} from "../arsenal/src/applications/query.ts";
import { readApplicationsWorkspace } from "../arsenal/src/applications/readers.ts";
import { APPLICATION_DOC_TYPE, syncApplications } from "../arsenal/src/applications/sync.ts";
import { closeDatabase, MEMORY, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { search } from "../arsenal/src/db/search.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { createWorkspaceWatcher } from "../arsenal/src/server/watcher.ts";
import { rawRequest } from "./http-client.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const demoDir = resolve(repoRoot, "demo");
const staticDir = resolve(repoRoot, "arsenal", "public");
const isRoot = process.getuid?.() === 0;

const created: string[] = [];
const opened: Database[] = [];
const servers: RunningServer[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-r2-"));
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

function row(num: string, company: string, report = "-"): string {
  return (
    "| " +
    num +
    " | 2026-11-03 | " +
    company +
    " | Direct | Engineer | 4.0/5 | Applied | no | " +
    report +
    " | note |\n"
  );
}

function tracker(dir: string, body: string): void {
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(join(dir, "data", "applications.md"), HEADER + body);
}

function sync(db: Database, dir: string) {
  return syncApplications(db, { dataRoot: dir, engineDir, env: {} });
}

function detail(db: Database, _dir: string, id: string) {
  return queryApplicationDetail(db, { rawQuery: { id } });
}

async function serve(_dir: string, db: Database): Promise<RunningServer> {
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, { applications: { db } }),
  });
  servers.push(server);
  return server;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
      chmodSync(dir, 0o755);
      chmodSync(join(dir, "reports"), 0o755);
      chmodSync(join(dir, "data"), 0o755);
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("missing report folders", () => {
  it("syncs a workspace that has no reports folder at all", () => {
    const dir = demoCopy();
    rmSync(join(dir, "reports"), { recursive: true });
    const db = memoryDb();
    const result = sync(db, dir);
    expect(result.error).toBeUndefined();
    expect(result.rowCount).toBe(5);
    const d = detail(db, dir, "1");
    expect(d?.item.report?.available).toBe(false);
  });

  it("syncs when a linked report subfolder is missing", () => {
    const dir = tempDir();
    tracker(dir, row("1", "Sub Co", "[1](../reports/2026/001.md)"));
    mkdirSync(join(dir, "reports"));
    const db = memoryDb();
    expect(sync(db, dir).error).toBeUndefined();
    expect(detail(db, dir, "1")?.item.company).toBe("Sub Co");
  });

  it("answers detail without 500 after the reports folder is deleted", async () => {
    const dir = demoCopy();
    const ws = openWorkspaceDatabase({ dataRoot: dir, engineDir });
    opened.push(ws.db);
    sync(ws.db, dir);
    const server = await serve(dir, ws.db);
    rmSync(join(dir, "reports"), { recursive: true });
    const res = await rawRequest(server.port, { path: "/api/applications/detail?id=1" });
    expect(res.status).toBe(200);
  });

  it("treats a dangling report link through .. as no report", () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    tracker(dir, row("1", "Dangle Co", "[1](../reports/bad.md)"));
    mkdirSync(join(dir, "reports"));
    if (!tryLink("../missing-target/x.md", join(dir, "reports", "bad.md"), "file")) return;
    const db = memoryDb();
    expect(sync(db, dir).error).toBeUndefined();
    expect(detail(db, dir, "1")?.item.report?.available ?? false).toBe(false);
  });
});

describe("tracker and ledger confinement", () => {
  it("refuses a tracker reached through a link that leaves the data root", () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    const outside = tempDir();
    mkdirSync(join(dir, "data"));
    writeFileSync(join(outside, "applications.md"), HEADER + row("1", "Outside Co"));
    if (!tryLink(outside, join(dir, "data", "link"), "dir")) return;
    const snap = readApplicationsWorkspace({
      dataRoot: dir,
      engineDir,
      env: {
        // Relative to the engine folder, so the written path lands inside the data root
        // and only the real-path check can refuse it.
        CAREER_OPS_TRACKER: relative(engineDir, join(dir, "data", "link", "applications.md")),
      } as NodeJS.ProcessEnv,
    });
    expect(snap.rows).toEqual([]);
  });

  it("refuses data/applications.md when data/ links outside the data root", () => {
    const dir = tempDir();
    const outside = tempDir();
    writeFileSync(join(outside, "applications.md"), HEADER + row("1", "Outside Data Co"));
    if (!tryLink(outside, join(dir, "data"), process.platform === "win32" ? "junction" : "dir")) {
      return;
    }
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(snap.rows).toEqual([]);
  });

  it("does not read a ledger that links outside the data root", () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    tracker(dir, row("1", "Ledger Co"));
    const outside = tempDir();
    writeFileSync(
      join(outside, "status-log.tsv"),
      "1\t2026-11-03\t-\tApplied\tset-status\toutside\n",
    );
    if (!tryLink(join(outside, "status-log.tsv"), join(dir, "data", "status-log.tsv"), "file")) {
      return;
    }
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(snap.events).toEqual([]);
    expect(snap.issueCount).toBeGreaterThan(0);
  });
});

describe("special files and caps", () => {
  it("does not hang when the tracker is a FIFO", () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    mkdirSync(join(dir, "data"));
    execFileSync("mkfifo", [join(dir, "data", "applications.md")]);
    const db = memoryDb();
    const result = sync(db, dir);
    expect(result.error).toBe("read_failed");
  });

  it("treats a FIFO report as no readable report without hanging", () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    tracker(dir, row("1", "Fifo Co", "[1](../reports/fifo.md)"));
    mkdirSync(join(dir, "reports"));
    execFileSync("mkfifo", [join(dir, "reports", "fifo.md")]);
    const db = memoryDb();
    expect(sync(db, dir).error).toBeUndefined();
  });
});

describe("snapshot reads", () => {
  it("serves detail report text from the synced snapshot, not live disk", () => {
    const dir = demoCopy();
    const db = memoryDb();
    sync(db, dir);
    const before = detail(db, dir, "1")?.item.report?.text;
    expect(before).toContain("Northwind Labs");
    writeFileSync(join(dir, "reports", "001-northwind-labs-2026-11-03.md"), "changed after sync");
    expect(detail(db, dir, "1")?.item.report?.text).toBe(before);
    sync(db, dir);
    expect(detail(db, dir, "1")?.item.report?.text).toContain("changed after sync");
  });

  it("serves states from the synced snapshot and 503 when the index is closed", async () => {
    const dir = demoCopy();
    const ws = openWorkspaceDatabase({ dataRoot: dir, engineDir });
    opened.push(ws.db);
    sync(ws.db, dir);
    expect(queryApplicationsStates(ws.db).states.length).toBeGreaterThanOrEqual(11);
    const server = await serve(dir, ws.db);
    expect((await rawRequest(server.port, { path: "/api/applications/states" })).status).toBe(200);
    ws.db.close();
    const closed = await rawRequest(server.port, { path: "/api/applications/states" });
    expect(closed.status).toBe(503);
  });

  it("returns 400 for an unknown status filter", async () => {
    const dir = demoCopy();
    const ws = openWorkspaceDatabase({ dataRoot: dir, engineDir });
    opened.push(ws.db);
    sync(ws.db, dir);
    const server = await serve(dir, ws.db);
    const res = await rawRequest(server.port, { path: "/api/applications?status=bogus" });
    expect(res.status).toBe(400);
  });
});

describe("unreadable report keeps its stored copy", () => {
  it("keeps the stored report text and search entry when a report cannot be read", () => {
    if (process.platform === "win32" || isRoot) return;
    const dir = demoCopy();
    const db = memoryDb();
    sync(db, dir);
    const report = join(dir, "reports", "001-northwind-labs-2026-11-03.md");
    chmodSync(report, 0o000);
    writeFileSync(
      join(dir, "data", "applications.md"),
      readFileSync(join(dir, "data", "applications.md"), "utf8") + "\n",
    );
    sync(db, dir);
    chmodSync(report, 0o644);
    expect(detail(db, dir, "1")?.item.report?.text).toContain("Northwind Labs");
    expect(search(db, { text: "Fictional", docType: APPLICATION_DOC_TYPE }).length).toBeGreaterThan(
      0,
    );
  });
});

describe("duplicate ids from content", () => {
  it("keeps duplicate ids when a duplicate row is deleted or reordered", () => {
    const dir = tempDir();
    tracker(dir, row("3", "First Dup") + row("3", "Second Dup") + row("4", "Unique"));
    const first = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    const idFirst = first.rows[0]!.key;
    const idSecond = first.rows[1]!.key;
    expect(idFirst).toMatch(/^3~[0-9a-f]{12}$/);
    expect(idSecond).toMatch(/^3~[0-9a-f]{12}$/);

    tracker(dir, row("3", "Second Dup") + row("3", "First Dup") + row("4", "Unique"));
    const reordered = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(reordered.rows.map((r) => r.key)).toEqual([idSecond, idFirst, "4"]);

    tracker(dir, row("3", "Second Dup") + row("4", "Unique"));
    const deleted = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    // Only one row numbered 3 remains, so it uses the plain number.
    expect(deleted.rows.map((r) => r.key)).toEqual(["3", "4"]);

    tracker(dir, row("3", "Second Dup") + row("3", "Third Dup") + row("4", "Unique"));
    const replaced = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(replaced.rows[0]!.key).toBe(idSecond);
  });

  it("accepts detail ids for tracker numbers with 10 or more digits", async () => {
    const dir = tempDir();
    tracker(dir, row("1000000000", "Big Num Co"));
    const ws = openWorkspaceDatabase({ dataRoot: dir, engineDir });
    opened.push(ws.db);
    sync(ws.db, dir);
    const server = await serve(dir, ws.db);
    const res = await rawRequest(server.port, { path: "/api/applications/detail?id=1000000000" });
    expect(res.status).toBe(200);
  });

  it("counts negative and malformed # cells as issues", () => {
    const dir = tempDir();
    tracker(dir, row("-1", "Neg Co") + row("1.5", "Frac Co") + row("2", "Fine Co"));
    const snap = readApplicationsWorkspace({ dataRoot: dir, engineDir, env: {} });
    expect(snap.rows.map((r) => r.company)).toEqual(["Fine Co"]);
    expect(snap.issueCount).toBe(2);
  });
});

describe("fingerprint follows report links per row", () => {
  it("re-indexes when only which row points to which report changes", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "reports"));
    writeFileSync(join(dir, "reports", "a.md"), "alpha report text");
    writeFileSync(join(dir, "reports", "b.md"), "bravo report text");
    const linkA = "[a](../reports/a.md)";
    const linkB = "[b](../reports/b.md)";
    tracker(dir, row("1", "One Co", linkA) + row("2", "Two Co", linkB));
    const db = memoryDb();
    sync(db, dir);
    tracker(dir, row("1", "One Co", linkB) + row("2", "Two Co", linkA));
    const result = sync(db, dir);
    expect(result.skipped).toBe(false);
    expect(detail(db, dir, "1")?.item.report?.text).toBe("bravo report text");
  });
});

describe("watcher covers linked and relocated trackers", () => {
  it("notices edits when data/ is a link to a folder inside the data root", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "real-data"));
    writeFileSync(join(dir, "real-data", "applications.md"), HEADER + row("1", "A"));
    if (
      !tryLink(
        join(dir, "real-data"),
        join(dir, "data"),
        process.platform === "win32" ? "junction" : "dir",
      )
    ) {
      return;
    }
    let changes = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: dir,
      debounceMs: 30,
      onChange: () => (changes += 1),
    });
    try {
      await sleep(300);
      writeFileSync(join(dir, "real-data", "applications.md"), HEADER + row("1", "B"));
      const deadline = Date.now() + 4000;
      while (changes === 0 && Date.now() < deadline) await sleep(50);
      expect(changes).toBeGreaterThan(0);
    } finally {
      watcher.close();
    }
  });

  it("starts the watcher before the initial sync in serve.ts", () => {
    const src = readFileSync(resolve(repoRoot, "arsenal", "scripts", "serve.ts"), "utf8");
    const watchAt = src.indexOf("createWorkspaceWatcher(");
    const syncAt = src.indexOf("// Initial index build");
    expect(watchAt).toBeGreaterThan(-1);
    expect(syncAt).toBeGreaterThan(watchAt);
  });
});
