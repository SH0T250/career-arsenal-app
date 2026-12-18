import { describe, expect, it } from "vitest";
import {
  REPORT_BYTE_CAP,
  buildApplicationsQueryString,
  createDefaultFilters,
  createRequestGuard,
  formatSyncTimestamp,
  hasActiveFilters,
  isReportTruncated,
  isValidDetailResponse,
  isValidListResponse,
  isValidStatesResponse,
  parseReportBlocks,
  safeDisplaySegment,
  safeExternalUrl,
  scoreGrade,
  statusTone,
} from "../arsenal/public/js/applications-model.js";

describe("applications-model filters and query builder", () => {
  it("builds default query parameters cleanly", () => {
    const filters = createDefaultFilters();
    expect(hasActiveFilters(filters)).toBe(false);
    expect(buildApplicationsQueryString(filters)).toBe("sort=date&dir=desc&limit=50");
  });

  it("serializes active search, status, age, sort, offset, and caps query length", () => {
    const filters = {
      q: `  ${"x".repeat(250)}  `,
      status: "interview",
      age: "30d" as const,
      sort: "score" as const,
      dir: "asc" as const,
    };
    expect(hasActiveFilters(filters)).toBe(true);
    const params = new URLSearchParams(buildApplicationsQueryString(filters, 50, 25));
    expect(params.get("q")?.length).toBe(200);
    expect(params.get("status")).toBe("interview");
    expect(params.get("age")).toBe("30d");
    expect(params.get("sort")).toBe("score");
    expect(params.get("dir")).toBe("asc");
    expect(params.get("limit")).toBe("25");
    expect(params.get("offset")).toBe("50");
  });

  it("detects active filters across any single non-default field", () => {
    expect(hasActiveFilters({ ...createDefaultFilters(), q: "northwind" })).toBe(true);
    expect(hasActiveFilters({ ...createDefaultFilters(), status: "applied" })).toBe(true);
    expect(hasActiveFilters({ ...createDefaultFilters(), age: "7d" })).toBe(true);
    expect(hasActiveFilters({ ...createDefaultFilters(), sort: "company" })).toBe(true);
    expect(hasActiveFilters({ ...createDefaultFilters(), dir: "asc" })).toBe(true);
  });
});

describe("response shape validators and safeDisplaySegment", () => {
  it("accepts valid list responses and rejects malformed payloads", () => {
    expect(
      isValidListResponse({
        ok: true,
        trackerFound: true,
        syncedAt: null,
        issues: 0,
        total: 1,
        matched: 1,
        summary: { total: 1, byStatus: {}, active: 1, interviewing: 0, offers: 0 },
        states: [],
        items: [],
      }),
    ).toBe(true);
    expect(isValidListResponse(null)).toBe(false);
    expect(isValidListResponse({ ok: true })).toBe(false);
    expect(isValidListResponse({ ok: false, items: [] })).toBe(false);
  });

  it("accepts valid detail responses and rejects malformed payloads", () => {
    expect(
      isValidDetailResponse({
        ok: true,
        item: {
          id: "1",
          num: 1,
          date: "2026-11-03",
          appliedDate: "2026-11-03",
          appliedDateApprox: false,
          company: "Northwind",
          role: "Engineer",
          location: "",
          score: 4.4,
          scoreText: "4.4/5",
          statusId: "applied",
          statusLabel: "Applied",
          hasReport: false,
          notes: "",
          url: null,
          report: null,
          history: [],
          historyAmbiguous: false,
        },
      }),
    ).toBe(true);
    expect(isValidDetailResponse(null)).toBe(false);
    expect(isValidDetailResponse({ ok: true, item: { id: "1" } })).toBe(false);
  });

  it("rejects rows missing fields the renderer reads, such as scoreText", () => {
    const row = {
      id: "1",
      num: 1,
      date: "2026-11-03",
      appliedDate: null,
      appliedDateApprox: false,
      company: "Northwind",
      role: "Engineer",
      location: "",
      score: null,
      scoreText: "",
      statusId: null,
      statusLabel: "Other",
      hasReport: false,
    };
    const list = (items: unknown[]) => ({
      ok: true,
      trackerFound: true,
      issues: 0,
      total: 1,
      matched: 1,
      summary: { total: 1, byStatus: {} },
      states: [],
      items,
    });
    expect(isValidListResponse(list([row]))).toBe(true);
    const withoutScoreText: Record<string, unknown> = { ...row };
    delete withoutScoreText.scoreText;
    expect(isValidListResponse(list([withoutScoreText]))).toBe(false);
  });

  it("decodes percent-encoded segments safely without throwing on malformed input", () => {
    expect(safeDisplaySegment("hello%20world")).toBe("hello world");
    expect(safeDisplaySegment("%E0%A4%A")).toBe("%E0%A4%A");
  });
});

