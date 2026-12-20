import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadCanonicalStates,
  parseNumericScore,
  resolveCanonicalState,
} from "../arsenal/src/applications/engine.ts";
import {
  extractTrackerTableRows,
  MAX_REPORT_BYTES,
  parseStatusLogText,
  readApplicationsWorkspace,
  readConfinedReport,
  resolveConfinedTrackerPath,
} from "../arsenal/src/applications/readers.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const demoDir = resolve(repoRoot, "demo");

const created: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

function trySymlink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("applications engine helpers", () => {
  it("loads the 11 canonical states from engine/templates/states.yml", () => {
    const states = loadCanonicalStates(engineDir);
    expect(states.length).toBeGreaterThanOrEqual(11);
    expect(states.map((s) => s.id)).toEqual(
      expect.arrayContaining([
        "evaluated",
        "applied",
        "interview",
        "offer",
        "rejected",
        "skip",
        "hired",
      ]),
    );
  });

  it("normalizes labels, ids, aliases, bold, dated cells, and Turkish dotted I", () => {
    const states = loadCanonicalStates(engineDir);
    expect(resolveCanonicalState("Applied", states)?.id).toBe("applied");
    expect(resolveCanonicalState("**Interview**", states)?.id).toBe("interview");
    expect(resolveCanonicalState("Applied 2026-11-03", states)?.id).toBe("applied");
    expect(resolveCanonicalState("2026-11-03 Applied", states)?.id).toBe("applied");
    expect(resolveCanonicalState("entrevista", states)?.id).toBe("interview");
    expect(resolveCanonicalState("TEKL\u0130F", states)?.id).toBe("offer");
    expect(resolveCanonicalState("CustomMysteryStatus", states)).toBeNull();
  });

  it("parses numeric scores and returns null for sentinels", () => {
    expect(parseNumericScore("4.4/5")).toBe(4.4);
    expect(parseNumericScore("**4,1/5**")).toBe(4.1);
    expect(parseNumericScore("5/5")).toBe(5);
    expect(parseNumericScore("-")).toBeNull();
    expect(parseNumericScore("\u2014")).toBeNull();
    expect(parseNumericScore("N/A")).toBeNull();
    expect(parseNumericScore("DUP")).toBeNull();
    expect(parseNumericScore("")).toBeNull();
  });
});

