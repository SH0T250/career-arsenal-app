import { describe, expect, it } from "vitest";
import {
  defaultOpenTopicId,
  filterAwesomeLists,
  filterCerts,
  formatShortDate,
  formatTime12,
  safeExternalHref,
} from "../arsenal/public/js/learn-model.js";

describe("learn-model helpers", () => {
  it("formats 24-hour study times into 12-hour labels", () => {
    expect(formatTime12("00:00")).toBe("12 AM");
    expect(formatTime12("08:30")).toBe("8:30 AM");
    expect(formatTime12("12:00")).toBe("12 PM");
    expect(formatTime12("19:30")).toBe("7:30 PM");
    expect(formatTime12("21:00")).toBe("9 PM");
  });

  it("formats ISO dates into short labels", () => {
    expect(formatShortDate("2026-12-05")).toBe("Dec 5");
    expect(formatShortDate("2026-01-19T12:00:00Z")).toBe("Jan 19");
    expect(formatShortDate(null)).toBe("");
    expect(formatShortDate("not-a-date")).toBe("");
  });

  it("filters certifications by all, free, and proctored", () => {
    const certs = [
      {
        id: "a",
        name: "A",
        issuer: "",
        kind: "free",
        cost: "Free",
        format: "",
        fit: "",
        plan: "",
        url: "",
        status: "" as const,
        statusAt: null,
      },
      {
        id: "b",
        name: "B",
        issuer: "",
        kind: "course" as const,
        cost: "$20",
        format: "",
        fit: "",
        plan: "",
        url: "",
        status: "" as const,
        statusAt: null,
      },
      {
        id: "c",
        name: "C",
        issuer: "",
        kind: "proctored",
        cost: "$150",
        format: "",
        fit: "",
        plan: "",
        url: "",
        status: "" as const,
        statusAt: null,
      },
    ];
    expect(filterCerts(certs, "all").map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(filterCerts(certs, "free").map((c) => c.id)).toEqual(["a", "b"]);
    expect(filterCerts(certs, "proctored").map((c) => c.id)).toEqual(["c"]);
  });

  it("filters awesome lists by default sections when empty and all words when searching", () => {
    const lists = [
      {
        section: "Learn",
        name: "Free Courses",
        url: "https://example.com/1",
        desc: "Computer science",
      },
      { section: "Business", name: "Analytics", url: "https://example.com/2", desc: "BI tools" },
      {
        section: "Platforms",
        name: "Node.js",
        url: "https://example.com/3",
        desc: "JavaScript runtime",
      },
    ];
    const def = filterAwesomeLists(lists, "");
    expect(def.isFiltered).toBe(false);
    expect(def.shown.map((x) => x.name)).toEqual(["Free Courses", "Analytics"]);

    const search = filterAwesomeLists(lists, "node runtime");
    expect(search.isFiltered).toBe(true);
    expect(search.shown.map((x) => x.name)).toEqual(["Node.js"]);
  });

  it("picks the first incomplete topic as default open and validates external https URLs", () => {
    const topics = [
      {
        id: "done-one",
        name: "Done",
        why: "",
        addedAt: "2026-12-01",
        steps: [
          {
            id: "s1",
            title: "x",
            url: "",
            kind: "course" as const,
            done: "2026-12-01",
          },
        ],
        doneCount: 1,
      },
      {
        id: "active-one",
        name: "Active",
        why: "",
        addedAt: "2026-12-02",
        steps: [{ id: "s1", title: "y", url: "", kind: "course" as const, done: null }],
        doneCount: 0,
      },
    ];
    expect(defaultOpenTopicId(topics)).toBe("active-one");
    expect(defaultOpenTopicId([])).toBe("");
    expect(safeExternalHref("https://example.com")).toBe("https://example.com/");
    expect(safeExternalHref("javascript:alert(1)")).toBe("");
  });
});
