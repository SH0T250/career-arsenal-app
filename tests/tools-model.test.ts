import { describe, expect, it } from "vitest";
import {
  filterTools,
  formatDetailStatus,
  parseToolsPayload,
  plural,
  relativeAge,
  sortTools,
  summaryParts,
} from "../arsenal/public/js/tools-model.js";

const SAMPLE_TOOLS = [
  {
    id: "node",
    name: "Node server",
    purpose: "Runs dashboard",
    where: "This PC",
    connector: false,
    source: "check" as const,
    status: "green" as const,
    reason: "Running",
    checked: "2026-12-23T17:55:00.000Z",
    details: [],
    hidden: false,
    note: "",
    checking: false,
  },
  {
    id: "tracker",
    name: "Application tracker",
    purpose: "Tracks apps",
    where: "This PC",
    connector: false,
    source: "check" as const,
    status: "red" as const,
    reason: "Missing",
    checked: "2026-12-23T17:55:00.000Z",
    details: [],
    hidden: false,
    note: "",
    checking: false,
  },
  {
    id: "alerts",
    name: "Alert channel",
    purpose: "Phone alerts",
    where: "This PC",
    connector: false,
    source: "check" as const,
    status: "yellow" as const,
    reason: "Stale",
    checked: "2026-12-23T15:00:00.000Z",
    details: [],
    hidden: true,
    note: "Paused",
    checking: false,
  },
];

describe("tools-model", () => {
  it("validates payload shape strictly", () => {
    expect(parseToolsPayload(null)).toBeNull();
    expect(parseToolsPayload({ tools: [] })).toBeNull();
    const ok = parseToolsPayload({
      updated: "2026-12-23T18:00:00.000Z",
      nextRefreshMinutes: 30,
      running: false,
      connectorUpdated: null,
      counts: { green: 1, yellow: 0, red: 1, gray: 0 },
      tools: SAMPLE_TOOLS,
    });
    expect(ok?.tools).toHaveLength(3);
  });

  it("sorts visible before hidden and by severity rank", () => {
    const sorted = sortTools(SAMPLE_TOOLS);
    expect(sorted.map((t) => t.id)).toEqual(["tracker", "node", "alerts"]);
  });

  it("filters by status and hidden visibility", () => {
    expect(filterTools(SAMPLE_TOOLS, "all", false).map((t) => t.id)).toEqual(["tracker", "node"]);
    expect(filterTools(SAMPLE_TOOLS, "all", true).map((t) => t.id)).toEqual([
      "tracker",
      "node",
      "alerts",
    ]);
    expect(filterTools(SAMPLE_TOOLS, "red", false).map((t) => t.id)).toEqual(["tracker"]);
  });

  it("formats relative age, summary parts, plural, and detail statuses", () => {
    const now = Date.parse("2026-12-23T18:00:00.000Z");
    expect(relativeAge(null, now)).toBe("Never");
    expect(relativeAge("2026-12-23T17:59:45.000Z", now)).toBe("Just now");
    expect(relativeAge("2026-12-23T17:45:00.000Z", now)).toBe("15 min ago");
    expect(relativeAge("2026-12-23T15:00:00.000Z", now)).toBe("3 hr ago");

    expect(plural(1, "detail")).toBe("detail");
    expect(plural(2, "detail")).toBe("details");
    expect(formatDetailStatus("rate_limit")).toBe("rate limit");

    expect(summaryParts({ red: 1, yellow: 1, gray: 0, green: 5 })).toEqual([
      { status: "red", count: 1, text: "1 broken" },
      { status: "yellow", count: 1, text: "1 needs a look" },
      { status: "green", count: 5, text: "5 working" },
    ]);
  });
});
