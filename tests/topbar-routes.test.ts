import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { upsertDocument } from "../arsenal/src/db/search.ts";
import { APPLICATION_DOC_TYPE } from "../arsenal/src/applications/sync.ts";
import { createInterview } from "../arsenal/src/interviews/store.ts";
import { createLead } from "../arsenal/src/leads/store.ts";
import { createReadyPacket } from "../arsenal/src/ready/store.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { topbarRoutes } from "../arsenal/src/server/topbar-routes.ts";

describe("topbar API routes", () => {
  const dirs: string[] = [];
  const dbs: Database[] = [];
  const servers: RunningServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
    for (const db of dbs.splice(0)) {
      if (db.isOpen) db.close();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), "ca-topbar-test-"));
    dirs.push(dir);
    mkdirSync(join(dir, "data"), { recursive: true });
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(
      join(dir, "data", "scan-runs.tsv"),
      [
        "timestamp\tstatus\tcompanies\tboards\tfound\tdupes\tnew_added\terrors",
        "2026-12-01T10:00:00.000Z\tcompleted\t2\t1\t2\t0\t2\t0",
        "2026-12-24T15:30:00.000Z\tcompleted\t4\t2\t6\t1\t5\t0",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "config", "search-profiles.yml"),
      [
        "profiles:",
        "  career:",
        "    label: Career",
        "    description: Primary search",
        "  stack:",
        "    label: Stack",
        "    description: Excluded legacy profile",
        "  coord:",
        "    label: Coord + AI",
        "    description: Coordinator and AI roles",
      ].join("\n"),
      "utf8",
    );

    const db = openDatabase(":memory:");
    dbs.push(db);
    migrate(db);

    const now = new Date("2026-12-24T12:00:00.000Z");

    // Seed one application in SQLite + FTS5
    db.prepare(
      `INSERT INTO applications (
        id, alias, num, line_no, date, company, via, role, location, url,
        score_text, score, status_raw, status_id, pdf_ready, report_numbers,
        report_file, report_link, report_target, report_text, notes,
        applied_date, applied_date_approx, duplicate_num, search_doc_id
      ) VALUES (
        '1', '1~abc', 1, 10, '2026-12-20', 'Northwind Labs', 'Direct',
        'Principal Operations Manager', 'Remote', 'https://example.com/1',
        '4.6/5', 4.6, 'Applied', 'applied', 1, '[1]',
        NULL, NULL, NULL, NULL, 'Strong workflow automation fit',
        '2026-12-20', 0, 0, 'app:1'
      )`,
    ).run();
    upsertDocument(db, {
      docType: APPLICATION_DOC_TYPE,
      docId: "app:1",
      title: "Northwind Labs Principal Operations Manager",
      body: "Remote Direct Applied Strong workflow automation fit",
    });

    createReadyPacket(
      db,
      {
        company: "Northwind Labs",
        role: "Principal Operations Manager",
        location: "Remote",
        pay: "",
        fit: 4.6,
        reason: "",
        applyUrl: "https://example.com/apply",
        applyLabel: "Apply",
        resume: "",
        cover: "",
        noCoverNote: "",
        notes: [],
        defaultDecision: "",
      },
      { now: () => now },
    );

    createInterview(
      db,
      {
        applicationId: null,
        company: "Cedar Ridge Builders",
        role: "Project Coordinator",
        round: "Hiring Manager",
        interviewDate: "2026-12-26",
        interviewTime: "10:30",
        durationMinutes: 45,
        location: "Video",
        calendarUrl: null,
        meetingUrl: null,
        outcome: "scheduled",
        followUpDate: null,
        notes: "Discuss scheduling and change orders",
      },
      { now: () => now },
    );

    createLead(
      db,
      {
        kind: "posting",
        company: "Beacon Field Systems",
        role: "Operations Coordinator",
        location: "Dallas, TX",
        region: "DFW",
        source: "Direct",
        url: null,
        status: "new",
        lane: "career_track",
        remoteOk: false,
        unread: true,
        inmail: false,
        senderName: "",
        messagePreview: "",
        postedDate: "2026-12-22",
        notes: "Automation rollout team",
      },
      { now: () => now },
    );

    const server = await startServer({
      port: 0,
      staticDir: dir,
      routes: topbarRoutes({ db, dataRoot: dir, now: () => now }),
    });
    servers.push(server);
    return { server, db, dir };
  }

  it("GET /api/topbar returns real counts, latest scan, and Stack-free profiles", async () => {
    const { server } = await setup();
    const res = await fetch(`${server.url}/api/topbar`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as {
      ok: boolean;
      readyCount: number;
      upcomingInterviewsCount: number;
      nextInterview: { company: string; date: string } | null;
      lastScanAt: string | null;
      profiles: { id: string; label: string }[];
    };
    expect(body.ok).toBe(true);
    expect(body.readyCount).toBe(1);
    expect(body.upcomingInterviewsCount).toBe(1);
    expect(body.nextInterview?.company).toBe("Cedar Ridge Builders");
    expect(body.lastScanAt).toBe("2026-12-24T15:30:00.000Z");
    const ids = body.profiles.map((p) => p.id);
    expect(ids).toEqual(["all", "career", "gigs", "coord"]);
    expect(ids).not.toContain("stack");
  });

  it("GET /api/search queries FTS5 applications, interviews, and job leads safely", async () => {
    const { server } = await setup();

    const appRes = await fetch(`${server.url}/api/search?q=Northwind`);
    expect(appRes.status).toBe(200);
    const appBody = (await appRes.json()) as {
      ok: boolean;
      total: number;
      items: { kind: string; title: string; href: string }[];
    };
    expect(appBody.ok).toBe(true);
    expect(appBody.total).toBeGreaterThanOrEqual(1);
    expect(appBody.items[0]?.kind).toBe("application");
    expect(appBody.items[0]?.href).toBe("#applications/1");

    const ivRes = await fetch(`${server.url}/api/search?q=Cedar`);
    const ivBody = (await ivRes.json()) as { items: { kind: string; href: string }[] };
    expect(
      ivBody.items.some((item) => item.kind === "interview" && item.href === "#interviews"),
    ).toBe(true);

    const leadRes = await fetch(`${server.url}/api/search?q=Beacon`);
    const leadBody = (await leadRes.json()) as { items: { kind: string; href: string }[] };
    expect(leadBody.items.some((item) => item.kind === "lead" && item.href === "#leads")).toBe(
      true,
    );

    // Special FTS5 and LIKE metacharacters never throw 500
    const weirdRes = await fetch(
      `${server.url}/api/search?q=${encodeURIComponent('"foo" -bar * NEAR/2 %_\\')}`,
    );
    expect(weirdRes.status).toBe(200);
    const weirdBody = (await weirdRes.json()) as { ok: boolean; items: unknown[] };
    expect(weirdBody.ok).toBe(true);
    expect(weirdBody.items).toEqual([]);
  });

  it("GET /api/search rejects unknown params and closed DB cleanly", async () => {
    const { server, db } = await setup();

    const badParam = await fetch(`${server.url}/api/search?extra=1`);
    expect(badParam.status).toBe(400);

    const badLimit = await fetch(`${server.url}/api/search?q=test&limit=99`);
    expect(badLimit.status).toBe(400);

    db.close();
    const closedRes = await fetch(`${server.url}/api/search?q=Northwind`);
    expect(closedRes.status).toBe(503);
  });
});
