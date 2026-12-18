import { describe, expect, it } from "vitest";
import {
  REPORT_BYTE_CAP,
  buildApplicationsQueryString,
  createDefaultFilters,
  createRequestGuard,
  formatSyncTimestamp,
  hasActiveFilters,
  isReportTruncated,
  parseReportBlocks,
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
  it("parses headings, paragraphs, lists, and code blocks while skipping HTML comments", () => {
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
      "### Details",
      "",
      "```",
      "<script>alert('xss')</script>",
      "```",
    ].join("\n");

    expect(parseReportBlocks(md)).toEqual([
      { kind: "heading", level: 3, text: "001 Northwind Labs" },
      { kind: "paragraph", text: "First line of summary second line of summary." },
      { kind: "list", items: ["Score: 4.4/5", "Location: Remote"] },
      { kind: "heading", level: 4, text: "Details" },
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
