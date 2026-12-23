import { describe, expect, it } from "vitest";
import {
  categoryCounts,
  filterWebsites,
  formatWebsiteDate,
  hostOf,
  safeHttpsUrl,
  websiteTone,
} from "../arsenal/public/js/websites-model.js";

describe("websites model", () => {
  it("maps link status to chip tone", () => {
    expect(websiteTone("Reachable")).toBe("ok");
    expect(websiteTone("Updated")).toBe("ok");
    expect(websiteTone("Sign-In Needed")).toBe("acc");
    expect(websiteTone("Timed Out")).toBe("warn");
    expect(websiteTone("Unreachable")).toBe("warn");
    expect(websiteTone("")).toBe("warn");
  });

  it("formats dates, hosts, and strict https URLs", () => {
    expect(formatWebsiteDate("2026-12-18")).toBe("Dec 18, 2026");
    expect(formatWebsiteDate("")).toBe("");
    expect(hostOf("https://www.levels.fyi/t/eng")).toBe("levels.fyi");
    expect(hostOf("not-a-url")).toBe("");
    expect(safeHttpsUrl("https://example.com")).toBe("https://example.com/");
    expect(safeHttpsUrl("http://example.com")).toBe("");
  });

  it("counts categories and filters by category + search query", () => {
    const rows = [
      {
        category: "Job Boards",
        name: "Levels.fyi",
        does: "Compensation bands",
        url: "https://www.levels.fyi/",
        notes: "Negotiation data",
        noteLinks: [],
        demo: "",
        status: "Reachable",
        checked: "2026-12-18",
      },
      {
        category: "Salary & Research",
        name: "BLS",
        does: "Wage percentiles",
        url: "https://www.bls.gov/oes/",
        notes: "Public baseline",
        noteLinks: [],
        demo: "",
        status: "Reachable",
        checked: "2026-12-18",
      },
    ];
    expect(categoryCounts(rows)).toEqual({ "Job Boards": 1, "Salary & Research": 1 });
    expect(filterWebsites(rows, "all", "")).toHaveLength(2);
    expect(filterWebsites(rows, "Job Boards", "")).toHaveLength(1);
    expect(filterWebsites(rows, "all", "wage").map((r) => r.name)).toEqual(["BLS"]);
    expect(filterWebsites(rows, "Job Boards", "wage")).toHaveLength(0);
  });
});
