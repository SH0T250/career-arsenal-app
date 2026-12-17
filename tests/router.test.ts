import { describe, expect, it } from "vitest";
import { DEFAULT_PAGE, NAV_ITEMS, pageIds } from "../arsenal/public/js/nav.js";
import { hashFor, MAX_HASH_LENGTH, navState, pageFromHash } from "../arsenal/public/js/router.js";

describe("nav registry", () => {
  it("lists only the pages that exist: Overview and Settings", () => {
    expect(NAV_ITEMS.map((item) => [item.id, item.label])).toEqual([
      ["overview", "Overview"],
      ["settings", "Settings"],
    ]);
    expect(pageIds()).toEqual(["overview", "settings"]);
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
    ["#settings", "settings"],
    ["settings", "settings"],
    ["", "overview"],
    ["#", "overview"],
    ["#does-not-exist", "overview"],
    ["#Overview", "overview"],
    ["#Settings", "overview"],
    ["#overview/extra", "overview"],
    ["#settings/extra", "overview"],
    ["#__proto__", "overview"],
    ["#constructor", "overview"],
    ["#<img src=x>", "overview"],
  ])("routes %j to %s", (hash, page) => {
    expect(pageFromHash(hash, known, DEFAULT_PAGE)).toBe(page);
  });

  it("applies the length cap at exactly 64 characters of hash, # included", () => {
    expect(MAX_HASH_LENGTH).toBe(64);
    const atCap = "a".repeat(MAX_HASH_LENGTH - 1);
    const overCap = "a".repeat(MAX_HASH_LENGTH);
    const pages = ["home", atCap, overCap];
    expect(`#${atCap}`).toHaveLength(64);
    expect(`#${overCap}`).toHaveLength(65);
    // Both ids are in the list. Only the 64-character hash may match, so only the length cap stops the other.
    expect(pageFromHash(`#${atCap}`, pages, "home")).toBe(atCap);
    expect(pageFromHash(`#${overCap}`, pages, "home")).toBe("home");
    // Without the #, the hash is its own length.
    expect(pageFromHash(overCap, pages, "home")).toBe(overCap);
    expect(pageFromHash(`x${overCap}`, pages, "home")).toBe("home");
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
    expect(hashFor("settings")).toBe("#settings");
  });

  it("marks exactly one menu entry as current", () => {
    const overview = navState(NAV_ITEMS, "overview");
    expect(overview.filter((entry) => entry.current)).toEqual([{ id: "overview", current: true }]);
    const settings = navState(NAV_ITEMS, "settings");
    expect(settings.filter((entry) => entry.current)).toEqual([{ id: "settings", current: true }]);
    const longer = navState([{ id: "a" }, { id: "b" }, { id: "c" }], "b");
    expect(longer.filter((entry) => entry.current).map((entry) => entry.id)).toEqual(["b"]);
  });
});
