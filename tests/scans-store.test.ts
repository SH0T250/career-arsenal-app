import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import {
  buildJobBoards,
  buildScansPayload,
  buildSourceHealth,
  cleanSourceHealthNotes,
  parsePortalHealthLedger,
  parsePortalsBoards,
  parseRunLog,
  parseScanRuns,
  safeHttpsUrl,
} from "../arsenal/src/scans/store.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "arsenal-scans-store-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("scans store pure parsers", () => {
  it("parses scan-runs.tsv rows and skips invalid lines", () => {
    const tsv = [
      "timestamp\tstatus\tcompanies\tboards\tfound\tfiltered_title\tfiltered_location\tdupes\tnew_added\terrors",
      "2026-12-22T06:00:00.000Z\tcompleted\t12\t4\t85\t30\t12\t25\t18\t1",
      "not-a-date\tcompleted\t1\t1\t1\t0\t0\t0\t0\t0",
      "2026-12-23T06:00:00.000Z\tfailed\t12\t4\t40\t10\t5\t15\t10\t3",
    ].join("\n");
    const runs = parseScanRuns(tsv);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toEqual({
      timestamp: "2026-12-22T06:00:00.000Z",
      status: "completed",
      companies: 12,
      boards: 4,
      found: 85,
      filteredTitle: 30,
      filteredLocation: 12,
      dupes: 25,
      newAdded: 18,
      errors: 1,
    });
    expect(runs[1]?.status).toBe("failed");
    expect(runs[1]?.errors).toBe(3);
  });

  it("parses portal-health.tsv with or without a header row", () => {
    const tsv = [
      "timestamp\tcompany\tstatus",
      "2026-12-22T06:00:00.000Z\tNorthwind Labs\treachable",
      "2026-12-23T06:00:00.000Z\tNorthwind Labs\tauth",
      "bad-line",
    ].join("\n");
    const rows = parsePortalHealthLedger(tsv);
    expect(rows).toEqual([
      { at: "2026-12-22T06:00:00.000Z", name: "Northwind Labs", status: "reachable" },
      { at: "2026-12-23T06:00:00.000Z", name: "Northwind Labs", status: "auth" },
    ]);
  });

  it("parses latest scheduled-scan.log section errors, partial lines, and tail", () => {
    const log = [
      "===== Mon 12/22/2026  6:00:01.00 =====",
      "  ✗ Old Board: HTTP 500",
      "===== Tue 12/23/2026  6:00:02.15 =====",
      "Scanning 14 boards...",
      "  ✗ Example Auth Board: HTTP 403 Forbidden",
      "  • Example Partial Board (stopped at page 3)",
      "Done.",
    ].join("\n");
    const parsed = parseRunLog(log);
    expect(parsed.date).toBe("2026-12-23");
    expect(parsed.errors).toEqual({ "Example Auth Board": "HTTP 403 Forbidden" });
    expect(parsed.partial).toEqual({ "Example Partial Board": "stopped at page 3" });
    expect(parsed.tailLines.at(-1)).toBe("Done.");
  });

  it("builds source health with streaks, 14-day retirement, and self-retiring note overrides", () => {
    const now = Date.parse("2026-12-23T12:00:00.000Z");
    const ledger = parsePortalHealthLedger(
      [
        "2026-11-01T06:00:00.000Z\tRetired Co\tnetwork",
        "2026-12-20T06:00:00.000Z\tHealthy Co\treachable",
        "2026-12-23T06:00:00.000Z\tHealthy Co\treachable",
        "2026-12-21T06:00:00.000Z\tFailing Co\treachable",
        "2026-12-22T06:00:00.000Z\tFailing Co\tauth",
        "2026-12-23T06:00:00.000Z\tFailing Co\tauth",
        "2026-12-22T06:00:00.000Z\tPartial Co\tpartial",
        "2026-12-23T06:00:00.000Z\tPartial Co\tpartial",
        "2026-12-22T06:00:00.000Z\tOverridden Co\treachable",
      ].join("\n"),
    );
    const runLog = parseRunLog(
      [
        "===== Wed 12/23/2026  6:00:00.00 =====",
        "  ✗ Failing Co: HTTP 403",
        "  • Partial Co (rate limited)",
      ].join("\n"),
    );
    const notes = cleanSourceHealthNotes({
      updated: "2026-12-23",
      overrides: [
        {
          name: "Overridden Co",
          status: "failing",
          error: "API key expired",
          since: "2026-12-21",
          untrustedThrough: "2026-12-22T23:59:59.000Z",
          source: "Manual check",
        },
        {
          name: "Healthy Co",
          status: "failing",
          error: "Should be retired because ledger is newer",
          untrustedThrough: "2026-12-21T00:00:00.000Z",
          source: "Old note",
        },
      ],
      notes: [{ text: "Check Failing Co key rotation.", source: "Ops note" }],
    });

    const summary = buildSourceHealth({ ledger, runLog, notes, now });
    expect(summary).not.toBeNull();
    expect(summary?.counts).toEqual({ failing: 2, partial: 1, ok: 1, total: 4 });
    expect(summary?.boards.map((b) => b.name)).toEqual([
      "Overridden Co",
      "Failing Co",
      "Partial Co",
      "Healthy Co",
    ]);

    const failing = summary?.boards.find((b) => b.name === "Failing Co");
    expect(failing?.runsInARow).toBe(2);
    expect(failing?.since).toBe("2026-12-22T06:00:00.000Z");
    expect(failing?.sinceFloor).toBe(false);
    expect(failing?.lastError).toBe("HTTP 403");
    expect(failing?.basis).toBe("ledger + scan log");

    const partial = summary?.boards.find((b) => b.name === "Partial Co");
    expect(partial?.sinceFloor).toBe(true);
    expect(partial?.lastError).toContain("rate limited");

    const overridden = summary?.boards.find((b) => b.name === "Overridden Co");
    expect(overridden?.basis).toBe("note");
    expect(overridden?.state).toBe("failing");
    expect(overridden?.lastError).toBe("API key expired");
  });

  it("sanitizes URLs to https only and builds job board rows from portals.yml", () => {
    expect(safeHttpsUrl("https://jobs.example.com/a")).toBe("https://jobs.example.com/a");
    expect(safeHttpsUrl("javascript:alert(1)")).toBe("");
    expect(safeHttpsUrl("http://insecure.example.com")).toBe("");

    const portals = parsePortalsBoards(
      [
        "tracked_companies:",
        "  - name: Northwind Labs",
        "    careers_url: https://jobs.example.com/northwind",
        "    provider: greenhouse",
        "    enabled: true",
        "  - name: Unsafe Link Co",
        "    careers_url: javascript:alert(1)",
        "    enabled: true",
        "boards:",
        "  - name: Search Board",
        "    method: websearch",
        "    enabled: true",
        "  - name: Paused Board",
        "    enabled: false",
      ].join("\n"),
    );

    const ledger = parsePortalHealthLedger("2026-12-23T06:00:00.000Z\tNorthwind Labs\tslug_gone\n");
    const rows = buildJobBoards(portals, ledger);
    expect(rows.map((r) => [r.name, r.state])).toEqual([
      ["Northwind Labs", "bad"],
      ["Unsafe Link Co", "new"],
      ["Search Board", "search"],
      ["Paused Board", "off"],
    ]);
    expect(rows.find((r) => r.name === "Unsafe Link Co")?.url).toBe("");
  });

  it("rejects torn/drifted scan-runs rows, supports legacy header without status, sorts chronologically, and clamps unsafe ints", () => {
    const legacy = [
      "timestamp\tcompanies\tboards\tfound\tfiltered_title\tfiltered_location\tdupes\tnew_added\terrors",
      "2026-12-23T06:00:00.000Z\t10\t3\t50\t10\t5\t10\t25\t0",
      "2026-12-22T06:00:00.000Z\t10\t3\t99999999999999999999\t10\t5\t10\t20\t1",
      "2026-12-24T06:00:00.000Z\t10\t3\t50\t10\t5\t10\t25\t0\tEXTRA_COL",
      "2026-12-25T06:00:00.000Z\t10\t3",
      "2026-02-30T06:00:00.000Z\t10\t3\t10\t0\t0\t0\t0\t0",
      "2026-12-23T06:00:00\t10\t3\t10\t0\t0\t0\t0\t0",
    ].join("\n");
    const runs = parseScanRuns(legacy);
    expect(runs).toHaveLength(2);
    expect(runs[0]?.timestamp).toBe("2026-12-22T06:00:00.000Z");
    expect(runs[0]?.status).toBe("completed");
    expect(runs[0]?.found).toBe(0);
    expect(runs[1]?.timestamp).toBe("2026-12-23T06:00:00.000Z");
  });

  it("handles engine scan_method: websearch, ignores api endpoint as provider, dedupes companies, and rejects expanded long URLs", () => {
    const expanded = "https://jobs.example.com/" + "✓".repeat(300);
    expect(expanded.length).toBeLessThan(2048);
    expect(safeHttpsUrl(expanded)).toBe("");

    const portals = parsePortalsBoards(
      [
        "companies:",
        "  - name: Native Websearch Co",
        "    scan_method: websearch",
        "    api: https://api.example.com/v1/jobs",
        "    enabled: true",
        "tracked_companies:",
        "  - name: native websearch co",
        "    provider: greenhouse",
        "    enabled: true",
        "  - name: Zero Jobs Co",
        "    provider: lever",
        "    enabled: true",
      ].join("\n"),
    );
    expect(portals).toHaveLength(2);
    const ws = portals.find((p) => p.name === "Native Websearch Co");
    expect(ws?.method).toBe("websearch");
    expect(ws?.provider).toBe("");

    const ledger = parsePortalHealthLedger("2026-12-23T06:00:00.000Z\tZero Jobs Co\tempty\n");
    const rows = buildJobBoards(portals, ledger);
    expect(rows.find((r) => r.name === "Native Websearch Co")?.state).toBe("search");
    expect(rows.find((r) => r.name === "Zero Jobs Co")?.state).toBe("ok");
  });

  it("retires boards relative to newest ledger asOf, treats empty as ok, separates partial/failing streaks, dedupes same-run rows, and validates untrustedThrough", () => {
    // Stale ledger (30 days old): boards should NOT vanish when scanner pauses.
    const staleLedger = parsePortalHealthLedger(
      [
        "2026-11-20T06:00:00.000Z\tStale Failing\tauth",
        "2026-11-20T06:00:00.000Z\tStale Failing\tauth",
        "2026-11-20T06:00:00.000Z\tZero Board\tempty",
        "2026-11-19T06:00:00.000Z\tMixed Streak\tauth",
        "2026-11-20T06:00:00.000Z\tMixed Streak\tpartial",
        "2026-11-20T06:00:00.000Z\tCleared Co\tauth",
        "2026-11-20T06:00:00.000Z\tBad Cutoff Co\treachable",
        "2026-11-20T06:00:00.000Z\ttoString\tconstructor",
      ].join("\n"),
    );
    const notes = cleanSourceHealthNotes({
      overrides: [
        {
          name: "Cleared Co",
          status: "ok",
          untrustedThrough: "2026-11-20",
          source: "Manual verify",
        },
        {
          name: "Bad Cutoff Co",
          status: "failing",
          error: "Should be ignored due to invalid untrustedThrough",
          untrustedThrough: "not-a-date",
          source: "Bad note",
        },
      ],
    });
    const staleLog = parseRunLog(
      [
        "===== Tue 11/10/2026  6:00:00.00 =====",
        "  ✗ Stale Failing: Stale log detail from 10 days earlier",
      ].join("\n"),
    );

    const summary = buildSourceHealth({
      ledger: staleLedger,
      runLog: staleLog,
      notes,
      now: Date.parse("2026-12-23T12:00:00.000Z"),
    });
    expect(summary).not.toBeNull();
    expect(summary?.counts.total).toBe(6);

    const sf = summary?.boards.find((b) => b.name === "Stale Failing");
    expect(sf?.runsInARow).toBe(1);
    expect(sf?.basis).toBe("ledger");
    expect(sf?.lastError).toBe("Access refused (HTTP 401 or 403)");

    const zb = summary?.boards.find((b) => b.name === "Zero Board");
    expect(zb?.state).toBe("ok");
    expect(zb?.lastGood).toBe("2026-11-20T06:00:00.000Z");

    const ms = summary?.boards.find((b) => b.name === "Mixed Streak");
    expect(ms?.state).toBe("partial");
    expect(ms?.runsInARow).toBe(1);

    const cleared = summary?.boards.find((b) => b.name === "Cleared Co");
    expect(cleared?.state).toBe("ok");
    expect(cleared?.runsInARow).toBe(0);
    expect(cleared?.sinceFloor).toBe(false);
    expect(cleared?.since).toBeNull();

    const badCutoff = summary?.boards.find((b) => b.name === "Bad Cutoff Co");
    expect(badCutoff?.state).toBe("ok");

    const protoKey = summary?.boards.find((b) => b.name === "toString");
    expect(protoKey?.state).toBe("failing");
    expect(protoKey?.lastError).toBe("");
  });

  it("handles pathological long log lines in linear time without backtracking", () => {
    const evil = "  • " + "a (".repeat(10000);
    const start = performance.now();
    const parsed = parseRunLog(`===== Wed 12/23/2026  6:00:00.00 =====\n${evil}\n`);
    expect(performance.now() - start).toBeLessThan(200);
    expect(parsed.date).toBe("2026-12-23");
    expect(parsed.tailLines.at(-1)?.length).toBeLessThanOrEqual(500);
  });
});