describe("applications readers", () => {
  it("reads the committed demo workspace with 5 rows, 4 ledger events, and 1 report", () => {
    const snap = readApplicationsWorkspace({ dataRoot: demoDir, engineDir, env: {} });
    expect(snap.trackerFound).toBe(true);
    expect(snap.issueCount).toBe(0);
    expect(snap.rows).toHaveLength(5);
    expect(snap.events).toHaveLength(4);

    const first = snap.rows[0]!;
    expect(first.num).toBe(1);
    expect(first.company).toBe("Northwind Labs");
    expect(first.via).toBe("Direct");
    expect(first.role).toBe("Platform Engineer");
    expect(first.score).toBe(4.4);
    expect(first.statusId).toBe("applied");
    expect(first.reportNumbers).toEqual([1]);
    expect(first.reportFile).toBe("reports/001-northwind-labs-2026-11-03.md");
    expect(first.reportText).toContain("Northwind Labs");
  });

  it("handles reordered aliased headers, CRLF, missing trailing pipes, duplicates, and bad rows", () => {
    const root = tempDir("arsenal-readers-");
    mkdirSync(join(root, "data"), { recursive: true });
    const table = [
      "| # | Empresa | Puesto | Ort | URL | Fecha | Score | Status | PDF | Report | Notes |",
      "|---|---|---|---|---|---|---|---|---|---|---|",
      "| 1 | Acme Co | Platform Eng | Remote | [link](https://example.com/1) | 2026-11-01 | 4.5/5 | **Applied** | no | - | First note",
      "| 1 | Acme Co | SRE | Austin | https://example.com/2 | 2026-11-02 | N/A | CustomStage | no | - | Dup num |",
      "| 2 | Broken Row Missing Columns |",
    ].join("\r\n");
    writeFileSync(join(root, "data", "applications.md"), table);

    const snap = readApplicationsWorkspace({ dataRoot: root, engineDir, env: {} });
    expect(snap.trackerFound).toBe(true);
    expect(snap.rows).toHaveLength(2);
    expect(snap.issueCount).toBe(1);
    expect(snap.rows[0]?.company).toBe("Acme Co");
    expect(snap.rows[0]?.location).toBe("Remote");
    expect(snap.rows[0]?.url).toBe("https://example.com/1");
    expect(snap.rows[0]?.duplicateNum).toBe(true);
    expect(snap.rows[1]?.score).toBeNull();
    expect(snap.rows[1]?.statusId).toBeNull();
    expect(snap.rows[1]?.duplicateNum).toBe(true);
  });

  it("returns zero rows and zero issues when no tracker file exists", () => {
    const root = tempDir("arsenal-empty-");
    const snap = readApplicationsWorkspace({ dataRoot: root, engineDir, env: {} });
    expect(snap.trackerFound).toBe(false);
    expect(snap.rows).toEqual([]);
    expect(snap.events).toEqual([]);
    expect(snap.issueCount).toBe(0);
  });

  it("falls back to root-level applications.md when data/applications.md is absent", () => {
    const root = tempDir("arsenal-root-tracker-");
    writeFileSync(
      join(root, "applications.md"),
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n" +
        "|---|---|---|---|---|---|---|---|---|\n" +
        "| 7 | 2026-12-01 | Root Co | Builder | 4.0/5 | Applied | no | - | Root layout |\n",
    );
    const snap = readApplicationsWorkspace({ dataRoot: root, engineDir, env: {} });
    expect(snap.trackerFound).toBe(true);
    expect(snap.rows).toHaveLength(1);
    expect(snap.rows[0]?.company).toBe("Root Co");
  });

  it("refuses CAREER_OPS_TRACKER pointing outside dataRoot", () => {
    const root = tempDir("arsenal-confined-");
    const outside = tempDir("arsenal-outside-");
    const secretFile = join(outside, "applications.md");
    writeFileSync(
      secretFile,
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n" +
        "|---|---|---|---|---|---|---|---|---|\n" +
        "| 1 | 2026-12-01 | Secret Corp | Spy | 5/5 | Applied | no | - | Secret |\n",
    );

    const res = resolveConfinedTrackerPath({
      dataRoot: root,
      engineDir,
      env: { CAREER_OPS_TRACKER: secretFile },
    });
    expect(res.kind).toBe("escaped");

    const snap = readApplicationsWorkspace({
      dataRoot: root,
      engineDir,
      env: { CAREER_OPS_TRACKER: secretFile },
    });
    expect(snap.trackerFound).toBe(false);
    expect(snap.rows).toEqual([]);
    expect(snap.issueCount).toBe(1);
  });

  it("refuses report links that escape reports/ or use URLs/backslashes/symlinks", () => {
    const root = tempDir("arsenal-reports-");
    const outside = tempDir("arsenal-outside-rep-");
    mkdirSync(join(root, "reports"), { recursive: true });
    writeFileSync(join(root, "secret.md"), "top secret");
    writeFileSync(join(outside, "leak.md"), "outside secret");
    writeFileSync(join(root, "reports", "ok.md"), "safe report");

    expect(readConfinedReport(root, "[1](../secret.md)")).toBeNull();
    expect(readConfinedReport(root, "[1](reports/../../secret.md)")).toBeNull();
    expect(readConfinedReport(root, "[1](https://example.com/reports/ok.md)")).toBeNull();
    expect(readConfinedReport(root, "[1](reports\\ok.md)")).toBeNull();
    expect(readConfinedReport(root, "[1](C:reports/ok.md)")).toBeNull();

    const good = readConfinedReport(root, "[1](../reports/ok.md)");
    expect(good).toEqual({ relativePath: "reports/ok.md", text: "safe report" });

    const linkPath = join(root, "reports", "escape.md");
    if (trySymlink(join(outside, "leak.md"), linkPath)) {
      expect(readConfinedReport(root, "[1](../reports/escape.md)")).toBeNull();
    }
  });

  it("caps oversized report reads at MAX_REPORT_BYTES", () => {
    const root = tempDir("arsenal-big-rep-");
    mkdirSync(join(root, "reports"), { recursive: true });
    writeFileSync(join(root, "reports", "big.md"), "A".repeat(MAX_REPORT_BYTES + 10_000));
    const res = readConfinedReport(root, "[1](../reports/big.md)");
    expect(res).not.toBeNull();
    expect(res !== null && "text" in res ? Buffer.byteLength(res.text, "utf8") : -1).toBe(
      MAX_REPORT_BYTES,
    );
  });

  it("parses status-log.tsv lines and skips malformed lines", () => {
    const states = loadCanonicalStates(engineDir);
    const tsv = [
      "# comment line",
      "1\t2026-11-03\t-\tApplied\tset-status\tSubmitted",
      "1\t2026-11-10\tApplied\t-\tset-status\tRetracted",
      "bad\t2026-11-10\t-\tApplied\tset-status\tBad num",
      "2\t2026-02-31\t-\tApplied\tset-status\tImpossible date",
      "2\t2026-11-12\t-\tUnknownState\tset-status\tUnknown to",
      "too\tfew",
    ].join("\r\n");
    const parsed = parseStatusLogText(tsv, states);
    expect(parsed.events).toHaveLength(2);
    expect(parsed.events[0]).toMatchObject({
      num: 1,
      date: "2026-11-03",
      fromState: null,
      toState: "Applied",
      source: "set-status",
      note: "Submitted",
    });
    expect(parsed.events[1]?.toState).toBe("-");
    expect(parsed.issueCount).toBe(4);
  });
});

