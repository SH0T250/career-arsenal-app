import { describe, expect, it } from "vitest";
import { matchesRegionTerms as serverMatchesRegionTerms } from "../arsenal/src/leads/store.ts";
import {
  classifySourceKind,
  filterMessages,
  filterOnsite,
  filterPostings,
  formatLeadDate,
  hashForLeadTab,
  isValidLeadTab,
  matchesRegionTerms,
  onsiteTabLabel,
  parseRegionTerms,
  safeExternalUrl,
  type JobLeadRecord,
} from "../arsenal/public/js/leads-model.js";

function makeLead(overrides: Partial<JobLeadRecord> = {}): JobLeadRecord {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    version: 1,
    kind: "posting",
    company: "Northwind Grid",
    role: "Implementation Manager",
    location: "Remote (US)",
    region: "",
    source: "Company site",
    url: "https://northwind.example/jobs/1",
    status: "new",
    lane: "career_track",
    remoteOk: true,
    unread: false,
    inmail: false,
    senderName: "",
    messagePreview: "",
    postedDate: "2026-12-18",
    notes: "",
    createdAt: "2026-12-18T12:00:00.000Z",
    updatedAt: "2026-12-18T12:00:00.000Z",
    ...overrides,
  };
}

describe("leads-model", () => {
  it("validates tab ids and builds canonical hashes", () => {
    expect(isValidLeadTab("postings")).toBe(true);
    expect(isValidLeadTab("messages")).toBe(true);
    expect(isValidLeadTab("onsite")).toBe(true);
    expect(isValidLeadTab("other")).toBe(false);
    expect(hashForLeadTab("postings")).toBe("#leads");
    expect(hashForLeadTab("messages")).toBe("#leads/messages");
    expect(hashForLeadTab("onsite")).toBe("#leads/onsite");
  });

  it("parses and deduplicates region terms", () => {
    expect(parseRegionTerms("CO, Colorado; Denver, co,  Boulder ")).toEqual([
      "CO",
      "Colorado",
      "Denver",
      "Boulder",
    ]);
    expect(parseRegionTerms("   , ; ")).toEqual([]);
  });

  it("matches configurable region terms without false positives on two-letter codes", () => {
    expect(matchesRegionTerms("Seattle, WA", "", [])).toBe(true);
    expect(matchesRegionTerms("Denver, CO", "", ["CO", "Colorado"])).toBe(true);
    expect(matchesRegionTerms("Boulder, co", "", ["CO"])).toBe(true);
    expect(matchesRegionTerms("Portland, OR", "", ["OR"])).toBe(true);
    // "or" inside ordinary words or lowercase standalone must not match state code OR.
    expect(matchesRegionTerms("Remote or Hybrid", "", ["OR"])).toBe(false);
    expect(matchesRegionTerms("Coordinator in Boston, MA", "", ["IN", "OR"])).toBe(false);
    // Multi-part locations separated by middle dot or semicolon match if any part matches.
    expect(matchesRegionTerms("Chicago, IL · Denver, CO", "", ["Denver"])).toBe(true);
    expect(matchesRegionTerms("Remote", "Front Range", ["Front Range"])).toBe(true);

    // Regression cases from code review: punctuation delimiters, comma+word false positives, dedicated region tag.
    const parityCases: [string, string, string[], boolean][] = [
      ["Remote, or hybrid", "", ["OR"], false],
      ["Portland OR.", "", ["OR"], true],
      ["Seattle, WA.", "", ["WA"], true],
      ["Dallas-TX", "", ["TX"], true],
      ["", "or", ["OR"], true],
      ["Bend, or 97701", "", ["OR"], true],
      ["Remote OR hybrid", "", ["OR"], false],
      ["Seattle, WA!", "", ["WA"], true],
      // Round-3 review: valid state codes followed by lowercase words must keep matching.
      ["Seattle, WA metro area", "", ["WA"], true],
      ["Seattle WA, hybrid", "", ["WA"], true],
      ["Salem OR, remote ok", "", ["OR"], true],
      ["Seattle WA metro", "", ["WA"], true],
      ["Bend, OR area", "", ["OR"], true],
      ["Seattle WA hybrid", "", ["WA"], true],
      ["Denver CO remote", "", ["CO"], true],
      ["Remote, OR hybrid", "", ["OR"], false],
      ["Hybrid, OR remote", "", ["OR"], false],
      ["Work from home OR hybrid", "", ["OR"], false],
      ["Sweet Home, OR area", "", ["OR"], true],
      ["Mountain Home ID metro", "", ["ID"], true],
      ["Remote, WA only", "", ["WA"], true],
      ["Remote, OR area", "", ["OR"], true],
      ["WA residents only", "", ["WA"], true],
      ["Hybrid WA only", "", ["WA"], true],
      ["WA hybrid", "", ["WA"], true],
      ["Remote, OR in office", "", ["OR"], false],
      ["Hybrid, OR fully remote", "", ["OR"], false],
      ["Hybrid OR remote", "", ["OR"], false],
    ];
    for (const [loc, reg, terms, expected] of parityCases) {
      expect(matchesRegionTerms(loc, reg, terms), `client: ${loc} / ${reg}`).toBe(expected);
      expect(serverMatchesRegionTerms(loc, reg, terms), `server: ${loc} / ${reg}`).toBe(expected);
    }
  });

  it("accepts only HTTPS URLs without embedded credentials", () => {
    expect(safeExternalUrl("https://northwind.example/jobs/1")).toBe(
      "https://northwind.example/jobs/1",
    );
    expect(safeExternalUrl("http://northwind.example/jobs/1")).toBeNull();
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("https://user:pass@example.com/jobs/1")).toBeNull();
    expect(safeExternalUrl("")).toBeNull();
    expect(safeExternalUrl(null)).toBeNull();
  });

  it("classifies source kinds across company sites, job boards, and other", () => {
    expect(classifySourceKind("Greenhouse", null)).toBe("company");
    expect(classifySourceKind("Indeed", null)).toBe("boards");
    expect(classifySourceKind("", "https://www.linkedin.com/jobs/view/123")).toBe("boards");
    expect(classifySourceKind("", "https://jobs.lever.co/northwind/1")).toBe("company");
    expect(classifySourceKind("Local flyer", null)).toBe("other");
  });

  it("filters and sorts postings by lane, remote, dismissed, query, and sort mode", () => {
    const leads = [
      makeLead({
        id: "1",
        company: "Zeta",
        lane: "career_track",
        remoteOk: true,
        status: "new",
        postedDate: "2026-12-20",
      }),
      makeLead({
        id: "2",
        company: "Alpha",
        lane: "off_target",
        remoteOk: false,
        status: "saved",
        postedDate: "2026-12-19",
      }),
      makeLead({
        id: "3",
        company: "Beta",
        lane: "unsorted",
        remoteOk: true,
        status: "dismissed",
        postedDate: "2026-12-21",
      }),
      makeLead({ id: "4", kind: "onsite", company: "Onsite Co" }),
    ];

    const byNewest = filterPostings(leads, {
      lanes: new Set(["career_track", "off_target", "unsorted"]),
      remoteOnly: false,
      showDismissed: false,
      query: "",
      sort: "newest",
    });
    expect(byNewest.map((l) => l.id)).toEqual(["1", "2"]);

    const remoteOnly = filterPostings(leads, {
      lanes: new Set(["career_track", "off_target", "unsorted"]),
      remoteOnly: true,
      showDismissed: true,
      query: "",
      sort: "company",
    });
    expect(remoteOnly.map((l) => l.company)).toEqual(["Beta", "Zeta"]);

    const byStatus = filterPostings(leads, {
      lanes: new Set(["career_track", "off_target"]),
      remoteOnly: false,
      showDismissed: false,
      query: "",
      sort: "status",
    });
    expect(byStatus.map((l) => l.status)).toEqual(["saved", "new"]);
  });

  it("filters LinkedIn messages by all, unread, inmail, and search", () => {
    const leads = [
      makeLead({
        id: "m1",
        kind: "linkedin_message",
        senderName: "Jordan Lee",
        unread: true,
        inmail: false,
      }),
      makeLead({
        id: "m2",
        kind: "linkedin_message",
        senderName: "Morgan Kim",
        unread: false,
        inmail: true,
      }),
      makeLead({
        id: "m3",
        kind: "linkedin_message",
        senderName: "Dismissed",
        unread: true,
        status: "dismissed",
      }),
    ];
    expect(
      filterMessages(leads, { filter: "all", showDismissed: false, query: "" }).map((l) => l.id),
    ).toEqual(["m1", "m2"]);
    expect(
      filterMessages(leads, { filter: "unread", showDismissed: false, query: "" }).map((l) => l.id),
    ).toEqual(["m1"]);
    expect(
      filterMessages(leads, { filter: "inmail", showDismissed: false, query: "" }).map((l) => l.id),
    ).toEqual(["m2"]);
    expect(
      filterMessages(leads, { filter: "all", showDismissed: false, query: "jordan" }).map(
        (l) => l.id,
      ),
    ).toEqual(["m1"]);
  });

  it("filters on-site leads by region terms and source kind", () => {
    const leads = [
      makeLead({ id: "o1", kind: "onsite", location: "Denver, CO", source: "Company site" }),
      makeLead({ id: "o2", kind: "onsite", location: "Seattle, WA", source: "Indeed" }),
      makeLead({ id: "o3", kind: "onsite", location: "Boulder, CO", source: "LinkedIn" }),
    ];
    const inColorado = filterOnsite(
      leads,
      { sourceFilter: "all", regionOnly: true, showDismissed: false, query: "" },
      ["CO", "Colorado"],
    );
    expect(inColorado.map((l) => l.id)).toEqual(["o1", "o3"]);

    const boardsInColorado = filterOnsite(
      leads,
      { sourceFilter: "boards", regionOnly: true, showDismissed: false, query: "" },
      ["CO", "Colorado"],
    );
    expect(boardsInColorado.map((l) => l.id)).toEqual(["o3"]);
  });

  it("formats dates and builds onsite tab label", () => {
    expect(formatLeadDate("2026-12-21", 2026)).toBe("Dec 21");
    expect(formatLeadDate("2025-07-04", 2026)).toBe("Jul 4, 2025");
    expect(formatLeadDate(null)).toBe("");
    expect(
      onsiteTabLabel({
        version: 1,
        label: "Colorado",
        terms: "CO",
        parsedTerms: ["CO"],
        updatedAt: null,
      }),
    ).toBe("On-site (Colorado)");
    expect(
      onsiteTabLabel({ version: 0, label: "", terms: "", parsedTerms: [], updatedAt: null }),
    ).toBe("On-site");
  });
});
