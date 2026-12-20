import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractTrackerTableRows,
  readApplicationsWorkspace,
} from "../arsenal/src/applications/readers.ts";
import { recoverPendingApplicationTransaction } from "../arsenal/src/applications/writer.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");

const created: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-round23-"));
  created.push(dir);
  return dir;
}
afterEach(() => {
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const header = "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |";
const sep = "|---|---|---|---|---|---|---|---|---|---|";

describe("round 22 reader findings", () => {
  it("does not count an indented row with a malformed number such as 3a or 7x as a duplicate", () => {
    for (const bad of ["3a", "7x"]) {
      const num = bad.slice(0, 1);
      const result = extractTrackerTableRows([
        header,
        sep,
        `| ${num} | 2026-01-01 | Alpha | x | Dev | 4 | Applied | | | |`,
        `  | ${bad} | 2026-01-01 | Beta | x | Dev | 4 | Applied | | | |`,
      ]);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]?.duplicateNum).toBe(false);
    }
  });

  it("does not list a two-cell escaped-pipe fragment as an application", () => {
    const result = extractTrackerTableRows([
      header,
      sep,
      "| 1 | 2026-01-01 | Alpha | x | Dev | 4 | Applied | | | |",
      "| 5 | Beta \\| Team |",
    ]);
    expect(result.rows.map((row) => row.num)).toEqual([1]);
  });

  it("keeps headerless columns when a four-space indented header example follows", () => {
    const result = extractTrackerTableRows([
      "| 1 | 2026-01-01 | Alpha | Dev | 4 | Applied | no | - | note |",
      "",
      "    | Company | # | Date | Via | Role | Score | Status | PDF | Report | Notes |",
      "    |---|---|---|---|---|---|---|---|---|---|",
    ]);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.company).toBe("Alpha");
    expect(result.rows[0]?.role).toBe("Dev");
  });

  it("reports no ledger source when the ledger resolves outside the data root", () => {
    const root = tempDir();
    const outside = tempDir();
    mkdirSync(join(root, "data"));
    writeFileSync(
      join(root, "data", "applications.md"),
      [header, sep, "| 1 | 2026-01-01 | Alpha | x | Dev | 4 | Applied | | | |", ""].join("\n"),
    );
    writeFileSync(join(outside, "status-log.tsv"), "1\t2026-01-02\tApplied\tInterview\tweb\t\n");
    try {
      symlinkSync(join(outside, "status-log.tsv"), join(root, "data", "status-log.tsv"));
    } catch {
      return;
    }
    const snap = readApplicationsWorkspace({ dataRoot: root, engineDir, env: {} });
    expect(snap.ledgerReadFailed).toBe(true);
    expect(snap.ledgerSource).toBeNull();
    expect(snap.events).toEqual([]);
  });
});

describe("round 23 reader findings", () => {
  it("does not list a five-cell escaped-pipe fragment under a ten-column header", () => {
    for (const fragment of [
      "| 5 | 2026-01-02 | Beta \\| Team | x | Dev |",
      "| Beta \\| Team | 5 | 2026-01-02 | x | Dev |",
    ]) {
      const lines = fragment.startsWith("| Beta")
        ? [
            "| Company | # | Date | Via | Role | Score | Status | PDF | Report | Notes |",
            sep,
            "| Alpha | 1 | 2026-01-01 | x | Dev | 4 | Applied | | | |",
            fragment,
          ]
        : [header, sep, "| 1 | 2026-01-01 | Alpha | x | Dev | 4 | Applied | | | |", fragment];
      const result = extractTrackerTableRows(lines);
      expect(result.rows.map((row) => row.num)).toEqual([1]);
    }
  });

  it("keeps a headerless row when a four-space indented header example comes before it", () => {
    const result = extractTrackerTableRows([
      "    | Company | # | Date | Via | Role | Score | Status | PDF | Report | Notes |",
      "    |---|---|---|---|---|---|---|---|---|---|",
      "",
      "| 1 | 2026-01-01 | Alpha | Dev | 4 | Applied | no | - | note |",
    ]);
    expect(result.rows.map((row) => row.company)).toEqual(["Alpha"]);
  });

  it("keeps ledger sources distinct by case", () => {
    const root = tempDir();
    mkdirSync(join(root, "data"));
    writeFileSync(
      join(root, "data", "applications.md"),
      [header, sep, "| 1 | 2026-01-01 | Alpha | x | Dev | 4 | Applied | | | |", ""].join("\n"),
    );
    writeFileSync(
      join(root, "data", "status-log.tsv"),
      "1\t2026-01-02\tApplied\tInterview\tweb\t\n",
    );
    const snap = readApplicationsWorkspace({ dataRoot: root, engineDir, env: {} });
    expect(snap.ledgerSource).not.toBeNull();
    if (process.platform === "win32" && snap.ledgerSource !== null) {
      // realpath keeps the on-disk spelling, so the key is not folded to lower case.
      expect(snap.ledgerSource.endsWith("status-log.tsv")).toBe(true);
    }
  });
});

