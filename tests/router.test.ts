import { describe, expect, it } from "vitest";
import { DEFAULT_PAGE, NAV_ITEMS, pageIds } from "../arsenal/public/js/nav.js";
import { hashFor, MAX_HASH_LENGTH, navState, pageFromHash } from "../arsenal/public/js/router.js";

describe("nav registry", () => {
  it("lists only the pages that exist: Overview", () => {
    expect(NAV_ITEMS.map((item) => [item.id, item.label])).toEqual([["overview", "Overview"]]);
    expect(pageIds()).toEqual(["overview"]);
  });

  it("has unique ids, a default that is listed, and frozen entries", () => {
    expect(new Set(pageIds()).size).toBe(NAV_ITEMS.length);
    expect(pageIds()).toContain(DEFAULT_PAGE);
    expect(Object.isFrozen(NAV_ITEMS)).toBe(true);
    for (const item of NAV_ITEMS) {
      expect(Object.isFrozen(item)).toBe(true);
      expect(item.id).toMatch(/^[a-z][a-z-]*$/);
    }
  });
});

describe("hash router", () => {
  const known = pageIds();

  it.each([
    ["#overview", "overview"],
    ["overview", "overview"],
    ["", "overview"],
    ["#", "overview"],
    ["#does-not-exist", "overview"],
    ["#settings", "overview"],
    ["#Overview", "overview"],
    ["#overview/extra", "overview"],
    ["#__proto__", "overview"],
    ["#constructor", "overview"],
    ["#<img src=x>", "overview"],
  ])("routes %j to %s", (hash, page) => {
    expect(pageFromHash(hash, known, DEFAULT_PAGE)).toBe(page);
  });

  it("refuses an oversized hash and anything that is not a string", () => {
    expect(pageFromHash(`#${"a".repeat(MAX_HASH_LENGTH)}`, known, DEFAULT_PAGE)).toBe("overview");
    expect(pageFromHash(undefined, known, DEFAULT_PAGE)).toBe("overview");
    expect(pageFromHash(42, known, DEFAULT_PAGE)).toBe("overview");
  });

  it("matches the exact id from a longer list", () => {
    expect(pageFromHash("#b", ["a", "b"], "a")).toBe("b");
    expect(pageFromHash("#c", ["a", "b"], "a")).toBe("a");
  });

  it("builds the hash for a page", () => {
    expect(hashFor("overview")).toBe("#overview");
  });

  it("marks exactly one menu entry as current", () => {
    const state = navState(NAV_ITEMS, DEFAULT_PAGE);
    expect(state.filter((entry) => entry.current)).toEqual([{ id: "overview", current: true }]);
    const longer = navState([{ id: "a" }, { id: "b" }, { id: "c" }], "b");
    expect(longer.filter((entry) => entry.current).map((entry) => entry.id)).toEqual(["b"]);
  });
});