describe("round 13 and 14 tracker header, headerless table, and ledger decoupling", () => {
  it("marks rows read-only when a tracker header has an escaped pipe, misses a required column, or uses a prototype key", () => {
    const escapedHeader = [
      "| # | Date | Company | Role | Score | Sta\\|tus | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | no | - | Note |",
    ];
    expect(extractTrackerTableRows(escapedHeader).rows[0]?.uneditableRow).toBe(true);

    const missingScoreHeader = [
      "| # | Date | Company | Role | Via | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-----|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | Direct | Applied | no | - | Note |",
    ];
    expect(extractTrackerTableRows(missingScoreHeader).rows[0]?.uneditableRow).toBe(true);

    const prototypeLabelHeader = [
      "| # | Date | Company | Role | Score | Status | constructor |",
      "|---|------|---------|------|-------|--------|-------------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | extra |",
    ];
    expect(extractTrackerTableRows(prototypeLabelHeader).rows[0]?.uneditableRow).toBe(true);

    const renamedStatusHeader = [
      "| # | Date | Company | Role | Score | Contact | Stage Name | PDF | Notes |",
      "|---|------|---------|------|-------|---------|------------|-----|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Recruiter | Applied | no | Note |",
    ];
    const renamedRows = extractTrackerTableRows(renamedStatusHeader).rows;
    expect(renamedRows).toHaveLength(1);
    // Must not fall back to legacy positions and misread Contact ("Recruiter") as Status!
    expect(renamedRows[0]?.uneditableRow).toBe(true);
    expect(renamedRows[0]?.statusRaw).not.toBe("Recruiter");

    const escapedContactStatus = [
      "| # | Date | Company | Role | Score | Contact \\| Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|------------------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Recruiter | no | - | Note |",
    ];
    const escapedRows = extractTrackerTableRows(escapedContactStatus).rows;
    expect(escapedRows).toHaveLength(1);
    expect(escapedRows[0]?.uneditableRow).toBe(true);
    expect(escapedRows[0]?.statusRaw).not.toBe("Recruiter");

    const duplicateStatusHeader = [
      "| # | Date | Company | Role | Score | Status | Statut | PDF | Notes |",
      "|---|------|---------|------|-------|--------|--------|-----|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | Interview | no | Note |",
    ];
    expect(extractTrackerTableRows(duplicateStatusHeader).rows[0]?.uneditableRow).toBe(true);

    const unrelatedFiveColSummary = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | no | - | Main |",
      "",
      "| # | Date | Company | Status | Owner |",
      "|---|------|---------|--------|-------|",
      "| 1 | 2026-11-02 | Other Co | Applied | Ops |",
    ];
    const summaryParsed = extractTrackerTableRows(unrelatedFiveColSummary).rows;
    expect(summaryParsed.map((r) => r.company)).toEqual(["Real Co"]);
    expect(summaryParsed[0]?.duplicateNum).toBe(false);
  });

  it("does not parse a later leading-pipe GFM table after a blank line in a headerless tracker", () => {
    const lines = [
      "| 1 | 2026-11-01 | Northwind | Engineer | 4.2/5 | Applied | no | - | Tracked |",
      "",
      "| Item | Col2 | Col3 | Col4 | Col5 | Col6 | Col7 | Col8 | Col9 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| 99 | 2026-11-02 | Unrelated | Summary | 4.0/5 | Applied | no | - | Not a tracker row |",
    ];
    const parsed = extractTrackerTableRows(lines);
    expect(parsed.rows.map((r) => r.num)).toEqual([1]);
  });

  it("decouples ledger read failures from tracker reading so tracker rows still sync", () => {
    const root = tempDir("arsenal-ledger-fail-");
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(
      join(root, "data", "applications.md"),
      [
        "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
        "|---|------|---------|------|-------|--------|-----|--------|-------|",
        "| 1 | 2026-11-01 | Northwind | Engineer | 4.2/5 | Applied | no | - | Fresh note |",
        "",
      ].join("\n"),
    );
    // Make status-log.tsv a directory so reading it fails as a non-regular file.
    mkdirSync(join(root, "data", "status-log.tsv"));

    const snap = readApplicationsWorkspace({ dataRoot: root, engineDir, env: {} });
    expect(snap.trackerFound).toBe(true);
    expect(snap.ledgerReadFailed).toBe(true);
    // A directory at status-log.tsv is a permanent non-regular-file error, not transient!
    expect(snap.ledgerTransientError).toBe(false);
    expect(snap.rows).toHaveLength(1);
    expect(snap.rows[0]?.notes).toBe("Fresh note");
    expect(snap.issueCount).toBeGreaterThanOrEqual(1);

    // On POSIX (non-root), an EACCES ledger read failure IS classified as transient.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      rmSync(join(root, "data", "status-log.tsv"), { recursive: true });
      const tsvPath = join(root, "data", "status-log.tsv");
      writeFileSync(tsvPath, "1\t2026-11-01\t-\tApplied\tset-status\tInit\n");
      chmodSync(tsvPath, 0o000);
      try {
        const transientSnap = readApplicationsWorkspace({ dataRoot: root, engineDir, env: {} });
        expect(transientSnap.ledgerReadFailed).toBe(true);
        expect(transientSnap.ledgerTransientError).toBe(true);
        expect(transientSnap.rows[0]?.notes).toBe("Fresh note");
      } finally {
        chmodSync(tsvPath, 0o644);
      }
    }
  });

  it("counts a duplicate number hidden by an escaped pipe when Company comes before #", () => {
    const rows = extractTrackerTableRows([
      "| Company | # | Date | Via | Role | Score | Status | PDF | Report | Notes |",
      "|---|---|---|---|---|---|---|---|---|---|",
      "| Beta \\| Team | 1 | 2026-01-01 | x | Dev | 4 | Applied | | | |",
      "| Gamma | 1 | 2026-01-02 | x | Dev | 4 | Applied | | | |",
    ]).rows;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.duplicateNum)).toBe(true);
    expect(rows[0]?.num).toBe(1);
    expect(rows[0]?.uneditableRow).toBe(true);
  });

  it("does not pull a five-column summary with an escaped Status label into the tracker", () => {
    const rows = extractTrackerTableRows([
      "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
      "|---|---|---|---|---|---|---|---|---|---|",
      "| 1 | 2026-01-01 | Alpha | x | Dev | 4 | Applied | | | |",
      "| 2 | 2026-01-02 | Gamma | x | Dev | 4 | Applied | | | |",
      "",
      "## Summary",
      "",
      "| # | Company | Role | Score | Contact \\| Status |",
      "|---|---|---|---|---|",
      "| 1 | Alpha | Dev | 4 | x |",
    ]).rows;
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => row.duplicateNum)).toBe(false);
  });

  it("still finds a hidden duplicate when an escaped-pipe row also contains a tab", () => {
    const rows = extractTrackerTableRows([
      "| Company | # | Date | Via | Role | Score | Status | PDF | Report | Notes |",
      "|---|---|---|---|---|---|---|---|---|---|",
      "| Beta \\| Team | 1 | 2026-01-01 | x | Dev | 4 | Applied | | | a\tb |",
      "| Gamma | 1 | 2026-01-02 | x | Dev | 4 | Applied | | | |",
    ]).rows;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.duplicateNum)).toBe(true);
  });

  it("counts both the logical and the raw engine number of an escaped-pipe row", () => {
    const rows = extractTrackerTableRows([
      "| Company | # | Date | Via | Role | Score | Status | PDF | Report | Notes |",
      "|---|---|---|---|---|---|---|---|---|---|",
      "| Beta \\| 7 | 3 | 2026-01-01 | x | Dev | 4 | Applied | | | |",
      "| Gamma | 7 | 2026-01-02 | x | Dev | 4 | Applied | | | |",
    ]).rows;
    expect(rows.find((row) => row.num === 7)?.duplicateNum).toBe(true);
  });

  it("keeps headerless tracker columns when an escaped summary header follows", () => {
    const rows = extractTrackerTableRows([
      "| 1 | 2026-01-01 | Alpha | Dev | 4 | Applied | no | - | note |",
      "",
      "## Summary",
      "",
      "| # | Company | Role | Score | Contact \\| Status |",
      "|---|---|---|---|---|",
      "| 1 | Alpha | Dev | 4 | x |",
    ]).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.company).toBe("Alpha");
    expect(rows[0]?.role).toBe("Dev");
  });
});