describe("round 22 recovery findings", () => {
  it("does not hang when a journal candidate is a named pipe", async () => {
    if (process.platform === "win32") return;
    const root = tempDir();
    mkdirSync(join(root, "data"));
    writeFileSync(
      join(root, "data", "applications.md"),
      [header, sep, "| 1 | 2026-01-01 | Alpha | x | Dev | 4 | Applied | | | |", ""].join("\n"),
    );
    execFileSync("mkfifo", [join(root, "data", ".applications-tx.json")]);
    await recoverPendingApplicationTransaction({ dataRoot: root, engineDir, env: {} });
  });
});

describe("round 24 findings", () => {
  it("keeps a headerless row right after an indented header example with no blank line", () => {
    const result = extractTrackerTableRows([
      "    | Company | # | Date | Via | Role | Score | Status | PDF | Report | Notes |",
      "    |---|---|---|---|---|---|---|---|---|---|",
      "| 1 | 2026-01-01 | Alpha | Dev | 4 | Applied | no | - | note |",
    ]);
    expect(result.rows.map((row) => row.company)).toEqual(["Alpha"]);
  });
});

describe("round 25 findings", () => {
  it("keeps a headerless row right after an indented header example without a leading pipe", () => {
    const result = extractTrackerTableRows([
      "    Company | # | Date | Via | Role | Score | Status | PDF | Report | Notes",
      "    ---|---|---|---|---|---|---|---|---|---",
      "| 1 | 2026-01-01 | Alpha | x | Dev | 4 | Applied | no | - | note |",
    ]);
    expect(result.rows.map((row) => row.company)).toEqual(["Alpha"]);
  });

  it("does not treat a row followed by an indented delimiter example as a table header", () => {
    const result = extractTrackerTableRows([
      "| 1 | 2026-01-01 | Alpha | x | Dev | 4 | Applied | no | - | note |",
      "    |---|---|---|---|---|---|---|---|---|",
      "| 2 | 2026-01-02 | Beta | x | Dev | 4 | Applied | no | - | note |",
    ]);
    expect(result.rows.map((row) => row.company)).toEqual(["Alpha", "Beta"]);
  });

  it("keeps a headerless row after a tab-indented header example", () => {
    const result = extractTrackerTableRows([
      "  \t| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
      "  \t|---|---|---|---|---|---|---|---|---|---|",
      "| 1 | 2026-01-01 | Alpha | x | Dev | 4 | Applied | no | - | note |",
    ]);
    expect(result.rows.map((row) => row.company)).toEqual(["Alpha"]);
  });
});

describe("round 26 findings", () => {
  it("does not let a later reference table remap a headerless row's Status and Notes", () => {
    const result = extractTrackerTableRows([
      "| 1 | 2026-01-01 | Alpha | Dev | 4 | Applied | no | - | mynote |",
      "",
      "| # | Date | Company | Role | Score | Notes | PDF | Report | Status |",
      "|---|---|---|---|---|---|---|---|---|",
      "| a | b | c | d | e | f | g | h | i |",
    ]);
    expect(result.rows.map((row) => [row.company, row.statusRaw, row.notes])).toEqual([
      ["Alpha", "Applied", "mynote"],
    ]);
  });
});
