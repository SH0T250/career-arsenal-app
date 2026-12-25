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
        "  engineering:",
        "    label: Engineering",
        "    description: Primary technical search",
        "    title_keywords:",
        "      - Engineer",
        "      - Manager",
        "  operations:",
        "    label: Operations",
        "    description: Coordinator and operations roles",
        "    title_keywords:",
        "      - Coordinator",
      ].join("\n"),
      "utf8",
    );

    const db = openDatabase(":memory:");
    dbs.push(db);
    migrate(db);

    const now = new Date("2026-12-24T12:00:00.000Z");

    // Seed application in SQLite + FTS5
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
        notes: "Discuss scheduling and 100% accuracy",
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
        notes: "Decoy 1000 accuracy rollout team",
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

  it("GET /api/topbar returns real counts, latest scan, and configured profiles", async () => {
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
      profiles: { id: string; label: string; description: string }[];
    };
    expect(body.ok).toBe(true);
    expect(body.readyCount).toBe(1);
    expect(body.upcomingInterviewsCount).toBe(1);
    expect(body.nextInterview?.company).toBe("Cedar Ridge Builders");
    expect(body.lastScanAt).toBe("2026-12-24T15:30:00.000Z");
    const ids = body.profiles.map((p) => p.id);
    expect(ids).toEqual(["all", "engineering", "operations"]);

    const badTopbar = await fetch(`${server.url}/api/topbar?extra=1`);
    expect(badTopbar.status).toBe(400);
  });

  it("GET /api/search supports prefix FTS5, profile filtering, and literal LIKE escaping", async () => {
    const { server } = await setup();

    // Prefix FTS5 match ("North" -> "Northwind Labs")
    const appRes = await fetch(`${server.url}/api/search?q=North`);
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

    // Profile filtering changes results ("Operations" matches Manager under engineering, Coordinator under operations)
    const opsRes = await fetch(`${server.url}/api/search?q=Operations&profile=operations`);
    const opsBody = (await opsRes.json()) as {
      items: { kind: string; title: string }[];
    };
    expect(opsBody.items.some((i) => i.title === "Beacon Field Systems")).toBe(true);
    expect(opsBody.items.some((i) => i.title === "Northwind Labs")).toBe(false);

    const engRes = await fetch(`${server.url}/api/search?q=Operations&profile=engineering`);
    const engBody = (await engRes.json()) as {
      items: { kind: string; title: string }[];
    };
    expect(engBody.items.some((i) => i.title === "Northwind Labs")).toBe(true);
    expect(engBody.items.some((i) => i.title === "Beacon Field Systems")).toBe(false);

    // Literal LIKE escaping: "100%" matches Cedar Ridge ("100% accuracy") and NOT Beacon decoy ("1000 accuracy")
    const pctRes = await fetch(`${server.url}/api/search?q=${encodeURIComponent("100%")}`);
    const pctBody = (await pctRes.json()) as { items: { title: string }[] };
    expect(pctBody.items.map((i) => i.title)).toEqual(["Cedar Ridge Builders"]);

    // Special FTS5 metacharacters never throw 500
    const weirdRes = await fetch(
      `${server.url}/api/search?q=${encodeURIComponent('"foo" -bar * NEAR/2 %_\\')}`,
    );
    expect(weirdRes.status).toBe(200);
    const weirdBody = (await weirdRes.json()) as { ok: boolean; items: unknown[] };
    expect(weirdBody.ok).toBe(true);
    expect(weirdBody.items).toEqual([]);
  });

  it("GET /api/search rejects NUL bytes, unknown params, bad limits, and closed DB", async () => {
    const { server, db } = await setup();

    const nulRes = await fetch(`${server.url}/api/search?q=alpha%00beta`);
    expect(nulRes.status).toBe(400);

    const badParam = await fetch(`${server.url}/api/search?extra=1`);
    expect(badParam.status).toBe(400);

    // Balanced bucket merging: limit=3 returns applications, interviews, and leads fairly
    const balancedRes = await fetch(`${server.url}/api/search?q=o&limit=3`);
    expect(balancedRes.status).toBe(200);
    const balancedBody = (await balancedRes.json()) as {
      items: { kind: string }[];
    };
    expect(balancedBody.items.length).toBeLessThanOrEqual(3);
    expect(new Set(balancedBody.items.map((i) => i.kind)).size).toBe(3);

    const badLimit = await fetch(`${server.url}/api/search?q=test&limit=99`);
    expect(badLimit.status).toBe(400);

    db.close();
    const closedRes = await fetch(`${server.url}/api/search?q=Northwind`);
    expect(closedRes.status).toBe(503);
  });

  it("GET /api/search rejects an unknown profile instead of returning unfiltered results", async () => {
    const { server } = await setup();
    const unknown = await fetch(`${server.url}/api/search?q=Operations&profile=does-not-exist`);
    expect(unknown.status).toBe(400);
    const body = (await unknown.json()) as { ok?: boolean; error?: string };
    expect(body.ok).not.toBe(true);

    const known = await fetch(`${server.url}/api/search?q=Operations&profile=Operations`);
    expect(known.status).toBe(200);
    const all = await fetch(`${server.url}/api/search?q=Operations&profile=all`);
    expect(all.status).toBe(200);
  });

  it("GET /api/search keeps long profile ids apart when they share a 32 character prefix or end it with a space", async () => {
    const { server, dir } = await setup();
    const growth = "senior-product-manager-analytics-growth";
    const platform = "senior-product-manager-analytics-platform";
    const spaced = "operations-program-coordinator- team";
    expect(spaced.slice(0, 32).endsWith(" ")).toBe(true);
    writeFileSync(
      join(dir, "config", "search-profiles.yml"),
      [
        "profiles:",
        `  ${growth}:`,
        "    label: Growth",
        "    description: Growth roles",
        "    title_keywords:",
        "      - Engineer",
        `  ${platform}:`,
        "    label: Platform",
        "    description: Platform roles",
        "    title_keywords:",
        "      - Operations",
        `  "${spaced}":`,
        "    label: Spaced",
        "    description: Coordinator roles",
        "    title_keywords:",
        "      - Operations",
      ].join("\n"),
      "utf8",
    );

    const topbar = await fetch(`${server.url}/api/topbar`);
    expect(topbar.status).toBe(200);
    const summary = (await topbar.json()) as { profiles: { id: string; label: string }[] };
    const ids = summary.profiles.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id.length).toBeLessThanOrEqual(32);
      expect(id).toBe(id.trim());
    }
    const idFor = (label: string): string => {
      const found = summary.profiles.find((p) => p.label === label);
      if (!found) throw new Error(`missing profile ${label}`);
      return found.id;
    };

    const titlesFor = async (profile: string): Promise<string[]> => {
      const res = await fetch(
        `${server.url}/api/search?q=Northwind&profile=${encodeURIComponent(profile)}`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { items: { kind: string; subtitle: string }[] };
      return body.items.filter((i) => i.kind === "application").map((i) => i.subtitle);
    };

    // The seeded application is "Principal Operations Manager".
    expect(await titlesFor(idFor("Growth"))).toEqual([]);
    expect(await titlesFor(idFor("Platform"))).toEqual(["Principal Operations Manager"]);
    expect(idFor("Spaced")).toBe(spaced.slice(0, 32).trimEnd());
    expect(await titlesFor(idFor("Spaced"))).toEqual(["Principal Operations Manager"]);

    // The shared 32 character prefix is ambiguous, so it is no longer a profile id.
    const shared = await fetch(
      `${server.url}/api/search?q=Northwind&profile=${growth.slice(0, 32)}`,
    );
    expect(shared.status).toBe(400);
  });

  it("keeps an exact 32 character profile id when a longer id starts with it", async () => {
    const { server, dir } = await setup();
    const exact = "senior-product-manager-analytics";
    expect(exact.length).toBe(32);
    writeFileSync(
      join(dir, "config", "search-profiles.yml"),
      [
        "profiles:",
        `  ${exact}:`,
        "    label: Exact",
        "    description: Exact roles",
        "    title_keywords:",
        "      - Operations",
        `  ${exact}-growth:`,
        "    label: Longer",
        "    description: Longer roles",
        "    title_keywords:",
        "      - Engineer",
      ].join("\n"),
      "utf8",
    );
    const topbar = await fetch(`${server.url}/api/topbar`);
    const summary = (await topbar.json()) as { profiles: { id: string; label: string }[] };
    expect(summary.profiles.find((p) => p.label === "Exact")?.id).toBe(exact);
    const longer = summary.profiles.find((p) => p.label === "Longer")?.id ?? "";
    expect(longer).not.toBe(exact);
    expect(longer.length).toBeLessThanOrEqual(32);
    const res = await fetch(`${server.url}/api/search?q=Northwind&profile=${exact}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { kind: string; subtitle: string }[] };
    expect(body.items.filter((i) => i.kind === "application").map((i) => i.subtitle)).toEqual([
      "Principal Operations Manager",
    ]);
  });
});
