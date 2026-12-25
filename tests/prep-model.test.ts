import { describe, expect, it } from "vitest";
import {
  formatChecklistProgress,
  formatPrepTimestamp,
  headingAnchor,
  parseInlineTokens,
  parseMarkdownBlocks,
  parsePrepDetailResponse,
  parsePrepSummaryMap,
  prepDownloadUrl,
  prepReaderUrl,
  safeExternalHref,
} from "../arsenal/public/js/prep-model.js";

describe("prep-model", () => {
  it("builds safe URLs and validates external hrefs", () => {
    expect(prepReaderUrl("42~abc")).toBe("/prep?id=42~abc");
    expect(prepDownloadUrl("42")).toBe("/api/prep/download?applicationId=42");
    expect(safeExternalHref("https://example.com/path")).toBe("https://example.com/path");
    expect(safeExternalHref("javascript:alert(1)")).toBeNull();
    expect(safeExternalHref("http://example.com/a\nb")).toBeNull();
  });

  it("formats checklist progress and timestamps cleanly", () => {
    expect(formatChecklistProgress(2, 6)).toBe("2/6 prep checks");
    expect(formatChecklistProgress(10, 6)).toBe("6/6 prep checks");
    expect(formatChecklistProgress(0, 0)).toBe("No checklist items");
    expect(formatPrepTimestamp(null)).toBe("Saved on disk");
    expect(formatPrepTimestamp("2026-12-24T15:30:00.000Z")).toContain("Dec 24");
  });

  it("parses valid and malformed API payloads safely", () => {
    expect(parsePrepSummaryMap(null)).toEqual({});
    expect(parsePrepDetailResponse({ pack: {} })).toBeNull();

    const map = parsePrepSummaryMap({
      byApplicationId: {
        "42": {
          applicationId: "42",
          slug: "acme-eng",
          company: "Acme",
          role: "Engineer",
          fileRel: "interview-prep/acme-eng.md",
          ready: true,
          builtAt: "2026-12-24T10:00:00.000Z",
          updatedAt: "2026-12-24T10:00:00.000Z",
          checklistDone: 3,
          checklistTotal: 6,
          sources: ["Application tracker"],
          version: 2,
        },
      },
    });
    expect(map["42"]?.checklistDone).toBe(3);
  });

  it("parses inline tokens and markdown blocks with safe links and deduplicated heading ids", () => {
    const tokens = parseInlineTokens(
      "Use **STAR**, `sqlite3`, [Safe](https://example.com), and [Bad](javascript:alert(1))",
    );
    expect(tokens.some((t) => t.type === "strong" && t.text === "STAR")).toBe(true);
    expect(tokens.some((t) => t.type === "code" && t.text === "sqlite3")).toBe(true);
    expect(tokens.some((t) => t.type === "link" && t.href === "https://example.com/")).toBe(true);
    expect(tokens.some((t) => t.type === "link" && t.text === "Bad")).toBe(false);

    const blocks = parseMarkdownBlocks(
      [
        "# Pack",
        "## Overview",
        "| Col | Val |",
        "| --- | --- |",
        "| A | B |",
        "- [x] Done item",
        "- [ ] Open item",
        "> Quote line",
        "## Overview",
      ].join("\n"),
    );
    const headings = blocks.filter((b) => b.type === "heading");
    expect(headings.map((h) => h.id)).toEqual(["", "overview", "overview-2"]);
    expect(blocks.some((b) => b.type === "table")).toBe(true);
    expect(blocks.some((b) => b.type === "list")).toBe(true);
    expect(blocks.some((b) => b.type === "blockquote")).toBe(true);
    expect(headingAnchor("1. Role & Logistics")).toBe("1-role-logistics");
  });

  it("hides multiline HTML comments, reads fences indented under lists, and keeps escaped pipes in table cells", () => {
    const blocks = parseMarkdownBlocks(
      [
        "Intro",
        "",
        "<!--",
        "## Hidden heading",
        "secret",
        "-->",
        "",
        "After",
        "",
        "1. Step",
        "",
        "    ```",
        "## Heading inside",
        "    ```",
        "",
        "## After fence",
        "",
        "| A | B |",
        "| --- | --- |",
        "| x \\| y | z |",
        "",
      ].join("\n"),
    ) as Array<Record<string, unknown>>;
    expect(blocks.some((b) => b.type === "heading" && b.text === "Hidden heading")).toBe(false);
    expect(JSON.stringify(blocks)).not.toContain("secret");
    expect(blocks.some((b) => b.type === "paragraph" && JSON.stringify(b).includes("After"))).toBe(
      true,
    );
    const code = blocks.find((b) => b.type === "codeblock");
    expect(String(code?.text)).toContain("## Heading inside");
    const table = blocks.find((b) => b.type === "table");
    expect(table?.rows).toEqual([["x | y", "z"]]);
  });

  it("keeps text after a closed HTML comment and later headings after a list", () => {
    const blocks = parseMarkdownBlocks(
      [
        "<!-- hidden --> Visible tail",
        "",
        "1. Step",
        "",
        "## After list",
        "",
        "    ```",
        "not code",
        "",
        "## Later heading",
      ].join("\n"),
    ) as Array<Record<string, unknown>>;
    expect(JSON.stringify(blocks)).toContain("Visible tail");
    expect(blocks.some((b) => b.type === "heading" && b.text === "Later heading")).toBe(true);
  });

  it("keeps an escaped pipe that ends a table row", () => {
    const blocks = parseMarkdownBlocks(
      ["| A | B |", "| --- | --- |", "| x | y \\|"].join("\n"),
    ) as Array<Record<string, unknown>>;
    const table = blocks.find((b) => b.type === "table");
    expect(table?.rows).toEqual([["x", "y |"]]);
  });
  it("splits a table cell separator that follows an even run of backslashes", () => {
    const blocks = parseMarkdownBlocks(
      ["| A | B |", "| --- | --- |", "| x \\\\| y |"].join("\n"),
    ) as Array<Record<string, unknown>>;
    const table = blocks.find((b) => b.type === "table");
    expect(table?.rows).toEqual([["x \\\\", "y"]]);
  });
});

