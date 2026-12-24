import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import {
  applyPrefsOp,
  cleanPrefs,
  connectorFor,
  createToolsStore,
  mapAiSortStatus,
  mapAlertsStatus,
  mapPlaywrightStatus,
  mapScanStatus,
  readConnectorItems,
  STALE_RESULT_MS,
} from "../arsenal/src/tools/store.ts";

const tempDirs: string[] = [];
const openDbs: Database[] = [];

function makeTempWorkspace(): { dataRoot: string; db: Database } {
  const dir = mkdtempSync(join(tmpdir(), "ca-tools-test-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "data"), { recursive: true });
  mkdirSync(join(dir, "config"), { recursive: true });
  const db = openDatabase(":memory:");
  migrate(db);
  openDbs.push(db);
  return { dataRoot: dir, db };
}

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    if (db?.isOpen) db.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("tools pure mappers", () => {
  const nowIso = "2026-12-23T18:00:00.000Z";
  const nowMs = Date.parse(nowIso);

  it("maps scan status across empty, healthy, failing, and stale ledgers", () => {
    expect(mapScanStatus(null, nowMs, nowIso).status).toBe("gray");

    const healthy = mapScanStatus(
      {
        schedule: null,
        runs: [],
        sourceHealth: {
          asOf: "2026-12-23T17:00:00.000Z",
          logDate: "2026-12-23",
          counts: { total: 3, ok: 3, partial: 0, failing: 0 },
          boards: [],
          notes: [],
          notesUpdated: "",
        },
        boards: [],
        scanLog: [],
        aiSort: { careerTrack: 0, offTarget: 0, unsorted: 0, total: 0 },
      },
      nowMs,
      nowIso,
    );
    expect(healthy.status).toBe("green");
    expect(healthy.reason).toContain("3 of 3 boards OK");

    const failing = mapScanStatus(
      {
        schedule: null,
        runs: [],
        sourceHealth: {
          asOf: "2026-12-23T17:00:00.000Z",
          logDate: "2026-12-23",
          counts: { total: 3, ok: 2, partial: 0, failing: 1 },
          boards: [
            {
              name: "Acme Jobs",
              state: "failing",
              ledgerStatus: "network",
              checkedAt: "2026-12-23T17:00:00.000Z",
              basis: "ledger",
              runsInARow: 2,
              lastError: "Network error",
              lastGood: null,
              lastGoodApprox: false,
              since: "2026-12-23",
              source: "",
              sinceFloor: false,
            },
          ],
          notes: [],
          notesUpdated: "",
        },
        boards: [],
        scanLog: [],
        aiSort: { careerTrack: 0, offTarget: 0, unsorted: 0, total: 0 },
      },
      nowMs,
      nowIso,
    );
    expect(failing.status).toBe("yellow");
    expect(failing.details).toHaveLength(1);
    expect(failing.details[0]?.name).toBe("Acme Jobs");
  });

  it("maps AI sort counts cleanly", () => {
    expect(
      mapAiSortStatus({ careerTrack: 0, offTarget: 0, unsorted: 0, total: 0 }, null, nowMs, nowIso)
        .status,
    ).toBe("gray");
    const pending = mapAiSortStatus(
      { careerTrack: 0, offTarget: 0, unsorted: 3, total: 3 },
      null,
      nowMs,
      nowIso,
    );
    expect(pending.status).toBe("yellow");
    expect(pending.reason).toContain("3 active job leads are waiting");

    const allDone = mapAiSortStatus(
      { careerTrack: 4, offTarget: 2, unsorted: 0, total: 6 },
      { updated: "2026-12-23T17:00:00.000Z" },
      nowMs,
      nowIso,
    );
    expect(allDone.status).toBe("green");
    expect(allDone.reason).toContain("4 Career Track, 2 Off-Target");
  });

  it("maps ntfy alerts config without ever exposing the topic secret", () => {
    expect(mapAlertsStatus(null, nowIso).status).toBe("gray");
    expect(mapAlertsStatus({}, nowIso).status).toBe("red");
    const ok = mapAlertsStatus(
      { ntfy_topic: "super-secret-topic-9999", ntfy_server: "https://ntfy.example.test" },
      nowIso,
    );
    expect(ok.status).toBe("green");
    expect(ok.reason).toContain("ntfy.example.test");
    expect(ok.reason).not.toContain("super-secret-topic-9999");

    const badProto = mapAlertsStatus(
      { ntfy_topic: "secret", ntfy_server: "http://ntfy.example.test" },
      nowIso,
    );
    expect(badProto.status).toBe("yellow");
    expect(badProto.reason).toContain("https://");
  });

  it("maps Playwright package info", () => {
    expect(mapPlaywrightStatus(null, nowIso).status).toBe("yellow");
    const ok = mapPlaywrightStatus({ version: "1.65.1" }, nowIso);
    expect(ok.status).toBe("green");
    expect(ok.reason).toContain("1.65.1");
  });

  it("parses connector-status.json items and matches aliases", () => {
    const items = readConnectorItems({
      updated: nowIso,
      items: [
        { name: "Gmail sweep", status: "green", reason: "Last sweep 10 min ago", checked: nowIso },
        { name: "Google Calendar", status: "yellow", reason: "Needs refresh", checked: nowIso },
        { name: "InvalidStatus", status: "purple", reason: "Fallback", checked: "not-a-date" },
      ],
    });
    expect(items).toHaveLength(3);
    expect(connectorFor("email-sweep", items)?.status).toBe("green");
    expect(connectorFor("calendar", items)?.status).toBe("yellow");
    expect(items[2]?.status).toBe("gray");
    expect(items[2]?.checked).toBeNull();
  });

  it("applies hide, show, and note preference updates safely", () => {
    const r1 = applyPrefsOp(null, { op: "hide", id: "alerts" });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.prefs.rows.alerts?.hidden).toBe(true);

    const r2 = applyPrefsOp(r1.prefs, {
      op: "note",
      id: "alerts",
      note: "Using phone alerts later",
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.prefs.rows.alerts?.note).toBe("Using phone alerts later");

    const r3 = applyPrefsOp(r2.prefs, { op: "show", id: "alerts" });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(r3.prefs.rows.alerts?.hidden).toBeUndefined();
    expect(r3.prefs.rows.alerts?.note).toBe("Using phone alerts later");

    const cleaned = cleanPrefs({ rows: { bogus: { hidden: true }, node: { note: "ok" } } });
    expect(Object.keys(cleaned.rows)).toEqual(["node"]);
  });
});

describe("createToolsStore", () => {
  it("computes local status, merges connector-status.json, and persists recheck cache", () => {
    const { dataRoot, db } = makeTempWorkspace();
    writeFileSync(
      join(dataRoot, "data", "applications.md"),
      [
        "| # | Date | Company | Role | Score | Status |",
        "|---|---|---|---|---|---|",
        "| 1 | 2026-12-23 | Acme | PM | 4.5 | Applied |",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(join(dataRoot, "portals.yml"), "portals:\n  - name: Acme\n", "utf8");
    writeFileSync(
      join(dataRoot, "data", "connector-status.json"),
      JSON.stringify({
        updated: "2026-12-23T17:30:00.000Z",
        items: [
          {
            name: "Email sweep",
            status: "green",
            reason: "Checked 4 messages",
            checked: "2026-12-23T17:30:00.000Z",
          },
        ],
      }),
      "utf8",
    );

    let nowMs = Date.parse("2026-12-23T18:00:00.000Z");
    const store = createToolsStore({
      dataRoot,
      repoRoot: process.cwd(),
      db,
      now: () => nowMs,
    });

    const initial = store.view();
    expect(initial.tools).toHaveLength(10);
    expect(initial.tools.find((t) => t.id === "node")?.status).toBe("green");
    expect(initial.tools.find((t) => t.id === "database")?.status).toBe("green");
    expect(initial.tools.find((t) => t.id === "tracker")?.status).toBe("green");
    expect(initial.tools.find((t) => t.id === "targeting")?.status).toBe("green");
    expect(initial.tools.find((t) => t.id === "email-sweep")?.status).toBe("green");
    expect(initial.tools.find((t) => t.id === "calendar")?.status).toBe("gray");

    const rechecked = store.recheck("all");
    expect(rechecked.updated).toBe("2026-12-23T18:00:00.000Z");

    nowMs += STALE_RESULT_MS + 60_000;
    const staleView = store.view();
    const staleNode = staleView.tools.find((t) => t.id === "node");
    expect(staleNode?.status).toBe("yellow");
    expect(staleNode?.reason).toContain("Stale check:");
  });

  it("refuses symlinks when reading workspace files", () => {
    const { dataRoot, db } = makeTempWorkspace();
    const outside = mkdtempSync(join(tmpdir(), "ca-outside-"));
    tempDirs.push(outside);
    const secretFile = join(outside, "alerts.json");
    writeFileSync(secretFile, JSON.stringify({ ntfy_topic: "leaked" }), "utf8");
    try {
      symlinkSync(secretFile, join(dataRoot, "config", "alerts.local.json"));
    } catch {
      return;
    }

    const store = createToolsStore({ dataRoot, repoRoot: process.cwd(), db });
    const alerts = store.view().tools.find((t) => t.id === "alerts");
    expect(alerts?.status).toBe("gray");
  });
});
