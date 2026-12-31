import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  SAMPLE_WEBSITE_ROWS,
  scrubTextUrls,
  buildDirectoryFromRows,
  buildDirectoryFromSheetsExport,
  cleanUrl,
  formatWebsitesCsv,
  isPrivateUrl,
  titleCase,
  writeWebsitesDirectory,
} from "../arsenal/src/websites/builder.ts";
import { buildWebsitesXlsx } from "../arsenal/src/websites/xlsx.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** Minimal ZIP reader for verifying generated .xlsx archives in tests. */
function readZipEntries(buf: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    const compressed = buf.subarray(dataStart, dataStart + compSize);
    entries.set(name, inflateRawSync(compressed).toString("utf8"));
    offset = dataStart + compSize;
  }
  return entries;
}

describe("websites builder", () => {
  it("applies Chicago-style titleCase preserving brands, acronyms, domains, and compounds", () => {
    expect(titleCase("AI training & data work")).toBe("AI Training & Data Work");
    expect(titleCase("Sign-in needed")).toBe("Sign-In Needed");
    expect(titleCase("Polymarket bot-build tutorial")).toBe("Polymarket Bot-Build Tutorial");
    expect(titleCase("zty.pe")).toBe("zty.pe");
    expect(titleCase("internet-janitor.itch.io")).toBe("internet-janitor.itch.io");
    expect(titleCase("Zoo text-to-speech")).toBe("Zoo Text-to-Speech");
    expect(titleCase("Built In Chicago")).toBe("Built In Chicago");
    expect(titleCase("Levels.fyi - Project manager salaries")).toBe(
      "Levels.fyi - Project Manager Salaries",
    );
  });

  it("strips tracking parameters, rejects non-https, and detects private owner links", () => {
    expect(cleanUrl("https://example.com/tools?utm_source=x&fbclid=123&keep=yes&ref=abc")).toBe(
      "https://example.com/tools?keep=yes",
    );
    expect(cleanUrl("https://www.youtube.com/watch?v=123#t=10s")).toBe(
      "https://www.youtube.com/watch?v=123",
    );
    expect(cleanUrl("http://example.com/insecure")).toBe("");
    expect(cleanUrl("javascript:alert(1)")).toBe("");

    expect(isPrivateUrl("https://docs.google.com/spreadsheets/d/abc123/edit")).toBe(true);
    expect(isPrivateUrl("https://www.dropbox.com/home/Resume")).toBe(true);
    expect(isPrivateUrl("http://127.0.0.1:7777/warroom")).toBe(true);
    expect(isPrivateUrl("https://drive.google.com/drive/folders/abc123")).toBe(true);
    expect(isPrivateUrl("https://docs.google.com/presentation/d/abc123/edit")).toBe(true);
    expect(isPrivateUrl("https://docs.google.com/forms/d/abc123/viewform")).toBe(true);
    expect(isPrivateUrl("https://onedrive.live.com/edit.aspx?id=1")).toBe(true);
    expect(isPrivateUrl("https://1drv.ms/x/s!abc")).toBe(true);
    expect(isPrivateUrl("https://contoso.sharepoint.com/sites/team")).toBe(true);
    expect(isPrivateUrl("https://app.box.com/s/abc")).toBe(true);
    expect(isPrivateUrl("https://www.icloud.com/iclouddrive/abc")).toBe(true);
    expect(isPrivateUrl("https://www.notion.so/my-workspace-123")).toBe(true);
    expect(isPrivateUrl("https://team.notion.site/notes")).toBe(true);
    expect(isPrivateUrl("http://[::1]:7777/")).toBe(true);
    expect(isPrivateUrl("http://0.0.0.0:8080/")).toBe(true);
    expect(isPrivateUrl("http://10.0.0.5/")).toBe(true);
    expect(isPrivateUrl("http://172.16.0.1/")).toBe(true);
    expect(isPrivateUrl("http://192.168.1.10/")).toBe(true);
    expect(isPrivateUrl("http://169.254.169.254/")).toBe(true);
    expect(isPrivateUrl("https://printer.local/")).toBe(true);
    expect(isPrivateUrl("https://drive.google.com/drive/u/0/folders/abc123")).toBe(true);
    expect(isPrivateUrl("https://drive.google.com/open?id=abc123")).toBe(true);
    expect(isPrivateUrl("https://docs.google.com/document/u/1/d/abc123/edit")).toBe(true);
    expect(isPrivateUrl("http://[fe80::1]/")).toBe(true);
    expect(isPrivateUrl("http://[fd00::1]/")).toBe(true);
    expect(isPrivateUrl("http://[::]/")).toBe(true);
    expect(isPrivateUrl("http://[::ffff:127.0.0.1]/")).toBe(true);
    // Public homepages for general tools remain allowed
    expect(isPrivateUrl("https://www.notion.so/")).toBe(false);
    expect(isPrivateUrl("https://www.box.com/")).toBe(false);
    expect(isPrivateUrl("https://www.icloud.com/")).toBe(false);
    expect(isPrivateUrl("https://www.levels.fyi/")).toBe(false);
  });

  it("builds a clean golden directory on the neutral sample and drops private rows", () => {
    const { directory, dropped } = buildDirectoryFromRows(
      [
        ...SAMPLE_WEBSITE_ROWS,
        {
          category: "Private",
          name: "My Private Sheet",
          url: "https://docs.google.com/spreadsheets/d/private123/edit",
        },
      ],
      { generated: "2026-12-23" },
    );

    expect(dropped).toEqual(["My Private Sheet"]);
    expect(directory.generated).toBe("2026-12-23");
    expect(directory.rows).toHaveLength(SAMPLE_WEBSITE_ROWS.length);
    expect(directory.categories).toEqual([
      "AI Training & Data Work",
      "Job Boards",
      "Resume & Interview Prep",
      "Salary & Research",
    ]);

    const csv = formatWebsitesCsv(directory.rows);
    expect(
      csv.startsWith(
        "\uFEFFCategory,Website,What It Does,URL,Notes,Extra Links,Demo,Link Status,Checked",
      ),
    ).toBe(true);
    expect(csv).toContain("Levels.fyi");

    const xlsx = buildWebsitesXlsx(directory.rows, directory.categories);
    const entries = readZipEntries(xlsx);
    expect(entries.has("[Content_Types].xml")).toBe(true);
    expect(entries.has("xl/workbook.xml")).toBe(true);
    expect(entries.get("docProps/core.xml")).toContain("<dc:creator></dc:creator>");
    expect(entries.get("xl/workbook.xml")).toContain('name="All Websites"');
    expect(entries.get("xl/workbook.xml")).toContain('name="Job Boards"');
    expect(entries.get("xl/worksheets/sheet1.xml")).toContain("Levels.fyi");
    expect(entries.get("xl/worksheets/_rels/sheet1.xml.rels")).toContain("https://www.levels.fyi/");
  });

  it("neutralizes spreadsheet formula prefixes in CSV output", () => {
    const csv = formatWebsitesCsv([
      {
        category: "Tools",
        name: "=CMD()",
        does: "+1+1",
        url: "https://example.com/",
        notes: " =cmd",
        noteLinks: [],
        demo: "",
        status: "Reachable",
        checked: "\t=1+1",
      },
    ]);
    expect(csv).toContain("'=CMD()");
    expect(csv).toContain("'+1+1");
    expect(csv).toContain("' =cmd");
    expect(csv).toContain("'\t=1+1");
  });

  it("supports Google Sheets values + links export and writes all three output files", () => {
    const { directory, dropped } = buildDirectoryFromSheetsExport(
      {
        values: [
          [
            "job boards",
            "hiring cafe",
            "Direct company aggregator",
            "hiring.cafe",
            "Great filters",
            "",
            "",
            "reachable",
            "",
            "2026-12-20",
          ],
        ],
      },
      {
        sheets: [
          {
            data: [
              {
                rowData: [
                  {
                    values: [{}, {}, { hyperlink: "https://hiring.cafe/?utm_source=test" }, {}, {}],
                  },
                ],
              },
            ],
          },
        ],
      },
      { generated: "2026-12-23" },
    );

    expect(dropped).toEqual([]);
    expect(directory.rows[0]?.url).toBe("https://hiring.cafe/");
    expect(directory.rows[0]?.category).toBe("Job Boards");

    const dir = mkdtempSync(join(tmpdir(), "arsenal-websites-"));
    tempDirs.push(dir);
    writeWebsitesDirectory(dir, directory);
    expect(existsSync(join(dir, "data", "websites-directory.json"))).toBe(true);
    expect(existsSync(join(dir, "data", "websites-directory.csv"))).toBe(true);
    expect(existsSync(join(dir, "data", "websites-directory.xlsx"))).toBe(true);
    const parsed = JSON.parse(
      readFileSync(join(dir, "data", "websites-directory.json"), "utf8"),
    ) as { rows: unknown[] };
    expect(parsed.rows).toHaveLength(1);
  });

  it("pairs Sheets rows by original index when blank rows exist and keeps fully qualified fallback URLs", () => {
    const { directory } = buildDirectoryFromSheetsExport(
      {
        values: [
          [],
          [
            "job boards",
            "hiring cafe",
            "Aggregator",
            "https://hiring.cafe/",
            "",
            "",
            "",
            "reachable",
          ],
          ["job boards", "levels fyi", "Pay", "levels.fyi", "", "", "", "reachable"],
        ],
      },
      {
        sheets: [
          {
            data: [
              {
                rowData: [
                  { values: [] },
                  { values: [{}, {}, { hyperlink: "https://hiring.cafe/jobs" }] },
                  { values: [] },
                ],
              },
            ],
          },
        ],
      },
      { generated: "2026-12-23" },
    );
    expect(directory.rows.map((r) => r.url)).toEqual([
      "https://hiring.cafe/jobs",
      "https://levels.fyi/",
    ]);
  });

  it("rejects swapped, malformed, or empty Sheets exports instead of building an empty directory", () => {
    const links = { sheets: [{ data: [{ rowData: [{ values: [] }] }] }] };
    expect(() => buildDirectoryFromSheetsExport(links, links)).toThrow(/values export/);
    expect(() => buildDirectoryFromSheetsExport({ values: [["a", "b"]] }, { values: [] })).toThrow(
      /links export/,
    );
    expect(() =>
      buildDirectoryFromSheetsExport({ values: [] }, { sheets: [{ data: [{ rowData: [] }] }] }),
    ).toThrow(/no website rows/);
  });

  it("leaves existing outputs untouched when a replacement output cannot be published", () => {
    const dir = mkdtempSync(join(tmpdir(), "arsenal-websites-"));
    tempDirs.push(dir);
    const { directory } = buildDirectoryFromRows(SAMPLE_WEBSITE_ROWS, { generated: "2026-12-23" });
    writeWebsitesDirectory(dir, directory);
    const before = ["json", "csv", "xlsx"].map((ext) =>
      readFileSync(join(dir, "data", "websites-directory." + ext)),
    );
    // A directory at the workbook path makes the final rename fail after JSON and CSV were staged.
    rmSync(join(dir, "data", "websites-directory.xlsx"));
    mkdirSync(join(dir, "data", "websites-directory.xlsx"));
    const changed = { ...directory, generated: "2026-12-24" };
    expect(() => writeWebsitesDirectory(dir, changed)).toThrow();
    expect(readFileSync(join(dir, "data", "websites-directory.json"))).toEqual(before[0]);
    expect(readFileSync(join(dir, "data", "websites-directory.csv"))).toEqual(before[1]);
  });

  it("skips a Sheets header row and rejects non-text cells", () => {
    const header = ["Category", "Website", "What It Does", "URL"];
    expect(() =>
      buildDirectoryFromSheetsExport(
        { values: [header] },
        { sheets: [{ data: [{ rowData: [{ values: [] }] }] }] },
      ),
    ).toThrow(/no website rows/);
    const { directory } = buildDirectoryFromSheetsExport(
      {
        values: [
          header,
          ["job boards", "hiring cafe", "Aggregator", "hiring.cafe", "", "", "", "reachable"],
        ],
      },
      { sheets: [{ data: [{ rowData: [{ values: [] }, { values: [] }] }] }] },
      { generated: "2026-12-23" },
    );
    expect(directory.rows.map((r) => r.name)).toEqual(["Hiring Cafe"]);
    expect(() =>
      buildDirectoryFromSheetsExport(
        { values: [[{ nested: true }, "name"]] },
        { sheets: [{ data: [{ rowData: [{ values: [] }] }] }] },
      ),
    ).toThrow(/not text/);
  });

  it("drops Dropbox shares, Drive downloads, domain Docs links, shared photos, and local hosts", () => {
    for (const url of [
      "https://www.dropbox.com/s/abc123/file.pdf",
      "https://www.dropbox.com/scl/fi/abc123/file.pdf",
      "https://www.dropbox.com/scl/fo/abc123/folder",
      "https://dl.dropboxusercontent.com/s/abc123/file.pdf",
      "https://drive.google.com/uc?id=abc123",
      "https://docs.google.com/a/example.com/document/d/abc123/edit",
      "https://photos.google.com/share/abc123",
      "https://photos.app.goo.gl/abc123",
      "https://intranet/",
      "https://100.64.0.1/",
    ]) {
      expect(isPrivateUrl(url), url).toBe(true);
    }
    for (const url of [
      "https://www.dropbox.com/",
      "https://photos.google.com/",
      "https://hiring.cafe/",
    ]) {
      expect(isPrivateUrl(url), url).toBe(false);
    }
  });

  it("drops URL credentials and sensitive query parameters", () => {
    expect(cleanUrl("https://me:secret@example.com/x")).toBe("");
    expect(cleanUrl("https://example.com/x?token=abc&api_key=k&sig=s&keep=1&utm_source=z")).toBe(
      "https://example.com/x?keep=1",
    );
  });

  it("treats trailing-dot hosts and additional share links as private", () => {
    for (const url of [
      "https://docs.google.com./document/d/abc/edit",
      "https://localhost./",
      "https://intranet./",
      "https://dl.dropbox.com/s/abc/file.pdf",
      "https://docs.google.com/file/d/abc/edit",
      "https://docs.google.com/drawings/d/abc/edit",
      "https://share.icloud.com/photos/abc",
      "https://www.notion.com/some-page",
    ]) {
      expect(isPrivateUrl(url), url).toBe(true);
    }
  });

  it("scrubs private and credentialed URLs embedded in notes and descriptions", () => {
    const { directory } = buildDirectoryFromRows(
      [
        {
          category: "job boards",
          name: "example board",
          does: "See https://drive.google.com/file/d/abc/view for details.",
          url: "https://example.com/",
          notes:
            "see https://docs.google.com/document/d/SECRET/edit?token=abc and https://hiring.cafe/?utm_source=x&token=t.",
        },
      ],
      { generated: "2026-12-23" },
    );
    const row = directory.rows[0];
    expect(row?.notes).toBe("see [private link removed] and https://hiring.cafe/.");
    expect(row?.does).toBe("See [private link removed] for details.");
    expect(scrubTextUrls("plain text")).toBe("plain text");
  });

  it("drops more personal share hosts and download links", () => {
    for (const url of [
      "https://drive.usercontent.google.com/download?id=abc",
      "https://drive.google.com/a/example.com/file/d/abc/view",
      "https://docs.google.com/uc?export=download&id=abc",
      "https://paper.dropbox.com/doc/abc",
      "https://mega.nz/file/abc",
      "https://we.tl/t-abc",
    ]) {
      expect(isPrivateUrl(url), url).toBe(true);
    }
  });

  it("rejects Sheets exports that start at different cells or use column orientation", () => {
    const row = ["job boards", "hiring cafe", "Aggregator", "hiring.cafe", "", "", "", "reachable"];
    const links = (startRow?: number) => ({
      sheets: [
        { data: [{ ...(startRow === undefined ? {} : { startRow }), rowData: [{ values: [] }] }] },
      ],
    });
    expect(() =>
      buildDirectoryFromSheetsExport({ range: "Sheet1!A2:J3", values: [row] }, links(0)),
    ).toThrow(/start at different cells/);
    expect(() =>
      buildDirectoryFromSheetsExport({ range: "Sheet1!A1:J3", values: [row] }, links(1)),
    ).toThrow(/start at different cells/);
    expect(() =>
      buildDirectoryFromSheetsExport({ majorDimension: "COLUMNS", values: [row] }, links()),
    ).toThrow(/row orientation/);
    const ok = buildDirectoryFromSheetsExport({ range: "Sheet1!A2:J3", values: [row] }, links(1));
    expect(ok.directory.rows).toHaveLength(1);
    const same = buildDirectoryFromSheetsExport(
      { range: "'My Sheet'!A1:J3", values: [row] },
      links(),
    );
    expect(same.directory.rows).toHaveLength(1);
  });

  it("releases the publish lock after success and after failure, and clears a stale lock", () => {
    const dir = mkdtempSync(join(tmpdir(), "arsenal-websites-"));
    tempDirs.push(dir);
    const { directory } = buildDirectoryFromRows(SAMPLE_WEBSITE_ROWS, { generated: "2026-12-23" });
    const lock = join(dir, "data", ".websites-directory.publish.lock");
    writeWebsitesDirectory(dir, directory);
    expect(existsSync(lock)).toBe(false);

    // A lock left by a crashed import five minutes ago is removed and publishing proceeds.
    writeFileSync(lock, "999999\n");
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, old, old);
    writeWebsitesDirectory(dir, directory);
    expect(existsSync(lock)).toBe(false);

    rmSync(join(dir, "data", "websites-directory.xlsx"));
    mkdirSync(join(dir, "data", "websites-directory.xlsx"));
    expect(() => writeWebsitesDirectory(dir, directory)).toThrow();
    expect(existsSync(lock)).toBe(false);
    expect(
      readdirSync(join(dir, "data")).filter((f) => f.endsWith(".tmp") || f.endsWith(".bak")),
    ).toEqual([]);
  });

  it("removes private links written without a scheme in notes and descriptions", () => {
    expect(
      scrubTextUrls("see docs.google.com/document/d/abc123/edit and www.dropbox.com/s/xyz/f.pdf"),
    ).toBe("see [private link removed] and [private link removed]");
    expect(scrubTextUrls("pay at levels.fyi/companies and mail me@example.com/x")).toBe(
      "pay at levels.fyi/companies and mail me@example.com/x",
    );
    expect(scrubTextUrls("open https://example.com/docs.google.com/document/d/abc")).toBe(
      "open https://example.com/docs.google.com/document/d/abc",
    );
    expect(isPrivateUrl("https://docs.google.com/a/acme.com/uc?id=1")).toBe(true);
  });

  it("rejects Sheets exports that come from different sheets", () => {
    const row = ["job boards", "hiring cafe", "Aggregator", "hiring.cafe", "", "", "", "reachable"];
    const links = (title?: string) => ({
      sheets: [
        {
          ...(title === undefined ? {} : { properties: { title } }),
          data: [{ rowData: [{ values: [] }] }],
        },
      ],
    });
    expect(() =>
      buildDirectoryFromSheetsExport({ range: "Other!A1:J3", values: [row] }, links("Websites")),
    ).toThrow(/different sheets/);
    const ok = buildDirectoryFromSheetsExport(
      { range: "'My Sheet'!A1:J3", values: [row] },
      links("My Sheet"),
    );
    expect(ok.directory.rows).toHaveLength(1);
  });

  it("scrubs private links in names, categories, statuses, and dates, including scheme-relative links", () => {
    const { directory } = buildDirectoryFromRows(
      [
        {
          category: "see //drive.google.com/drive/folders/abc",
          name: "https://docs.google.com/document/d/SECRET/edit",
          does: "Docs at //dropbox.com/s/xyz/file.pdf here",
          url: "https://example.com/",
          notes: "plain note",
          status: "drive.google.com/file/d/abc/view",
          checked: "2026-12-18",
        },
        {
          category: "job boards",
          name: "levels.fyi",
          url: "https://levels.fyi/",
          status: "reachable",
          checked: "2026-12-18",
        },
      ],
      { generated: "2026-12-23" },
    );
    const [first, second] = directory.rows;
    expect(first?.name).toBe("[private link removed]");
    expect(first?.category).toBe("See [private link removed]");
    expect(first?.does).toBe("Docs at [private link removed] here");
    expect(first?.status).toBe("[private link removed]");
    expect(first?.checked).toBe("2026-12-18");
    expect(second?.name).toBe("levels.fyi");
    expect(second?.category).toBe("Job Boards");
    expect(second?.status).toBe("Reachable");
    expect(directory.categories.join(" ")).not.toContain("drive.google.com");
    expect(scrubTextUrls("//example.com/jobs")).toBe("//example.com/jobs");
  });
});
