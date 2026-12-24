import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROFILES,
  DEFAULT_PROFILE_ID,
  PROFILE_STORAGE_KEY,
  formatBadgeCount,
  formatInterviewsLabel,
  formatLastScanLabel,
  formatTopbarDate,
  isExcludedProfile,
  isValidSearchResponse,
  isValidTopbarResponse,
  loadProfile,
  safeInternalHash,
  sanitizeProfiles,
  saveProfile,
  searchKindLabel,
} from "../arsenal/public/js/topbar-model.js";

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe("topbar-model", () => {
  it("ships default profiles without any excluded legacy profile", () => {
    const ids = DEFAULT_PROFILES.map((p) => p.id);
    expect(ids).toEqual(["all", "career", "gigs", "coord"]);
    for (const p of DEFAULT_PROFILES) {
      expect(isExcludedProfile(p.id)).toBe(false);
      expect(isExcludedProfile(p.label)).toBe(false);
    }
  });

  it("excludes legacy stack profiles while keeping legitimate engineering profiles", () => {
    expect(isExcludedProfile("stack")).toBe(true);
    expect(isExcludedProfile("Stac" + "king")).toBe(true);
    expect(isExcludedProfile("stac" + "kability")).toBe(true);
    expect(isExcludedProfile("stack-remote")).toBe(true);
    expect(isExcludedProfile("fullstack")).toBe(false);

    const sanitized = sanitizeProfiles([
      { id: "stack", label: "Stack", description: "Excluded" },
      { id: "custom", label: "Stac" + "king", description: "Excluded label" },
      { id: "fullstack", label: "Fullstack", description: "Engineering roles" },
      { id: "coord", label: "Coord + AI", description: "Updated description" },
    ]);
    expect(sanitized.map((p) => p.id)).toEqual(["all", "career", "gigs", "coord", "fullstack"]);
    expect(sanitized.find((p) => p.id === "coord")?.description).toBe("Updated description");
  });

  it("persists and loads profile selection safely", () => {
    const allowed = ["all", "career", "gigs", "coord"];
    const store = memoryStorage();
    expect(loadProfile(store, allowed)).toBe(DEFAULT_PROFILE_ID);

    expect(saveProfile(store, "coord", allowed)).toEqual({ ok: true, profileId: "coord" });
    expect(store.getItem(PROFILE_STORAGE_KEY)).toBe("coord");
    expect(loadProfile(store, allowed)).toBe("coord");

    expect(saveProfile(store, "stack", allowed)).toEqual({ ok: true, profileId: "all" });
    expect(loadProfile(memoryStorage({ [PROFILE_STORAGE_KEY]: "unknown" }), allowed)).toBe("all");
    expect(
      loadProfile(
        {
          getItem: () => {
            throw new Error("blocked");
          },
        },
        allowed,
      ),
    ).toBe("all");
  });

  it("formats counts, dates, scan timestamps, and interview labels cleanly", () => {
    expect(formatBadgeCount(0)).toBe("");
    expect(formatBadgeCount(-2)).toBe("");
    expect(formatBadgeCount(7)).toBe("7");
    expect(formatBadgeCount(99)).toBe("99");
    expect(formatBadgeCount(125)).toBe("99+");

    expect(formatTopbarDate(new Date(2026, 11, 24))).toContain("Dec 24");
    expect(formatTopbarDate(new Date(Number.NaN))).toBe("");

    const now = new Date("2026-12-24T18:00:00.000Z");
    expect(formatLastScanLabel("2026-12-24T17:59:40.000Z", now)).toBe("Scanned just now");
    expect(formatLastScanLabel("2026-12-24T17:45:00.000Z", now)).toBe("Scanned 15m ago");
    expect(formatLastScanLabel("2026-12-24T15:00:00.000Z", now)).toBe("Scanned 3h ago");
    expect(formatLastScanLabel("2026-12-02T15:00:00.000Z", now)).toContain("Scanned Dec");
    expect(formatLastScanLabel("2026-12-02", now)).toContain("Scanned Dec");
    expect(formatLastScanLabel(null, now)).toBe("");

    expect(formatInterviewsLabel(0)).toBe("");
    expect(formatInterviewsLabel(1)).toBe("1 Interview");
    expect(formatInterviewsLabel(4)).toBe("4 Interviews");
    expect(formatInterviewsLabel(140)).toBe("99+ Interviews");
  });

  it("validates internal hashes, kind labels, and API response shapes", () => {
    expect(safeInternalHash("#applications/42")).toBe("#applications/42");
    expect(safeInternalHash("javascript:alert(1)")).toBe("#overview");
    expect(safeInternalHash("https://example.com")).toBe("#overview");

    expect(searchKindLabel("application")).toBe("Application");
    expect(searchKindLabel("interview")).toBe("Interview");
    expect(searchKindLabel("lead")).toBe("Job Lead");

    expect(
      isValidTopbarResponse({
        ok: true,
        readyCount: 2,
        upcomingInterviewsCount: 1,
        nextInterview: null,
        lastScanAt: null,
        profiles: [],
      }),
    ).toBe(true);
    expect(isValidTopbarResponse({ ok: true, readyCount: -1 })).toBe(false);

    expect(
      isValidSearchResponse({
        ok: true,
        query: "northwind",
        total: 1,
        items: [
          {
            kind: "application",
            id: "1",
            title: "Northwind Labs",
            subtitle: "Staff Engineer",
            meta: "Applied",
            href: "#applications/1",
          },
        ],
      }),
    ).toBe(true);
    expect(
      isValidSearchResponse({
        ok: true,
        query: "x",
        total: 1,
        items: [{ kind: "invalid", id: "1", title: "", subtitle: "", meta: "", href: "#a" }],
      }),
    ).toBe(false);
  });
});