describe("prep reader list context", () => {
  it("ends list context at a horizontal rule so a later indented fence line is not code", () => {
    const blocks = parseMarkdownBlocks(
      ["- item", "", "---", "", "    ```", "## After", "    ```"].join("\n"),
    ) as Array<Record<string, unknown>>;
    expect(blocks.some((block) => block.type === "heading" && block.text === "After")).toBe(true);
    expect(blocks.some((block) => block.type === "codeblock")).toBe(false);
  });

  it("keeps a heading after a top-level fence that contains a list-like line and an indented delimiter", () => {
    const blocks = parseMarkdownBlocks(
      ["- [ ] old", "```", "- item", "    ```", "more", "```", "", "## Appendix"].join("\n"),
    ) as Array<Record<string, unknown>>;
    expect(blocks.some((block) => block.type === "heading" && block.text === "Appendix")).toBe(
      true,
    );
  });

  it("closes a fence opened under a list item with a closer indented up to 3 spaces more", () => {
    const blocks = parseMarkdownBlocks(
      ["- item", "  ```", "  code", "    ```", "", "## H"].join("\n"),
    ) as Array<Record<string, unknown>>;
    expect(blocks.some((block) => block.type === "heading" && block.text === "H")).toBe(true);
  });

  it("ends list context at an indented horizontal rule", () => {
    const blocks = parseMarkdownBlocks(
      ["- item", "", " ---", "", "    ```", "## After", "    ```"].join("\n"),
    ) as Array<Record<string, unknown>>;
    expect(blocks.some((block) => block.type === "heading" && block.text === "After")).toBe(true);
  });
});

describe("prep reader comments", () => {
  it("shows sections after an excerpt that closes an HTML comment left open by truncation", () => {
    const blocks = parseMarkdownBlocks(
      [
        "## 4. Job description snapshot",
        "",
        "<!-- internal note",
        "filler",
        "-->",
        "",
        "*(Excerpt truncated for quick reading.)*",
        "",
        "## 5. Story bank and saved answers",
      ].join("\n"),
    ) as Array<Record<string, unknown>>;
    expect(
      blocks.some(
        (block) => block.type === "heading" && block.text === "5. Story bank and saved answers",
      ),
    ).toBe(true);
  });
});