describe("round 20 reader fixes", () => {
  const header = "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |";
  const sep = "|---|---|---|---|---|---|---|---|---|---|";
  it("counts a legacy tab-separated row the CLI reads as a duplicate number", () => {
    const rows = extractTrackerTableRows([
      header,
      sep,
      "| 7 | 2026-01-01 | Alpha | x | Dev | 4 | Applied | | | |",
      "| 7\t2026-01-02\tBeta\tx\tDev\t4\tApplied\tno\t-\tnote\t|",
    ]).rows;
    expect(rows.find((row) => row.num === 7)?.duplicateNum).toBe(true);
  });

  it("does not mark a lone indented escaped-pipe row as its own duplicate", () => {
    const rows = extractTrackerTableRows([
      header,
      sep,
      "  | 4 | 2026-01-01 | Beta \\| Team | x | Dev | 4 | Applied | | | note |",
    ]).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.duplicateNum).toBe(false);
  });

  it("reads escaped-pipe rows from logical cells when the numbers agree", () => {
    const rows = extractTrackerTableRows([
      header,
      sep,
      "| 1 | 2026-01-01 | Beta \\| Team | x | Dev | 4 | Applied | | | note |",
    ]).rows;
    expect(rows[0]?.company).toBe("Beta | Team");
    expect(rows[0]?.role).toBe("Dev");
    expect(rows[0]?.notes).toBe("note");
  });
});

