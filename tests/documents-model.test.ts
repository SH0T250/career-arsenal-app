import { describe, expect, it } from "vitest";
import {
  compactFiles,
  countDocumentsByFilter,
  DOC_PAGE_SIZE,
  filterAndSortDocuments,
  formatMoreLabel,
  formatPartialSyncMessage,
  formatShortDate,
  safeExternalUrl,
  stageClassFor,
  type DocEntry,
} from "../arsenal/public/js/documents-model.js";

function sampleEntry(overrides: Partial<DocEntry> = {}): DocEntry {
  return {
    id: "1",
    num: 1,
    company: "Northwind Labs",
    role: "Platform Engineer",
    status: "Applied",
    statusId: "applied",
    activityDate: "2026-11-03",
    url: "https://example.com/jobs/1",
    folder: "Northwind Labs",
    rel: "Northwind Labs",
    staged: false,
    hasPrep: false,
    files: [
      {
        name: "001-cv.pdf",
        rel: "Northwind Labs/001-cv.pdf",
        kind: "cv",
        label: "Tailored resume",
        url: "/packet?f=Northwind%20Labs%2F001-cv.pdf",
      },
      {
        name: "001-payload.json",
        rel: "Northwind Labs/001-payload.json",
        kind: "data",
        label: "Cover letter data",
        url: "/packet?f=Northwind%20Labs%2F001-payload.json",
      },
    ],
    ...overrides,
  };
}

describe("documents-model pure helpers", () => {
  const entries: DocEntry[] = [
    sampleEntry({
      id: "1",
      num: 1,
      company: "Northwind Labs",
      role: "Platform Engineer",
      activityDate: "2026-11-03",
      staged: false,
      hasPrep: false,
    }),
    sampleEntry({
      id: "2",
      num: 2,
      company: "Paper Lantern Studio",
      role: "Product Analyst",
      status: "Interview",
      statusId: "interview",
      activityDate: "2026-11-09",
      staged: false,
      hasPrep: true,
    }),
    sampleEntry({
      id: "3",
      num: 3,
      company: "Blue Heron Analytics",
      role: "Data Engineer",
      status: "Evaluated",
      statusId: "evaluated",
      activityDate: "2026-11-12",
      staged: true,
      hasPrep: false,
    }),
  ];

  it("counts all, applied, staged, and prep entries", () => {
    expect(countDocumentsByFilter(entries)).toEqual({
      all: 3,
      applied: 2,
      staged: 1,
      prep: 1,
    });
  });

  it("filters by chip and search query and sorts by recent or company", () => {
    expect(
      filterAndSortDocuments(entries, { show: "all", sort: "recent", query: "" }).map((e) => e.num),
    ).toEqual([3, 2, 1]);

    expect(
      filterAndSortDocuments(entries, { show: "all", sort: "company", query: "" }).map(
        (e) => e.company,
      ),
    ).toEqual(["Blue Heron Analytics", "Northwind Labs", "Paper Lantern Studio"]);

    expect(
      filterAndSortDocuments(entries, { show: "applied", sort: "recent", query: "" }).map(
        (e) => e.num,
      ),
    ).toEqual([2, 1]);

    expect(
      filterAndSortDocuments(entries, { show: "staged", sort: "recent", query: "" }).map(
        (e) => e.num,
      ),
    ).toEqual([3]);

    expect(
      filterAndSortDocuments(entries, { show: "prep", sort: "recent", query: "" }).map(
        (e) => e.num,
      ),
    ).toEqual([2]);

    expect(
      filterAndSortDocuments(entries, { show: "all", sort: "recent", query: "analyst" }).map(
        (e) => e.num,
      ),
    ).toEqual([2]);
  });

  it("hides raw payload JSON files in compact card view", () => {
    const visible = compactFiles(entries[0]!.files);
    expect(visible.map((f) => f.kind)).toEqual(["cv"]);
  });

  it("formats short dates, stage classes, pagination labels, and safe external URLs", () => {
    expect(formatShortDate("2026-11-03")).toBe("Nov 3");
    expect(formatShortDate("")).toBe("No date");
    expect(stageClassFor("Applied", "applied")).toBe("st-applied");
    expect(stageClassFor("Interview", "interview")).toBe("st-interview");
    expect(stageClassFor("Evaluated", "evaluated")).toBe("st-evaluated");
    expect(stageClassFor("Rejected", "rejected")).toBe("st-rejected");
    expect(formatMoreLabel(45, DOC_PAGE_SIZE)).toBe("Show 15 more of 15");
    expect(formatMoreLabel(80, DOC_PAGE_SIZE)).toBe("Show 30 more of 50");
    expect(safeExternalUrl("https://example.com/job/1")).toBe("https://example.com/job/1");
    expect(safeExternalUrl("javascript:alert(1)")).toBe("");
    expect(safeExternalUrl("file:///etc/passwd")).toBe("");
  });

  it("formats partial-sync (HTTP 207) error details including CONFLICT filenames", () => {
    expect(
      formatPartialSyncMessage(
        ["promote -> Acme/010-acme-2026-11-03.md"],
        [
          "CONFLICT skipping promote for Acme/011-acme-2026-11-04.md: destination has different content",
        ],
      ),
    ).toBe(
      "Synced 1 update with 1 issue: CONFLICT skipping promote for Acme/011-acme-2026-11-04.md: destination has different content",
    );

    expect(
      formatPartialSyncMessage([], ["CONFLICT a.pdf", "CONFLICT b.pdf", "CONFLICT c.pdf"]),
    ).toBe("Sync finished with 3 issues: CONFLICT a.pdf; CONFLICT b.pdf (+1 more)");
  });
});
