import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROFILE_TAB,
  PROFILE_TABS,
  formatCompensationRange,
  formatUpdatedAt,
  formatWordCount,
  hashForProfileTab,
  isValidProfileTab,
  nextProfileTabForKey,
  normalizeProfileTab,
  safeHref,
  tabStatus,
} from "../arsenal/public/js/profile-model.js";

describe("profile-model", () => {
  it("defines the four profile tabs in order with frozen entries", () => {
    expect(PROFILE_TABS.map((t) => t.id)).toEqual(["summary", "cv", "narrative", "brief"]);
    expect(Object.isFrozen(PROFILE_TABS)).toBe(true);
    for (const tab of PROFILE_TABS) expect(Object.isFrozen(tab)).toBe(true);
  });

  it("validates, normalizes, and formats profile tab hashes", () => {
    expect(isValidProfileTab("summary")).toBe(true);
    expect(isValidProfileTab("cv")).toBe(true);
    expect(isValidProfileTab("narrative")).toBe(true);
    expect(isValidProfileTab("brief")).toBe(true);
    expect(isValidProfileTab("other")).toBe(false);
    expect(normalizeProfileTab("brief")).toBe("brief");
    expect(normalizeProfileTab("unknown")).toBe(DEFAULT_PROFILE_TAB);
    expect(hashForProfileTab("summary")).toBe("#profile");
    expect(hashForProfileTab("cv")).toBe("#profile/cv");
  });

  it("computes ARIA keyboard tab navigation with wrap-around", () => {
    expect(nextProfileTabForKey("summary", "ArrowRight")).toBe("cv");
    expect(nextProfileTabForKey("brief", "ArrowRight")).toBe("summary");
    expect(nextProfileTabForKey("summary", "ArrowLeft")).toBe("brief");
    expect(nextProfileTabForKey("narrative", "Home")).toBe("summary");
    expect(nextProfileTabForKey("summary", "End")).toBe("brief");
    expect(nextProfileTabForKey("summary", "Enter")).toBeNull();
  });

  it("formats compensation ranges without em or en dashes", () => {
    expect(
      formatCompensationRange({
        targetRange: null,
        min: 90000,
        max: 120000,
        currency: "USD",
        minimum: null,
        locationFlexibility: null,
      }),
    ).toBe("90,000 - 120,000 USD");
    expect(
      formatCompensationRange({
        targetRange: "$150K - $180K",
        min: null,
        max: null,
        currency: "USD",
        minimum: null,
        locationFlexibility: null,
      }),
    ).toBe("$150K - $180K USD");
    expect(
      formatCompensationRange({
        targetRange: null,
        min: 100000,
        max: null,
        currency: "USD",
        minimum: null,
        locationFlexibility: null,
      }),
    ).toBe("100,000+ USD");
    expect(
      formatCompensationRange({
        targetRange: null,
        min: null,
        max: null,
        currency: null,
        minimum: null,
        locationFlexibility: null,
      }),
    ).toBeNull();
  });

  it("computes tab status badges, safe URLs, word counts, and timestamps", () => {
    const sample = {
      filesLoaded: 2,
      filesTotal: 4 as const,
      hasAnyFile: true,
      config: {
        path: "config/profile.yml" as const,
        present: true,
        readable: true,
        parseError: null,
        updatedAt: null,
        identity: {
          name: "Quinn Hale",
          title: null,
          email: null,
          phone: null,
          location: null,
          timezone: null,
          yearsOfExperience: null,
          visaStatus: null,
          authorizedIn: [],
          needsSponsorship: null,
          outputLanguage: null,
          links: [],
        },
        targetRoles: { primary: [], archetypes: [] },
        compensation: {
          targetRange: null,
          min: null,
          max: null,
          currency: null,
          minimum: null,
          locationFlexibility: null,
        },
        narrative: { headline: null, summary: null, superpowers: [], proofPoints: [] },
      },
      documents: {
        cv: {
          path: "cv.md",
          present: true,
          readable: true,
          error: null,
          truncated: false,
          updatedAt: null,
          wordCount: 42,
          sectionCount: 2,
          headings: [],
          blocks: [],
        },
        narrative: {
          path: "modes/_profile.md",
          present: false,
          readable: false,
          error: null,
          truncated: false,
          updatedAt: null,
          wordCount: 0,
          sectionCount: 0,
          headings: [],
          blocks: [],
        },
        brief: {
          path: "modes/_brief.md",
          present: true,
          readable: false,
          error: "Unreadable",
          truncated: false,
          updatedAt: null,
          wordCount: 0,
          sectionCount: 0,
          headings: [],
          blocks: [],
        },
      },
    };

    expect(tabStatus(sample, "summary")).toEqual({ state: "ready", label: "Loaded" });
    expect(tabStatus(sample, "cv")).toEqual({ state: "ready", label: "42 words" });
    expect(tabStatus(sample, "narrative")).toEqual({ state: "missing", label: "Missing" });
    expect(tabStatus(sample, "brief")).toEqual({ state: "error", label: "Unreadable" });

    expect(safeHref("https://example.com/demo")).toBe("https://example.com/demo");
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(formatWordCount(1)).toBe("1 word");
    expect(formatWordCount(1250)).toBe("1,250 words");
    expect(formatUpdatedAt("not-a-date")).toBeNull();
    expect(formatUpdatedAt("2026-12-19T12:00:00.000Z")).toBeTruthy();
  });
});
