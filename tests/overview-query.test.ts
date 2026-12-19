import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { overviewResponseSchema, queryOverview } from "../arsenal/src/applications/overview.ts";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { closeDatabase, MEMORY, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { openWorkspaceDatabase, type WorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { createLiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { rawRequest, writeHeaders } from "./http-client.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const demoDir = resolve(repoRoot, "demo");
const staticDir = resolve(repoRoot, "arsenal", "public");

const created: string[] = [];
const opened: Database[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function setupWorkspace(options: { seedDemo?: boolean } = {}): { dir: string; db: Database } {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-overview-"));
  created.push(dir);
  if (options.seedDemo !== false) {
    cpSync(demoDir, dir, { recursive: true });
  }
  const db = openDatabase(MEMORY);
  opened.push(db);
  migrate(db);
  syncApplications(db, { dataRoot: dir, engineDir, env: {} });
  return { dir, db };
}

async function startOverviewServer(
  options: {
    seedDemo?: boolean;
    now?: () => Date;
  } = {},
): Promise<{
  server: RunningServer;
  dataRoot: string;
  wsDb: WorkspaceDatabase;
}> {
  const base = mkdtempSync(join(tmpdir(), "arsenal-srv-ov-"));
  created.push(base);
  const dataRoot = join(base, "workspace");
  mkdirSync(dataRoot, { recursive: true });
  if (options.seedDemo !== false) {
    cpSync(demoDir, dataRoot, { recursive: true });
  }
  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
  const liveHub = createLiveHub();
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      applications: { db: wsDb.db, ...(options.now ? { now: options.now } : {}) },
    }),
    onBeforeClose: () => liveHub.close(),
    onAfterClose: () => wsDb.close(),
  });
  cleanups.push(() => server.close());
  return { server, dataRoot, wsDb };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (opened.length > 0) {
    const db = opened.pop();
    if (db) closeDatabase(db);
  }
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("queryOverview", () => {
  it("computes KPIs, bounded 7-day activity, status breakdown, prioritized attention queue, and activity from demo workspace", () => {
    const { db } = setupWorkspace();
    const res = queryOverview(db, { now: () => new Date("2026-11-22T12:00:00Z") });

    expect(res.ok).toBe(true);
    expect(res.trackerFound).toBe(true);
    expect(res.total).toBe(5);
    expect(res.kpis).toEqual({
      total: 5,
      active: 3,
      interviewing: 1,
      offers: 0,
      // #2 (event 2026-11-20) and #4 (2026-11-18) are in [2026-11-15, 2026-11-22]; #5 (2026-12-01) is future and excluded.
      recent7d: 2,
      scoredCount: 5,
      averageScore: 3.58,
      topScore: 4.4,
    });

    // Breakdown includes only non-zero statuses in canonical order, each 20%.
    expect(res.breakdown.map((b) => [b.id, b.count, b.share])).toEqual([
      ["evaluated", 1, 20],
      ["applied", 1, 20],
      ["interview", 1, 20],
      ["rejected", 1, 20],
      ["skip", 1, 20],
    ]);

    // Attention queue: Interview (#2) -> Evaluated (#3) -> Applied 14+ days (#1 applied 2026-11-03 vs Nov 22).
    expect(res.attention.map((a) => [a.id, a.reasonCode])).toEqual([
      ["2", "interview"],
      ["3", "evaluated"],
      ["1", "applied_followup"],
    ]);

    // Activity feed comes from status-log.tsv sorted newest first with unique links and stable keys.
    expect(res.activity.length).toBe(4);
    expect(res.activity[0]).toMatchObject({
      kind: "status_event",
      applicationId: "2",
      num: 2,
      company: "Paper Lantern Studio",
      date: "2026-11-20",
      from: "Applied",
      to: "Interview",
      ambiguous: false,
    });
    expect(res.activity[0]?.key).toMatch(/^ev:2:2026-11-20:/);
  });

  it("handles missing tracker files cleanly", () => {
    const { db } = setupWorkspace({ seedDemo: false });
    const res = queryOverview(db, { now: () => new Date("2026-12-19T12:00:00Z") });
    expect(res.trackerFound).toBe(false);
    expect(res.total).toBe(0);
    expect(res.kpis).toEqual({
      total: 0,
      active: 0,
      interviewing: 0,
      offers: 0,
      recent7d: 0,
      scoredCount: 0,
      averageScore: null,
      topScore: null,
    });
    expect(res.breakdown).toEqual([]);
    expect(res.attention).toEqual([]);
    expect(res.activity).toEqual([]);
  });

  it("ranks attention stages accurately, handles exact 14-day cutoff, rejects impossible/future dates, caps at 8, and falls back to tracker activity", () => {
    const { dir, db } = setupWorkspace({ seedDemo: false });
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(
      join(dir, "data", "applications.md"),
      [
        "# Applications",
        "",
        "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
        "|---|------|---------|-----|------|-------|--------|-----|--------|-------|",
        "| 1 | 2026-12-01 | Alpha Co | Direct | Eng | 4.8/5 | Offer | no | - | Offer in hand |",
        "| 2 | 2026-12-06 | Beta Co | Direct | Eng | 4.2/5 | Applied | no | - | 13 days old |",
        "| 3 | 2026-12-05 | Gamma Co | Direct | Eng | 4.0/5 | Applied | no | - | Exactly 14 days old |",
        "| 4 | 2026-12-10 | Delta Co | Direct | Eng | 3.9/5 | Responded | no | - | Recruiter reply |",
        "| 5 | 2026-12-11 | Epsilon Co | Direct | Eng | 4.5/5 | Interview | no | - | Panel |",
        "| 6 | 2026-12-12 | Zeta Co | Direct | Eng | 4.1/5 | Evaluated | no | - | High score |",
        "| 7 | 2026-12-13 | Eta Co | Direct | Eng | 3.5/5 | Evaluated | no | - | Mid score |",
        "| 8 | 2026-12-14 | Theta Co | Direct | Eng | 3.2/5 | Applied | no | - | Recent |",
        "| 9 | 2026-12-16 | Iota Co | Direct | Eng | 3.0/5 | Applied | no | - | Ninth active |",
        "| 10 | 2026-02-30 | Kappa Co | Direct | Eng | - | Rejected | no | - | Impossible calendar date |",
        "| 11 | 2099-01-01 | Lambda Co | Direct | Eng | - | Rejected | no | - | Future typo date |",
      ].join("\n"),
      "utf8",
    );
    syncApplications(db, { dataRoot: dir, engineDir, env: {} });

    const res = queryOverview(db, { now: () => new Date("2026-12-19T12:00:00Z") });
    expect(res.total).toBe(11);
    // Offer is terminal in states.yml, so active counts the 8 non-terminal roles.
    expect(res.kpis.active).toBe(8);
    expect(res.kpis.offers).toBe(1);
    expect(res.kpis.interviewing).toBe(1);
    // Window is [2026-12-12, 2026-12-19]: #6, #7, #8, #9 = 4 roles. #10 (2026-02-30) and #11 (2099-01-01) excluded.
    expect(res.kpis.recent7d).toBe(4);
    expect(res.attention.length).toBe(8);
    expect(res.attention.map((a) => [a.num, a.reasonCode])).toEqual([
      [1, "offer"],
      [5, "interview"],
      [4, "responded"],
      [6, "evaluated"],
      [7, "evaluated"],
      [3, "applied_followup"],
      [2, "applied_recent"],
      [8, "applied_recent"],
    ]);

    // No status-log.tsv -> fallback activity from tracker applications, newest valid ISO date first.
    expect(res.activity.length).toBe(10);
    expect(res.activity[0]?.kind).toBe("application");
    expect(res.activity[0]?.key).toBe("app:11");
  });

  it("replays status-log retractions and handles tracker number 0 without crashing", () => {
    const { dir, db } = setupWorkspace({ seedDemo: false });
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(
      join(dir, "data", "applications.md"),
      [
        "# Applications",
        "",
        "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
        "|---|------|---------|-----|------|-------|--------|-----|--------|-------|",
        "| 1 | 2026-11-01 | Northwind Labs | Direct | Eng | 4.0/5 | Applied | no | - | Submitted |",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "data", "status-log.tsv"),
      [
        "0\t2026-12-10\t-\tApplied\tset-status\tZero tracker number entry",
        "1\t2026-11-01\t-\tApplied\tset-status\tSubmitted",
        "1\t2026-12-18\tApplied\tInterview\tweb\tAccidental transition",
        "1\t2026-12-18\tInterview\t-\tweb\tUndo accidental transition",
      ].join("\n") + "\n",
      "utf8",
    );
    syncApplications(db, { dataRoot: dir, engineDir, env: {} });

    const res = queryOverview(db, { now: () => new Date("2026-12-19T12:00:00Z") });
    expect(res.ok).toBe(true);
    // The undone Dec 18 transition on #1 must NOT appear in activity or recent7d.
    expect(res.kpis.recent7d).toBe(0);
    expect(res.activity.map((ev) => [ev.num, ev.to])).toEqual([
      [0, "Applied"],
      [1, "Applied"],
    ]);
    expect(res.activity[0]?.applicationId).toBeNull();
  });

  it("replays correction entries in place so subsequent retractions undo the right event", () => {
    const { dir, db } = setupWorkspace({ seedDemo: false });
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(
      join(dir, "data", "applications.md"),
      [
        "# Applications",
        "",
        "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
        "|---|------|---------|-----|------|-------|--------|-----|--------|-------|",
        "| 1 | 2026-12-01 | Northwind Labs | Direct | Eng | 4.0/5 | Applied | no | - | Submitted |",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "data", "status-log.tsv"),
      [
        "1\t2026-12-15\tEvaluated\tApplied\tset-status\tWrong initial date",
        "1\t2026-12-18\tApplied\tInterview\tweb\tAccidental interview",
        "1\t2026-12-01\t-\tApplied\tcorrection\tFix applied date to Dec 1",
        "1\t2026-12-18\tInterview\t-\tweb\tUndo accidental interview",
      ].join("\n") + "\n",
      "utf8",
    );
    syncApplications(db, { dataRoot: dir, engineDir, env: {} });

    // Local Dec 19 evening (8 p.m. local time): cutoff7d is Dec 12, today is Dec 19.
    const res = queryOverview(db, { now: () => new Date(2026, 11, 19, 20, 0, 0) });
    // Correction replaced Dec 15 Applied in place (preserving Evaluated -> Applied), and "-" popped Dec 18 Interview.
    expect(res.kpis.recent7d).toBe(0);
    expect(res.activity.map((ev) => [ev.date, ev.from, ev.to, ev.source])).toEqual([
      ["2026-12-01", "Evaluated", "Applied", "correction"],
    ]);
  });

  it("uses local calendar dates for 7-day and 14-day cutoffs during late evening hours", () => {
    const { dir, db } = setupWorkspace({ seedDemo: false });
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(
      join(dir, "data", "applications.md"),
      [
        "# Applications",
        "",
        "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
        "|---|------|---------|-----|------|-------|--------|-----|--------|-------|",
        "| 1 | 2026-12-12 | Edge Seven | Direct | Eng | 4.0/5 | Evaluated | no | - | Exactly 7 days ago |",
        "| 2 | 2026-12-06 | Edge Thirteen | Direct | Eng | 4.0/5 | Applied | no | - | 13 days ago |",
      ].join("\n"),
      "utf8",
    );
    syncApplications(db, { dataRoot: dir, engineDir, env: {} });

    // 20:00 local on Dec 19 (which would be Dec 20 in UTC for Americas timezones).
    const res = queryOverview(db, { now: () => new Date(2026, 11, 19, 20, 0, 0) });
    expect(res.kpis.recent7d).toBe(1);
    const app2 = res.attention.find((a) => a.num === 2);
    expect(app2?.reasonCode).toBe("applied_recent");
  });

  it("marks status events for duplicate tracker numbers as ambiguous with null applicationId", () => {
    const { dir, db } = setupWorkspace({ seedDemo: false });
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(
      join(dir, "data", "applications.md"),
      [
        "# Applications",
        "",
        "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
        "|---|------|---------|-----|------|-------|--------|-----|--------|-------|",
        "| 7 | 2026-12-01 | Dup One | Direct | Eng A | 4.0/5 | Applied | no | - | First |",
        "| 7 | 2026-12-02 | Dup Two | Direct | Eng B | 4.1/5 | Interview | no | - | Second |",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "data", "status-log.tsv"),
      "7\t2026-12-05\tApplied\tInterview\tweb\tShared number\n",
      "utf8",
    );
    syncApplications(db, { dataRoot: dir, engineDir, env: {} });

    const res = queryOverview(db, { now: () => new Date("2026-12-10T12:00:00Z") });
    expect(res.activity.length).toBe(1);
    expect(res.activity[0]).toMatchObject({
      kind: "status_event",
      applicationId: null,
      company: null,
      ambiguous: true,
      num: 7,
    });
  });
});

describe("GET /api/overview HTTP route", () => {
  it("returns 200 Zod-valid JSON with Cache-Control: no-store", async () => {
    const { server } = await startOverviewServer({
      now: () => new Date("2026-11-22T12:00:00Z"),
    });
    const res = await rawRequest(server.port, { path: "/api/overview" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const parsed = overviewResponseSchema.parse(JSON.parse(res.body));
    expect(parsed.total).toBe(5);
    expect(parsed.kpis.active).toBe(3);
  });

  it("rejects query parameters and write methods", async () => {
    const { server } = await startOverviewServer();
    const withQuery = await rawRequest(server.port, { path: "/api/overview?foo=bar" });
    expect(withQuery.status).toBe(400);

    const withProto = await rawRequest(server.port, { path: "/api/overview?__proto__=1" });
    expect(withProto.status).toBe(400);

    for (const method of ["POST", "PUT", "DELETE"]) {
      const bare = await rawRequest(server.port, { method, path: "/api/overview" });
      expect(bare.status).toBe(403);
      const sameOrigin = await rawRequest(server.port, {
        method,
        path: "/api/overview",
        headers: writeHeaders(server.port),
      });
      expect(sameOrigin.status).toBe(404);
    }
  });

  it("returns 503 when the local index database is closed", async () => {
    const { server, wsDb } = await startOverviewServer();
    wsDb.close();
    const res = await rawRequest(server.port, { path: "/api/overview" });
    expect(res.status).toBe(503);
  });
});
