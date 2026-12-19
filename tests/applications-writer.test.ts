import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import {
  ApplicationWriteError,
  createWriteQueue,
  MAX_NOTES_LENGTH,
  sanitizeTrackerCell,
  updateApplication,
  updateApplicationFile,
} from "../arsenal/src/applications/writer.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const demoDir = resolve(repoRoot, "demo");

const created: string[] = [];

function makeTempWorkspace(
  options: { seedDemo?: boolean; tracker?: string; ledger?: string } = {},
): {
  base: string;
  dataRoot: string;
  trackerPath: string;
  ledgerPath: string;
} {
  const base = mkdtempSync(join(tmpdir(), "arsenal-writer-"));
  created.push(base);
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  const trackerPath = join(dataRoot, "data", "applications.md");
  const ledgerPath = join(dataRoot, "data", "status-log.tsv");

  if (options.seedDemo) {
    cpSync(demoDir, dataRoot, { recursive: true });
  }
  if (options.tracker !== undefined) {
    writeFileSync(trackerPath, options.tracker, "utf8");
  }
  if (options.ledger !== undefined) {
    writeFileSync(ledgerPath, options.ledger, "utf8");
  }
  return { base, dataRoot, trackerPath, ledgerPath };
}

afterEach(() => {
  while (created.length > 0) {
    const dir = created.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("sanitizeTrackerCell", () => {
  it("strips control characters, flattens newlines, and replaces pipes in pipe tables", () => {
    const raw = "  Line one\r\nLine two | extra | pipe\x00\x07\x1f\x7f  ";
    expect(sanitizeTrackerCell(raw, "|")).toBe("Line one Line two / extra / pipe");
  });

  it("neutralizes tabs in legacy TSV rows without altering pipes", () => {
    const raw = "First\tsecond\nthird | kept";
    expect(sanitizeTrackerCell(raw, "\t")).toBe("First second third | kept");
  });
});

describe("updateApplicationFile", () => {
  it("updates status and notes atomically, appends to status-log.tsv, and preserves untouched lines", () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const beforeLines = readFileSync(trackerPath, "utf8").split("\n");

    const res = updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      now: () => new Date(2026, 11, 19, 14, 30, 0),
      input: {
        id: "1",
        status: "interview",
        notes: "Recruiter confirmed panel\nNext step | system design",
        expectedStatus: "Applied",
        expectedNotes: "Fictional application. A demo recruiter sent a scheduling note.",
      },
    });

    expect(res.resolvedId).toBe("1");
    expect(res.trackerChanged).toBe(true);
    expect(res.statusLogged).toBe(true);

    const afterLines = readFileSync(trackerPath, "utf8").split("\n");
    expect(afterLines.length).toBe(beforeLines.length);
    for (let i = 0; i < beforeLines.length; i += 1) {
      if (i === 6) continue;
      expect(afterLines[i]).toBe(beforeLines[i]);
    }
    expect(afterLines[6]).toContain("| Interview |");
    expect(afterLines[6]).toContain("| Recruiter confirmed panel Next step / system design |");

    const ledgerLines = readFileSync(ledgerPath, "utf8").replace(/\n$/, "").split("\n");
    expect(ledgerLines.at(-1)).toBe("1\t2026-12-19\tApplied\tInterview\tweb\t");
  });

  it("preserves Windows CRLF line endings across both applications.md and status-log.tsv", () => {
    const crlfTracker = [
      "# Applications",
      "",
      "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|-----|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-03 | Northwind Labs | Direct | Platform Engineer | 4.4/5 | Applied | no | - | Initial note. |",
      "| 2 | 2026-11-06 | Paper Lantern | Direct | Product Analyst | 4.1/5 | Evaluated | no | - | Second note. |",
      "",
    ].join("\r\n");
    const crlfLedger = "1\t2026-11-03\t-\tApplied\tset-status\tFirst";
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({
      tracker: crlfTracker,
      ledger: crlfLedger,
    });

    updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      now: () => new Date(2026, 11, 19, 9, 0, 0),
      input: { id: "1", status: "Responded", notes: "Replied today." },
    });

    const updatedTracker = readFileSync(trackerPath, "utf8");
    expect(updatedTracker).toContain("\r\n");
    expect(updatedTracker.replace(/\r\n/g, "")).not.toContain("\n");
    expect(updatedTracker).toContain("| Responded | no | - | Replied today. |\r\n");

    const updatedLedger = readFileSync(ledgerPath, "utf8");
    expect(updatedLedger).toBe(
      "1\t2026-11-03\t-\tApplied\tset-status\tFirst\n1\t2026-12-19\tApplied\tResponded\tweb\t\n",
    );
  });

  it("creates status-log.tsv when missing and logs '-' for a non-canonical prior status", () => {
    const tracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 7 | 2026-11-10 | Cedar Works | Engineer | 4.0/5 | CustomStage | no | - | Note |",
      "",
    ].join("\n");
    const { dataRoot, ledgerPath } = makeTempWorkspace({ tracker });

    const res = updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      now: () => new Date(2026, 11, 19, 10, 0, 0),
      input: { id: "7", status: "Applied" },
    });

    expect(res.statusLogged).toBe(true);
    expect(readFileSync(ledgerPath, "utf8")).toBe("7\t2026-12-19\t-\tApplied\tweb\t\n");
  });

  it("does not append to status-log.tsv when only notes change", () => {
    const { dataRoot, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const ledgerBefore = readFileSync(ledgerPath, "utf8");

    const res = updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "3", notes: "Updated note only." },
    });

    expect(res.trackerChanged).toBe(true);
    expect(res.statusLogged).toBe(false);
    expect(readFileSync(ledgerPath, "utf8")).toBe(ledgerBefore);
  });

  it("rejects non-canonical status values", () => {
    const { dataRoot } = makeTempWorkspace({ seedDemo: true });
    expect(() =>
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "1", status: "NotARealStatus" },
      }),
    ).toThrow(ApplicationWriteError);
  });

  it("rejects stale expectedStatus or expectedNotes with 409 conflict without mutating disk", () => {
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    const before = readFileSync(trackerPath, "utf8");

    let caught: unknown;
    try {
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: {
          id: "1",
          status: "Offer",
          expectedStatus: "Evaluated",
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ApplicationWriteError);
    expect((caught as ApplicationWriteError).status).toBe(409);
    expect((caught as ApplicationWriteError).code).toBe("conflict");
    expect(readFileSync(trackerPath, "utf8")).toBe(before);
  });

  it("rejects ambiguous bare duplicate numbers with 409 and edits cleanly by exact row key", () => {
    const dupTracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 9 | 2026-11-01 | Alpha Corp | Engineer | 4.0/5 | Applied | no | - | First row |",
      "| 9 | 2026-11-02 | Beta Corp | Analyst | 3.8/5 | Evaluated | no | - | Second row |",
      "",
    ].join("\n");
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ tracker: dupTracker });

    let caught: unknown;
    try {
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "9", status: "Interview" },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApplicationWriteError);
    expect((caught as ApplicationWriteError).status).toBe(409);
    expect((caught as ApplicationWriteError).code).toBe("ambiguous_row");

    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
      const betaRow = wsDb.db
        .prepare("SELECT id FROM main.applications WHERE company = ?")
        .get("Beta Corp") as { id: string } | undefined;
      expect(betaRow?.id).toMatch(/^9~[0-9a-f]{12}$/);

      const res = updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: betaRow!.id, status: "Interview", notes: "Beta note" },
      });
      expect(res.trackerChanged).toBe(true);
      expect(res.statusLogged).toBe(false);
    } finally {
      wsDb.close();
    }

    const updated = readFileSync(trackerPath, "utf8");
    expect(updated).toContain("| Alpha Corp | Engineer | 4.0/5 | Applied | no | - | First row |");
    expect(updated).toContain("| Beta Corp | Analyst | 3.8/5 | Interview | no | - | Beta note |");
    expect(() => readFileSync(ledgerPath, "utf8")).toThrow();
  });

  it("refuses to write when status-log.tsv is a symlink escaping dataRoot", () => {
    if (process.platform === "win32") return;
    const { base, dataRoot, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const outsideFile = join(base, "outside.tsv");
    writeFileSync(outsideFile, "", "utf8");
    rmSync(ledgerPath, { force: true });
    symlinkSync(outsideFile, ledgerPath);

    let caught: unknown;
    try {
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "1", status: "Offer" },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApplicationWriteError);
    expect((caught as ApplicationWriteError).status).toBe(403);
    expect(readFileSync(outsideFile, "utf8")).toBe("");
  });

  it("serializes concurrent updateApplication calls without losing writes", async () => {
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    const queue = createWriteQueue();
    try {
      syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
      const updates = [
        updateApplication({
          db: wsDb.db,
          dataRoot,
          engineDir,
          env: {},
          queue,
          input: { id: "1", notes: "Concurrent note 1" },
        }),
        updateApplication({
          db: wsDb.db,
          dataRoot,
          engineDir,
          env: {},
          queue,
          input: { id: "2", notes: "Concurrent note 2" },
        }),
        updateApplication({
          db: wsDb.db,
          dataRoot,
          engineDir,
          env: {},
          queue,
          input: { id: "3", status: "Applied", notes: "Concurrent note 3" },
        }),
        updateApplication({
          db: wsDb.db,
          dataRoot,
          engineDir,
          env: {},
          queue,
          input: { id: "4", notes: "Concurrent note 4" },
        }),
        updateApplication({
          db: wsDb.db,
          dataRoot,
          engineDir,
          env: {},
          queue,
          input: { id: "5", notes: "Concurrent note 5" },
        }),
      ];

      const results = await Promise.all(updates);
      expect(results.map((r) => r.item.notes)).toEqual([
        "Concurrent note 1",
        "Concurrent note 2",
        "Concurrent note 3",
        "Concurrent note 4",
        "Concurrent note 5",
      ]);

      const disk = readFileSync(trackerPath, "utf8");
      for (let i = 1; i <= 5; i += 1) {
        expect(disk).toContain(`Concurrent note ${i}`);
      }
      expect(MAX_NOTES_LENGTH).toBe(2000);
    } finally {
      wsDb.close();
    }
  });
});
