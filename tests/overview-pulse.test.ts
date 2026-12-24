import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { overviewResponseSchema, queryOverview } from "../arsenal/src/applications/overview.ts";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { MEMORY, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { openWorkspaceDatabase, type WorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { createInterview } from "../arsenal/src/interviews/store.ts";
import { buildOverviewPulse, overviewPulseSchema } from "../arsenal/src/overview/pulse.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { createReadyPacket } from "../arsenal/src/ready/store.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { createLiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { rawRequest } from "./http-client.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const demoDir = resolve(repoRoot, "demo");
const staticDir = resolve(repoRoot, "arsenal", "public");

// Local noon keeps calendar-day assertions stable in every host time zone.
const NOW = new Date(2026, 11, 24, 12, 0, 0);
const now = (): Date => NOW;
const HOUR_MS = 3_600_000;
function hoursFromNow(hours: number): string {
  return new Date(NOW.getTime() + hours * HOUR_MS).toISOString();
}

const created: string[] = [];
const opened: Database[] = [];
const servers: RunningServer[] = [];
const workspaces: WorkspaceDatabase[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const ws of workspaces.splice(0)) ws.close();
  for (const db of opened.splice(0)) db.close();
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

function memoryDb(): Database {
  const db = openDatabase(MEMORY);
  opened.push(db);
  migrate(db);
  return db;
}

function writeScanRuns(dir: string, rows: Array<[string, string]>): void {
  mkdirSync(join(dir, "data"), { recursive: true });
  const header =
    "timestamp\tstatus\tcompanies\tboards\tfound\tfiltered_title\tfiltered_tier\tfiltered_location\tfiltered_posting_age\tfiltered_salary\tfiltered_content\tfiltered_cooldown\tdupes\tnew_added\terrors\tfiltered_blacklist\tfiltered_visa\tfiltered_posted_date\tfiltered_country_eligibility";
  const lines = rows.map(([ts, status]) =>
    [ts, status, 2, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0].join("\t"),
  );
  writeFileSync(join(dir, "data", "scan-runs.tsv"), [header, ...lines].join("\n") + "\n");
}

function addInterview(
  db: Database,
  company: string,
  date: string,
  extra: { outcome?: string; followUpDate?: string | null; time?: string | null } = {},
): void {
  createInterview(
    db,
    {
      applicationId: null,
      company,
      role: "Demo Role",
      round: "Screen",
      interviewDate: date,
      interviewTime: extra.time ?? null,
      durationMinutes: 30,
      location: "Video",
      calendarUrl: null,
      meetingUrl: null,
      outcome: extra.outcome ?? "scheduled",
      followUpDate: extra.followUpDate ?? null,
      notes: "",
    } as Parameters<typeof createInterview>[1],
    { now },
  );
}

describe("overview pulse: system status lights", () => {
  it("reports idle lights on an empty database with no workspace files", () => {
    const db = memoryDb();
    const pulse = buildOverviewPulse(db, [], { now });
    expect(overviewPulseSchema.parse(pulse)).toEqual(pulse);
    expect(pulse.scan.state).toBe("idle");
    expect(pulse.scan.at).toBeNull();
    expect(pulse.mail.state).toBe("idle");
    expect(pulse.ready.state).toBe("idle");
    expect(pulse.interviews.state).toBe("idle");
    expect(pulse.today).toBe("2026-12-24");
    for (const series of [
      pulse.sparks.active,
      pulse.sparks.interviews,
      pulse.sparks.recent,
      pulse.sparks.scored,
    ]) {
      expect(series).toHaveLength(14);
      expect(series.every((n) => n === 0)).toBe(true);
    }
    expect(pulse.sparks.days[0]).toBe("2026-12-11");
    expect(pulse.sparks.days[13]).toBe("2026-12-24");
  });

  it("marks a recent completed scan ok, an old scan stale, and a failed run warn", () => {
    const db = memoryDb();
    const dir = tempDir("arsenal-pulse-scan-");
    writeScanRuns(dir, [[hoursFromNow(-6), "completed"]]);
    let pulse = buildOverviewPulse(db, [], { now, dataRoot: dir });
    expect(pulse.scan.state).toBe("ok");
    expect(pulse.scan.ageHours).toBeCloseTo(6, 1);

    writeScanRuns(dir, [["2026-12-20T06:00:00-06:00", "completed"]]);
    pulse = buildOverviewPulse(db, [], { now, dataRoot: dir });
    expect(pulse.scan.state).toBe("stale");

    writeScanRuns(dir, [[hoursFromNow(-6), "failed"]]);
    pulse = buildOverviewPulse(db, [], { now, dataRoot: dir });
    expect(pulse.scan.state).toBe("warn");
    expect(pulse.scan.status).toBe("failed");
  });

  it("uses the newest run even when the log is out of order", () => {
    const db = memoryDb();
    const dir = tempDir("arsenal-pulse-order-");
    writeScanRuns(dir, [
      [hoursFromNow(-3), "completed"],
      ["2026-12-01T09:00:00-06:00", "completed"],
    ]);
    const pulse = buildOverviewPulse(db, [], { now, dataRoot: dir });
    expect(pulse.scan.state).toBe("ok");
  });

  it("treats a missing scan log, and a symlinked one, as idle", () => {
    const db = memoryDb();
    const dir = tempDir("arsenal-pulse-missing-");
    mkdirSync(join(dir, "data"), { recursive: true });
    expect(buildOverviewPulse(db, [], { now, dataRoot: dir }).scan.state).toBe("idle");

    const outside = tempDir("arsenal-pulse-outside-");
    writeScanRuns(outside, [[hoursFromNow(-6), "completed"]]);
    try {
      symlinkSync(join(outside, "data", "scan-runs.tsv"), join(dir, "data", "scan-runs.tsv"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") return;
      throw error;
    }
    expect(buildOverviewPulse(db, [], { now, dataRoot: dir }).scan.state).toBe("idle");
  });

  it("reads email sweep freshness from the sweep metadata", () => {
    const db = memoryDb();
    db.prepare(
      "INSERT INTO main.email_sweep_meta (id, version, scanned_at, labels_json, notes, updated_at) VALUES (1, 1, ?, '{}', '', ?)",
    ).run("2026-12-23", NOW.toISOString());
    let pulse = buildOverviewPulse(db, [], { now });
    expect(pulse.mail.state).toBe("ok");
    expect(pulse.mail.at).toBe("2026-12-23");

    db.prepare("UPDATE main.email_sweep_meta SET scanned_at = ? WHERE id = 1").run("2026-12-10");
    pulse = buildOverviewPulse(db, [], { now });
    expect(pulse.mail.state).toBe("stale");
  });

  it("counts pending Ready to Send packets and open email actions", () => {
    const db = memoryDb();
    createReadyPacket(
      db,
      {
        company: "Northwind Labs",
        role: "Platform Engineer",
        location: "Remote",
        pay: "",
        fit: 4.4,
        reason: "",
        applyUrl: "",
        applyLabel: "Apply",
        resume: "",
        cover: "",
        noCoverNote: "",
        notes: [],
        defaultDecision: "",
      } as Parameters<typeof createReadyPacket>[1],
      { now },
    );
    db.prepare(
      "INSERT INTO main.email_sweep_items (id, kind, who, title, done, created_at, updated_at) VALUES ('a1', 'action', 'Demo', 'Send dates', 0, ?, ?)",
    ).run(NOW.toISOString(), NOW.toISOString());
    const pulse = buildOverviewPulse(db, [], { now });
    expect(pulse.ready.pending).toBe(1);
    expect(pulse.ready.state).toBe("warn");
    expect(pulse.mail.openActions).toBe(1);
  });
});

it("treats future and impossible timestamps as warnings, not healthy", () => {
  const db = memoryDb();
  const dir = tempDir("arsenal-pulse-future-");
  writeScanRuns(dir, [[hoursFromNow(1 / 60), "completed"]]);
  let pulse = buildOverviewPulse(db, [], { now, dataRoot: dir });
  expect(pulse.scan.state).toBe("warn");
  expect(pulse.scan.ageHours).toBeNull();

  db.prepare(
    "INSERT INTO main.email_sweep_meta (id, version, scanned_at, labels_json, notes, updated_at) VALUES (1, 1, ?, '{}', '', ?)",
  ).run("2026-02-30", NOW.toISOString());
  pulse = buildOverviewPulse(db, [], { now });
  expect(pulse.mail.state).toBe("warn");
  expect(pulse.mail.ageHours).toBeNull();
});

describe("overview pulse: round 3 regressions", () => {
  it("warns when the newest scan log row has an impossible timestamp", () => {
    const db = memoryDb();
    const dir = tempDir("arsenal-pulse-badscan-");
    writeScanRuns(dir, [
      [hoursFromNow(-2), "completed"],
      ["2026-02-30T12:00:00.000Z", "completed"],
    ]);
    const pulse = buildOverviewPulse(db, [], { now, dataRoot: dir });
    expect(pulse.scan.state).toBe("warn");
    expect(pulse.scan.ageHours).toBeNull();
  });

  it("warns when the only scan log row has an impossible timestamp", () => {
    const db = memoryDb();
    const dir = tempDir("arsenal-pulse-onlybad-");
    writeScanRuns(dir, [["2026-02-30T12:00:00.000Z", "completed"]]);
    const pulse = buildOverviewPulse(db, [], { now, dataRoot: dir });
    expect(pulse.scan.state).toBe("warn");
    expect(pulse.scan.ageHours).toBeNull();
  });

  it("treats a loose impossible sweep date as a warning", () => {
    const db = memoryDb();
    db.prepare(
      "INSERT INTO main.email_sweep_meta (id, version, scanned_at, labels_json, notes, updated_at) VALUES (1, 1, ?, '{}', '', ?)",
    ).run("Feb 30, 2026", NOW.toISOString());
    const pulse = buildOverviewPulse(db, [], { now });
    expect(pulse.mail.state).toBe("warn");
    expect(pulse.mail.ageHours).toBeNull();
  });

  it("keeps pending Ready packets visible when career costs cannot be read", () => {
    const db = memoryDb();
    createReadyPacket(
      db,
      {
        company: "Northwind Labs",
        role: "Platform Engineer",
        location: "Remote",
        pay: "",
        fit: 4.4,
        reason: "",
        applyUrl: "",
        applyLabel: "Apply",
        resume: "",
        cover: "",
        noCoverNote: "",
        notes: [],
        defaultDecision: "",
      } as Parameters<typeof createReadyPacket>[1],
      { now },
    );
    db.exec("DROP TABLE main.ready_career_costs");
    const pulse = buildOverviewPulse(db, [], { now });
    expect(pulse.ready.pending).toBe(1);
    expect(pulse.ready.state).toBe("warn");
  });

  it("asks for a check instead of an all clear when Ready packets cannot be read", () => {
    const db = memoryDb();
    db.exec("DROP TABLE main.ready_packets");
    const pulse = buildOverviewPulse(db, [], { now });
    expect(pulse.ready.state).toBe("stale");
  });

  it("ignores interviews with impossible dates when counting and choosing the next one", () => {
    const db = memoryDb();
    addInterview(db, "Paper Lantern Studio", "2026-12-26");
    addInterview(db, "Northwind Labs", "2026-12-20", { outcome: "passed" });
    db.prepare(
      "INSERT INTO main.interviews (id, version, application_id, company, role, round, interview_date, interview_time, duration_minutes, location, calendar_url, meeting_url, outcome, follow_up_date, notes, created_at, updated_at) VALUES ('bad-date', 1, NULL, 'Bad Date Co', 'Demo Role', 'Screen', '2027-02-30', NULL, 30, 'Video', NULL, NULL, 'scheduled', '2026-12-20', '', ?, ?)",
    ).run(NOW.toISOString(), NOW.toISOString());
    db.prepare(
      "INSERT INTO main.interviews (id, version, application_id, company, role, round, interview_date, interview_time, duration_minutes, location, calendar_url, meeting_url, outcome, follow_up_date, notes, created_at, updated_at) VALUES ('bad-time', 1, NULL, 'Bad Time Co', 'Demo Role', 'Screen', '2026-12-24T24:00:00Z', NULL, 30, 'Video', NULL, NULL, 'passed', NULL, '', ?, ?)",
    ).run(NOW.toISOString(), NOW.toISOString());
    const pulse = buildOverviewPulse(db, [], { now });
    expect(overviewPulseSchema.parse(pulse)).toEqual(pulse);
    expect(pulse.interviews.upcoming).toBe(1);
    expect(pulse.interviews.next?.company).toBe("Paper Lantern Studio");
    expect(pulse.interviews.next?.date).toBe("2026-12-26");
    expect(pulse.interviews.followUpsOverdue).toBe(0);
    expect(pulse.sparks.interviews.reduce((sum, n) => sum + n, 0)).toBe(1);
  });

  it("asks for a check when the Ready queue packets field is not a list", () => {
    const db = memoryDb();
    const dir = tempDir("arsenal-pulse-badpackets-");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data", "ready-queue.json"), JSON.stringify({ packets: {} }));
    const pulse = buildOverviewPulse(db, [], { now, dataRoot: dir });
    expect(pulse.ready.state).toBe("stale");
  });

  it("warns when the newest scan log row has a blank status", () => {
    const db = memoryDb();
    const dir = tempDir("arsenal-pulse-blankstatus-");
    writeScanRuns(dir, [
      [hoursFromNow(-2), "completed"],
      [hoursFromNow(-1), ""],
    ]);
    const pulse = buildOverviewPulse(db, [], { now, dataRoot: dir });
    expect(pulse.scan.state).toBe("warn");
    expect(pulse.scan.ageHours).toBeNull();
  });

  it("asks for a check when the Ready queue file exists but cannot be read", () => {
    const db = memoryDb();
    const dir = tempDir("arsenal-pulse-badqueue-");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data", "ready-queue.json"), "{ not json");
    const pulse = buildOverviewPulse(db, [], { now, dataRoot: dir });
    expect(pulse.ready.state).toBe("stale");
  });
});

describe("overview pulse: interviews and needs-you signals", () => {
  it("counts interviews today and tomorrow as soon, and later ones as upcoming", () => {
    const db = memoryDb();
    addInterview(db, "Northwind Labs", "2026-12-24", { time: "14:00" });
    addInterview(db, "Paper Lantern Studio", "2026-12-25");
    addInterview(db, "Blue Heron Analytics", "2026-12-30");
    const pulse = buildOverviewPulse(db, [], { now });
    expect(pulse.interviews.soon).toBe(2);
    expect(pulse.interviews.soonToday).toBe(1);
    expect(pulse.interviews.soonTomorrow).toBe(1);
    expect(pulse.interviews.upcoming).toBe(3);
    expect(pulse.interviews.next?.company).toBe("Northwind Labs");
    expect(pulse.interviews.state).toBe("warn");
  });

  it("flags overdue interview follow-ups", () => {
    const db = memoryDb();
    addInterview(db, "Kindling Robotics", "2026-12-15", {
      outcome: "awaiting_outcome",
      followUpDate: "2026-12-18",
    });
    const pulse = buildOverviewPulse(db, [], { now });
    expect(pulse.interviews.followUpsOverdue).toBe(1);
    expect(pulse.interviews.state).toBe("warn");
  });

  it("ignores cancelled interviews in the sparkline series", () => {
    const db = memoryDb();
    addInterview(db, "Northwind Labs", "2026-12-20");
    addInterview(db, "Paper Lantern Studio", "2026-12-20", { outcome: "cancelled" });
    const pulse = buildOverviewPulse(db, [], { now });
    const i = pulse.sparks.days.indexOf("2026-12-20");
    expect(pulse.sparks.interviews[i]).toBe(1);
  });
});

describe("overview pulse: KPI sparklines", () => {
  it("buckets applications by effective date into the last 14 days", () => {
    const db = memoryDb();
    const pulse = buildOverviewPulse(
      db,
      [
        { id: "1", num: 1, effectiveDate: "2026-12-24", active: true, scored: true },
        { id: "2", num: 2, effectiveDate: "2026-12-24", active: false, scored: true },
        { id: "3", num: 3, effectiveDate: "2026-12-11", active: true, scored: false },
        { id: "4", num: 4, effectiveDate: "2026-12-10", active: true, scored: true },
        { id: "5", num: 5, effectiveDate: null, active: true, scored: true },
        { id: "6", num: 6, effectiveDate: "2027-01-02", active: true, scored: true },
      ],
      { now },
    );
    expect(pulse.sparks.recent[13]).toBe(2);
    expect(pulse.sparks.active[13]).toBe(1);
    expect(pulse.sparks.scored[13]).toBe(2);
    expect(pulse.sparks.recent[0]).toBe(1);
    expect(pulse.sparks.scored[0]).toBe(0);
    expect(pulse.sparks.recent.reduce((a, b) => a + b, 0)).toBe(3);
  });
});

describe("GET /api/overview pulse payload", () => {
  async function start(
    seedDemo: boolean,
  ): Promise<{ server: RunningServer; wsDb: WorkspaceDatabase }> {
    const base = tempDir("arsenal-pulse-srv-");
    const dataRoot = join(base, "workspace");
    mkdirSync(dataRoot, { recursive: true });
    if (seedDemo) cpSync(demoDir, dataRoot, { recursive: true });
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    workspaces.push(wsDb);
    syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
    const liveHub = createLiveHub();
    const server = await startServer({
      port: 0,
      staticDir,
      routes: appRoutes(repoRoot, {
        liveHub,
        applications: { db: wsDb.db, dataRoot, now },
      }),
    });
    servers.push(server);
    return { server, wsDb };
  }

  it("includes a strict, Zod-valid pulse and reads the demo scan log", async () => {
    const { server } = await start(true);
    const res = await rawRequest(server.port, { path: "/api/overview" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = overviewResponseSchema.strict().parse(JSON.parse(res.body));
    expect(body.pulse.scan.at).not.toBeNull();
    expect(overviewResponseSchema.safeParse({ ...body, extra: 1 }).success).toBe(false);
    expect(
      overviewResponseSchema.safeParse({ ...body, pulse: { ...body.pulse, extra: 1 } }).success,
    ).toBe(false);
  });

  it("returns idle lights and flat series for an empty workspace", async () => {
    const { server } = await start(false);
    const res = await rawRequest(server.port, { path: "/api/overview" });
    expect(res.status).toBe(200);
    const body = overviewResponseSchema.parse(JSON.parse(res.body));
    expect(body.pulse.scan.state).toBe("idle");
    expect(body.pulse.sparks.recent.every((n) => n === 0)).toBe(true);
  });

  it("returns 503 when the index is closed", async () => {
    const { server, wsDb } = await start(true);
    wsDb.close();
    const res = await rawRequest(server.port, { path: "/api/overview" });
    expect(res.status).toBe(503);
  });

  it("rejects unknown query parameters", async () => {
    const { server } = await start(true);
    const res = await rawRequest(server.port, { path: "/api/overview?pulse=1" });
    expect(res.status).toBe(400);
  });

  it("queryOverview accepts an explicit data root", () => {
    const dir = tempDir("arsenal-pulse-q-");
    cpSync(demoDir, dir, { recursive: true });
    const db = memoryDb();
    syncApplications(db, { dataRoot: dir, engineDir, env: {} });
    const payload = queryOverview(db, { now, dataRoot: dir });
    expect(payload.pulse.scan.at).not.toBeNull();
  });
});