describe("safeExternalUrl", () => {
  it("allows http and https URLs and strips embedded credentials", () => {
    expect(safeExternalUrl("https://example.com/jobs/123")).toBe("https://example.com/jobs/123");
    expect(safeExternalUrl("http://example.com/role")).toBe("http://example.com/role");
    expect(safeExternalUrl("https://user:secret@example.com/role")).toBe(
      "https://example.com/role",
    );
  });

  it("rejects unsafe protocols, relative paths, and non-strings", () => {
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(safeExternalUrl("file:///etc/passwd")).toBeNull();
    expect(safeExternalUrl("/relative/path")).toBeNull();
    expect(safeExternalUrl("")).toBeNull();
    expect(safeExternalUrl(null)).toBeNull();
  });
});

describe("parseReportBlocks", () => {
  it("parses h4/h5 headings, paragraphs, unordered and ordered lists, and code blocks", () => {
    const md = [
      "<!-- career-arsenal-demo-seed -->",
      "",
      "# 001 Northwind Labs",
      "",
      "First line of summary",
      "second line of summary.",
      "",
      "- Score: 4.4/5",
      "- Location: Remote",
      "",
      "1. First step",
      "2. Second step",
      "",
      "### Details",
      "",
      "```",
      "<script>alert('xss')</script>",
      "```",
    ].join("\n");

    expect(parseReportBlocks(md)).toEqual([
      { kind: "heading", level: 4, text: "001 Northwind Labs" },
      { kind: "paragraph", text: "First line of summary second line of summary." },
      { kind: "list", ordered: false, items: ["Score: 4.4/5", "Location: Remote"] },
      { kind: "list", ordered: true, items: ["First step", "Second step"] },
      { kind: "heading", level: 5, text: "Details" },
      { kind: "code", text: "<script>alert('xss')</script>" },
    ]);
  });

  it("keeps raw HTML tags as plain text without stripping or interpreting them", () => {
    const blocks = parseReportBlocks("<img src=x onerror=alert(1)>");
    expect(blocks).toEqual([{ kind: "paragraph", text: "<img src=x onerror=alert(1)>" }]);
  });
});

describe("isReportTruncated", () => {
  const baseItem = {
    id: "1",
    num: 1,
    date: "2026-11-03",
    appliedDate: "2026-11-03",
    appliedDateApprox: false,
    company: "Northwind Labs",
    role: "Platform Engineer",
    via: "Direct",
    location: "Remote",
    score: 4.4,
    scoreText: "4.4/5",
    statusId: "applied",
    statusLabel: "Applied",
    statusRaw: "Applied",
    pdfReady: false,
    hasReport: true,
    duplicateNum: false,
    notes: "",
    url: null,
    report: { numbers: [1], available: true, text: "short report" },
    history: [],
    historyAmbiguous: false,
  };

  it("returns false for short reports and true when flagged or at the 200 KB cap", () => {
    expect(isReportTruncated(baseItem)).toBe(false);
    expect(isReportTruncated({ ...baseItem, reportTruncated: true })).toBe(true);
    expect(
      isReportTruncated({
        ...baseItem,
        report: { numbers: [1], available: true, text: "a".repeat(REPORT_BYTE_CAP) },
      }),
    ).toBe(true);
  });
});

