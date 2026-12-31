import { describe, expect, it } from "vitest";
import {
  boardStatusInfo,
  countJobBoards,
  filterJobBoards,
  filterSourceHealth,
  formatInt,
  formatProviderLabel,
  formatRelativeAge,
  formatRunStatus,
  formatShortDate,
  safeExternalUrl,
  scanFreshness,
  isValidScansResponse,
  plural,
  sourceStateInfo,
} from "../arsenal/public/js/scans-model.js";

describe("scans-model pure helpers", () => {
  it("computes scan freshness states cleanly", () => {
    const now = Date.parse("2026-12-23T12:00:00.000Z");
    expect(scanFreshness([], now).state).toBe("none");
    expect(
      scanFreshness(
        [
          {
            timestamp: "2026-12-23T06:00:00.000Z",
            status: "completed",
            companies: 10,
            boards: 4,
            found: 50,
            filteredTitle: 10,
            filteredLocation: 5,
            dupes: 20,
            newAdded: 15,
            errors: 0,
          },
        ],
        now,
      ).state,
    ).toBe("fresh");
    expect(
      scanFreshness(
        [
          {
            timestamp: "2026-12-21T06:00:00.000Z",
            status: "completed",
            companies: 10,
            boards: 4,
            found: 50,
            filteredTitle: 10,
            filteredLocation: 5,
            dupes: 20,
            newAdded: 15,
            errors: 0,
          },
        ],
        now,
      ).state,
    ).toBe("stale");
    expect(
      scanFreshness(
        [
          {
            timestamp: "2026-12-23T10:00:00.000Z",
            status: "failed",
            companies: 10,
            boards: 4,
            found: 0,
            filteredTitle: 0,
            filteredLocation: 0,
            dupes: 0,
            newAdded: 0,
            errors: 3,
          },
        ],
        now,
      ).state,
    ).toBe("failed");
  });

  it("formats relative ages, dates, integers, and statuses cleanly", () => {
    const now = Date.parse("2026-12-23T12:00:00.000Z");
    expect(formatRelativeAge("2026-12-23T11:45:00.000Z", now)).toBe("15 min ago");
    expect(formatRelativeAge("2026-12-23T09:00:00.000Z", now)).toBe("3 hr ago");
    expect(formatRelativeAge("2026-12-20T12:00:00.000Z", now)).toBe("3 days ago");
    expect(formatShortDate("2026-12-23")).toBe("Dec 23");
    expect(formatInt(1234)).toBe("1,234");
    expect(formatRunStatus("completed")).toBe("Completed");
    expect(formatProviderLabel("greenhouse")).toBe("Greenhouse");
    expect(formatProviderLabel("greenhouse_api")).toBe("Greenhouse API");
    expect(sourceStateInfo("failing")).toEqual({ label: "Failing", tone: "warn" });
    expect(sourceStateInfo("partial")).toEqual({ label: "Partly Read", tone: "acc" });
    expect(sourceStateInfo("ok")).toEqual({ label: "OK", tone: "ok" });
    expect(sourceStateInfo("ok", "empty")).toEqual({ label: "OK (0 Postings)", tone: "ok" });
    expect(plural(1, "board", "boards")).toBe("board");
    expect(plural(2, "board", "boards")).toBe("boards");
    expect(plural(1, "company", "companies")).toBe("company");
    expect(plural(1, "needs", "need")).toBe("needs");
    expect(isValidScansResponse(null)).toBe(false);
    expect(
      isValidScansResponse({
        schedule: null,
        runs: [],
        sourceHealth: null,
        boards: [],
        scanLog: [],
        aiSort: { careerTrack: 0, offTarget: 0, unsorted: 0, total: 0 },
      }),
    ).toBe(true);
  });

  it("filters source health and job boards and sanitizes external URLs", () => {
    expect(safeExternalUrl("https://jobs.example.com/1")).toBe("https://jobs.example.com/1");
    expect(safeExternalUrl("javascript:alert(1)")).toBe("");
    expect(safeExternalUrl("data:text/html,hi")).toBe("");

    const shBoards = [
      {
        name: "Alpha",
        state: "failing" as const,
        ledgerStatus: "auth",
        checkedAt: "2026-12-23T06:00:00.000Z",
        lastGood: null,
        lastGoodApprox: false,
        lastError: "HTTP 403",
        since: "2026-12-22",
        runsInARow: 2,
        basis: "ledger" as const,
        source: "",
        sinceFloor: false,
      },
      {
        name: "Beta",
        state: "ok" as const,
        ledgerStatus: "reachable",
        checkedAt: "2026-12-23T06:00:00.000Z",
        lastGood: "2026-12-23T06:00:00.000Z",
        lastGoodApprox: false,
        lastError: "",
        since: null,
        runsInARow: 0,
        basis: "ledger" as const,
        source: "",
        sinceFloor: false,
      },
    ];
    expect(filterSourceHealth(shBoards, "problems", "").map((b) => b.name)).toEqual(["Alpha"]);
    expect(filterSourceHealth(shBoards, "all", "bet").map((b) => b.name)).toEqual(["Beta"]);

    const jobBoards = [
      {
        name: "Northwind Labs",
        kind: "company" as const,
        provider: "greenhouse",
        url: "https://jobs.example.com/nw",
        notes: "",
        enabled: true,
        method: "",
        state: "bad" as const,
        lastStatus: "slug_gone",
        checkedAt: "2026-12-23T06:00:00.000Z",
      },
      {
        name: "Paused Co",
        kind: "company" as const,
        provider: "",
        url: "",
        notes: "",
        enabled: false,
        method: "",
        state: "off" as const,
        lastStatus: null,
        checkedAt: null,
      },
    ];
    expect(countJobBoards(jobBoards)).toEqual({ on: 1, bad: 1, search: 0, off: 1, all: 2 });
    expect(filterJobBoards(jobBoards, "on", "").map((b) => b.name)).toEqual(["Northwind Labs"]);
    expect(boardStatusInfo(jobBoards[0]!).label).toBe("Board Not Found");
    expect(boardStatusInfo(jobBoards[1]!).label).toBe("Turned Off");
  });
});
