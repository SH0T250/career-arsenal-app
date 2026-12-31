import { describe, expect, it } from "vitest";
import {
  PLATFORM_FILTERS,
  formatShortDate,
  platformFilter,
  platformRating,
  platformStatusLabel,
  safeHttpsUrl,
  sourceLabel,
} from "../arsenal/public/js/platforms-model.js";

describe("platforms model", () => {
  it("computes rating chips and tones matching the live dashboard", () => {
    expect(platformRating({ rating: 4 })).toEqual({ text: "4.0 / 5", tone: "ok" });
    expect(platformRating({ rating: 3.5 })).toEqual({ text: "3.5 / 5", tone: "acc" });
    expect(platformRating({ rating: 2.5 })).toEqual({ text: "2.5 / 5", tone: "warn" });
    expect(platformRating({ rating: null, ratingNote: "Not rated" })).toEqual({
      text: "Not rated",
      tone: "ghost",
    });
    expect(platformRating({ rating: null, ratingNote: "Closed" })).toEqual({
      text: "Closed",
      tone: "warn",
    });
    expect(platformRating({})).toBeNull();
  });

  it("filters cards by shortlist, rated, unrated, joined, and falls back to all", () => {
    const list = [
      { id: "a", rating: 4, priority: 1, status: "active" },
      { id: "b", rating: null, ratingNote: "Not rated", status: "" },
      { id: "c", rating: 2, status: "" },
    ];
    expect(PLATFORM_FILTERS.map(([k]) => k)).toEqual([
      "all",
      "short",
      "rated",
      "unrated",
      "joined",
    ]);
    expect(platformFilter(list, "short").map((c) => c.id)).toEqual(["a"]);
    expect(platformFilter(list, "rated").map((c) => c.id)).toEqual(["a", "c"]);
    expect(platformFilter(list, "unrated").map((c) => c.id)).toEqual(["b"]);
    expect(platformFilter(list, "joined").map((c) => c.id)).toEqual(["a"]);
    expect(platformFilter(list, "all")).toHaveLength(3);
    expect(platformFilter(list, "unknown")).toHaveLength(3);
  });

  it("formats status labels, safe https URLs, source labels, and short dates", () => {
    expect(platformStatusLabel("active")).toBe("Active");
    expect(platformStatusLabel("")).toBe("Not joined");
    expect(safeHttpsUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(safeHttpsUrl("http://example.com/a")).toBe("");
    expect(safeHttpsUrl("javascript:alert(1)")).toBe("");
    expect(sourceLabel("https://www.reddit.com/r/workonline/1", 0)).toBe("Reddit 1");
    expect(sourceLabel("https://www.example.com/guide", 1)).toBe("example.com");
    expect(formatShortDate("2026-12-18")).toBe("Dec 18");
    expect(formatShortDate(null)).toBe("");
  });
});
