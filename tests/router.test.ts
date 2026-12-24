import { describe, expect, it } from "vitest";
import { DEFAULT_PAGE, NAV_ITEMS, pageIds } from "../arsenal/public/js/nav.js";
import {
  hashFor,
  hashForApplication,
  isValidApplicationId,
  MAX_HASH_LENGTH,
  navState,
  pageFromHash,
  parseRoute,
} from "../arsenal/public/js/router.js";

describe("nav registry", () => {
  it("lists only the pages that exist: War Room, Applications, Interviews, Email Sweep, Job Leads, Ready to Send, Documents, Answers, Learn, Platforms, Websites, Targeting, Scans, Tools, Profile, and Settings", () => {
    expect(NAV_ITEMS.map((item) => [item.id, item.label])).toEqual([
      ["overview", "War Room"],
      ["applications", "Applications"],
      ["interviews", "Interviews"],
      ["mail", "Email Sweep"],
      ["leads", "Job Leads"],
      ["ready", "Ready to Send"],
      ["documents", "Documents"],
      ["answers", "Answers"],
      ["learn", "Learn"],
      ["platforms", "Platforms"],
      ["websites", "Websites"],
      ["targeting", "Targeting"],
      ["scans", "Scans"],
      ["tools", "Tools"],
      ["profile", "Profile"],
      ["settings", "Settings"],
    ]);
    expect(pageIds()).toEqual([
      "overview",
      "applications",
      "interviews",
      "mail",
      "leads",
      "ready",
      "documents",
      "answers",
      "learn",
      "platforms",
      "websites",
      "targeting",
      "scans",
      "tools",
      "profile",
      "settings",
    ]);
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
    ["#applications", "applications"],
    ["applications", "applications"],
    ["#interviews", "interviews"],
    ["interviews", "interviews"],
    ["#leads", "leads"],
    ["leads", "leads"],
    ["#ready", "ready"],
    ["ready", "ready"],
    ["#profile", "profile"],
    ["profile", "profile"],
    ["#settings", "settings"],
    ["settings", "settings"],
    ["", "overview"],
    ["#", "overview"],
    ["#does-not-exist", "overview"],
    ["#Overview", "overview"],
    ["#Applications", "overview"],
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

  it("builds hashes for pages and applications", () => {
    expect(hashFor("overview")).toBe("#overview");
    expect(hashFor("applications")).toBe("#applications");
    expect(hashFor("interviews")).toBe("#interviews");
    expect(hashFor("profile")).toBe("#profile");
    expect(hashFor("settings")).toBe("#settings");
    expect(hashForApplication("3")).toBe("#applications/3");
  });

  it("validates application ids matching the API contract", () => {
    expect(isValidApplicationId("1")).toBe(true);
    expect(isValidApplicationId("9999999999999999")).toBe(true);
    expect(isValidApplicationId("3~abcdef012345")).toBe(true);
    expect(isValidApplicationId("3~abcdef012345~2")).toBe(true);
    expect(isValidApplicationId("0")).toBe(false);
    expect(isValidApplicationId("-1")).toBe(false);
    expect(isValidApplicationId("abc")).toBe(false);
    expect(isValidApplicationId("3/extra")).toBe(false);
    expect(isValidApplicationId("")).toBe(false);
  });

  it("parses #applications and #applications/<id> routes cleanly", () => {
    expect(parseRoute("#applications", known, DEFAULT_PAGE)).toEqual({
      page: "applications",
      detailId: null,
      invalidDetail: false,
      profileTab: null,
      leadsTab: null,
      mailTab: null,
      hash: "#applications",
    });
    expect(parseRoute("#applications/", known, DEFAULT_PAGE)).toEqual({
      page: "applications",
      detailId: null,
      invalidDetail: false,
      profileTab: null,
      leadsTab: null,
      mailTab: null,
      hash: "#applications",
    });
    expect(parseRoute("#applications/3", known, DEFAULT_PAGE)).toEqual({
      page: "applications",
      detailId: "3",
      invalidDetail: false,
      profileTab: null,
      leadsTab: null,
      mailTab: null,
      hash: "#applications/3",
    });
    expect(parseRoute("#applications/3~abcdef012345", known, DEFAULT_PAGE)).toEqual({
      page: "applications",
      detailId: "3~abcdef012345",
      invalidDetail: false,
      profileTab: null,
      leadsTab: null,
      mailTab: null,
      hash: "#applications/3~abcdef012345",
    });
    expect(parseRoute("#applications/not-a-number", known, DEFAULT_PAGE)).toEqual({
      page: "applications",
      detailId: "not-a-number",
      invalidDetail: true,
      profileTab: null,
      leadsTab: null,
      mailTab: null,
      hash: "#applications/not-a-number",
    });
    expect(parseRoute("#applications/0", known, DEFAULT_PAGE)).toEqual({
      page: "applications",
      detailId: "0",
      invalidDetail: true,
      profileTab: null,
      leadsTab: null,
      mailTab: null,
      hash: "#applications/0",
    });
    expect(parseRoute("#applications/1/nested", known, DEFAULT_PAGE)).toEqual({
      page: "overview",
      detailId: null,
      invalidDetail: false,
      profileTab: null,
      leadsTab: null,
      mailTab: null,
      hash: "#overview",
    });
    expect(parseRoute("#overview/3", known, DEFAULT_PAGE)).toEqual({
      page: "overview",
      detailId: null,
      invalidDetail: false,
      profileTab: null,
      leadsTab: null,
      mailTab: null,
      hash: "#overview",
    });
    expect(parseRoute(`#applications/${"1".repeat(MAX_HASH_LENGTH)}`, known, DEFAULT_PAGE)).toEqual(
      {
        page: "overview",
        detailId: null,
        invalidDetail: false,
        profileTab: null,
        leadsTab: null,
        mailTab: null,
        hash: "#overview",
      },
    );
  });

  it("parses #profile and #profile/<tab> routes cleanly", () => {
    expect(parseRoute("#profile", known, DEFAULT_PAGE)).toEqual({
      page: "profile",
      detailId: null,
      invalidDetail: false,
      profileTab: "summary",
      leadsTab: null,
      mailTab: null,
      hash: "#profile",
    });
    expect(parseRoute("#profile/summary", known, DEFAULT_PAGE)).toEqual({
      page: "profile",
      detailId: null,
      invalidDetail: false,
      profileTab: "summary",
      leadsTab: null,
      mailTab: null,
      hash: "#profile",
    });
    expect(parseRoute("#profile/cv", known, DEFAULT_PAGE)).toEqual({
      page: "profile",
      detailId: null,
      invalidDetail: false,
      profileTab: "cv",
      leadsTab: null,
      mailTab: null,
      hash: "#profile/cv",
    });
    expect(parseRoute("#profile/narrative", known, DEFAULT_PAGE)).toEqual({
      page: "profile",
      detailId: null,
      invalidDetail: false,
      profileTab: "narrative",
      leadsTab: null,
      mailTab: null,
      hash: "#profile/narrative",
    });
    expect(parseRoute("#profile/brief", known, DEFAULT_PAGE)).toEqual({
      page: "profile",
      detailId: null,
      invalidDetail: false,
      profileTab: "brief",
      leadsTab: null,
      mailTab: null,
      hash: "#profile/brief",
    });
    expect(parseRoute("#profile/unknown", known, DEFAULT_PAGE)).toEqual({
      page: "profile",
      detailId: null,
      invalidDetail: false,
      profileTab: "summary",
      leadsTab: null,
      mailTab: null,
      hash: "#profile",
    });
  });

  it("marks exactly one menu entry as current", () => {
    const overview = navState(NAV_ITEMS, "overview");
    expect(overview.filter((entry) => entry.current)).toEqual([{ id: "overview", current: true }]);
    const apps = navState(NAV_ITEMS, "applications");
    expect(apps.filter((entry) => entry.current)).toEqual([{ id: "applications", current: true }]);
    const settings = navState(NAV_ITEMS, "settings");
    expect(settings.filter((entry) => entry.current)).toEqual([{ id: "settings", current: true }]);
    const longer = navState([{ id: "a" }, { id: "b" }, { id: "c" }], "b");
    expect(longer.filter((entry) => entry.current).map((entry) => entry.id)).toEqual(["b"]);
  });
  it("parses #mail and #mail/<tab> routes cleanly", () => {
    expect(parseRoute("#mail", known, DEFAULT_PAGE)).toEqual({
      page: "mail",
      detailId: null,
      invalidDetail: false,
      profileTab: null,
      leadsTab: null,
      mailTab: "action",
      hash: "#mail",
    });
    expect(parseRoute("#mail/replies", known, DEFAULT_PAGE)).toEqual({
      page: "mail",
      detailId: null,
      invalidDetail: false,
      profileTab: null,
      leadsTab: null,
      mailTab: "replies",
      hash: "#mail/replies",
    });
    expect(parseRoute("#mail/confirm", known, DEFAULT_PAGE)).toEqual({
      page: "mail",
      detailId: null,
      invalidDetail: false,
      profileTab: null,
      leadsTab: null,
      mailTab: "confirm",
      hash: "#mail/confirm",
    });
    expect(parseRoute("#mail/unknown", known, DEFAULT_PAGE)).toEqual({
      page: "mail",
      detailId: null,
      invalidDetail: false,
      profileTab: null,
      leadsTab: null,
      mailTab: "action",
      hash: "#mail",
    });
  });
});