describe("scans store filesystem confinement and SQLite AI sort counts", () => {
  it("refuses symlinked files outside dataRoot and reads active posting lanes from SQLite", () => {
    const base = makeTempDir();
    const dataRoot = join(base, "workspace");
    const outside = join(base, "outside");
    mkdirSync(join(dataRoot, "data"), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const secretFile = join(outside, "secret.log");
    writeFileSync(secretFile, "TOP_SECRET_OUTSIDE_LINE\n", "utf8");
    try {
      symlinkSync(secretFile, join(dataRoot, "data", "scheduled-scan.log"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }

    const engineDir = join(repoRootFromImport(import.meta.url), "engine");
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      const insert = wsDb.db.prepare(
        `INSERT INTO job_leads
          (id, version, kind, company, role, location, region, source, url, status, lane, remote_ok, unread, inmail, sender_name, message_preview, posted_date, notes, created_at, updated_at)
         VALUES (?, 1, ?, 'Co', 'Role', 'Remote', '', 'scan', NULL, ?, ?, 1, 0, 0, '', '', '2026-12-23', '', '2026-12-23T00:00:00Z', '2026-12-23T00:00:00Z')`,
      );
      insert.run("00000000-0000-0000-0000-000000000001", "posting", "new", "career_track");
      insert.run("00000000-0000-0000-0000-000000000002", "posting", "saved", "career_track");
      insert.run("00000000-0000-0000-0000-000000000003", "posting", "new", "off_target");
      insert.run("00000000-0000-0000-0000-000000000004", "posting", "new", "unsorted");
      insert.run("00000000-0000-0000-0000-000000000005", "posting", "dismissed", "career_track");
      insert.run("00000000-0000-0000-0000-000000000006", "linkedin_message", "new", "career_track");

      const payload = buildScansPayload(wsDb.db, dataRoot);
      expect(payload.scanLog).toEqual([]);
      expect(payload.aiSort).toEqual({
        careerTrack: 2,
        offTarget: 1,
        unsorted: 1,
        total: 4,
      });
    } finally {
      wsDb.close();
    }
  });
});