describe("round 21 reader fixes", () => {
  it("does not list an escaped-pipe row whose logical number is invalid, but still counts the raw number", () => {
    const result = extractTrackerTableRows([
      "| Company | # | Date | Via | Role | Score | Status | PDF | Report | Notes |",
      "|---|---|---|---|---|---|---|---|---|---|",
      "| Beta \\| 7 | TBD | 2026-01-01 | x | Dev | 4 | Applied | | | |",
      "| Gamma | 7 | 2026-01-02 | x | Dev | 4 | Applied | | | |",
    ]);
    expect(result.rows.map((row) => row.company)).toEqual(["Gamma"]);
    expect(result.rows[0]?.duplicateNum).toBe(true);
  });

  it("normalizes a markdown link URL read from logical cells of an escaped-pipe row", () => {
    const result = extractTrackerTableRows([
      "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes | URL |",
      "|---|---|---|---|---|---|---|---|---|---|---|",
      "| 1 | 2026-01-01 | Beta \\| Team | x | Dev | 4 | Applied | | | note | [Posting](https://example.com/job) |",
    ]);
    expect(result.rows[0]?.url).toBe("https://example.com/job");
  });

  it("counts a fenced tracker-shaped row as a duplicate, the way the CLI does", () => {
    const result = extractTrackerTableRows([
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | no | - | Real note |",
      "",
      "```markdown",
      "| 1 | 2026-11-01 | Example Co | Example | 4.0/5 | Applied | no | - | Example |",
      "```",
    ]);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.duplicateNum).toBe(true);
  });
});