describe("scoreGrade, statusTone, formatSyncTimestamp, and createRequestGuard", () => {
  it("maps scores to tiers", () => {
    expect(scoreGrade(4.4, "4.4/5")).toEqual({ tier: "strong", label: "4.4/5" });
    expect(scoreGrade(3.2, "3.2/5")).toEqual({ tier: "solid", label: "3.2/5" });
    expect(scoreGrade(2.4, "2.4/5")).toEqual({ tier: "low", label: "2.4/5" });
    expect(scoreGrade(null, "")).toEqual({ tier: "none", label: "Unscored" });
  });

  it("maps canonical statuses to semantic tones", () => {
    expect(statusTone("offer", false)).toBe("offer");
    expect(statusTone("interview", false)).toBe("interview");
    expect(statusTone("applied", false)).toBe("active");
    expect(statusTone("rejected", true)).toBe("terminal");
    expect(statusTone(null, false)).toBe("neutral");
  });

  it("formats sync timestamps safely", () => {
    expect(formatSyncTimestamp(null)).toBe("Not synced yet");
    expect(formatSyncTimestamp("not-a-date")).toBe("Synced");
    expect(formatSyncTimestamp("2026-12-18T12:00:00.000Z")).toContain("Synced ");
  });

  it("aborts earlier requests and rejects stale sequences", () => {
    const guard = createRequestGuard();
    const first = guard.next();
    expect(guard.isCurrent(first.seq)).toBe(true);
    expect(first.signal.aborted).toBe(false);

    const second = guard.next();
    expect(first.signal.aborted).toBe(true);
    expect(guard.isCurrent(first.seq)).toBe(false);
    expect(guard.isCurrent(second.seq)).toBe(true);

    guard.cancel();
    expect(second.signal.aborted).toBe(true);
    expect(guard.isCurrent(second.seq)).toBe(false);
  });
});

describe("selected-row contrast rules and states validation", () => {
  it("keeps selected-row text overrides for active, terminal, low, none, and None markers", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(
      new URL("../arsenal/public/css/applications.css", import.meta.url),
      "utf8",
    );
    expect(css).toMatch(
      /\.apps-row\[data-selected="true"\] \.apps-status-pill\[data-tone="active"\] \{\s*background: var\(--surface\);/,
    );
    const mutedBlock = css.slice(
      css.indexOf('.apps-row[data-selected="true"] .apps-status-pill[data-tone="terminal"]'),
    );
    const rule = mutedBlock.slice(0, mutedBlock.indexOf("}"));
    expect(rule).toContain('.apps-score-badge[data-tier="low"]');
    expect(rule).toContain('.apps-score-badge[data-tier="none"]');
    expect(rule).toContain(".apps-report-pill:not(.apps-report-yes)");
    expect(rule).toContain("color: var(--muted);");
  });

  it("rejects null entries inside states", () => {
    const base = {
      ok: true,
      trackerFound: true,
      issues: 0,
      total: 0,
      matched: 0,
      summary: { total: 0, byStatus: {} },
      states: [{ id: "applied", label: "Applied", terminal: false }],
      items: [],
    };
    expect(isValidListResponse(base)).toBe(true);
    expect(isValidListResponse({ ...base, states: [null] })).toBe(false);
  });
});

describe("states endpoint validation", () => {
  it("rejects null entries inside the states response", () => {
    expect(
      isValidStatesResponse({
        ok: true,
        states: [{ id: "applied", label: "Applied", terminal: false }],
      }),
    ).toBe(true);
    expect(isValidStatesResponse({ ok: true, states: [null] })).toBe(false);
    expect(isValidStatesResponse({ ok: false, states: [] })).toBe(false);
  });
});
