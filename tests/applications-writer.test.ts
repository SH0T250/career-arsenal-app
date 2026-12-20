import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { queryApplicationDetail } from "../arsenal/src/applications/query.ts";
import { computeRowRevision, TIE_BREAKER_ID_RE } from "../arsenal/src/applications/readers.ts";
import {
  ApplicationWriteError,
  computeTrackerLockDir,
  createWriteQueue,
  MAX_NOTES_LENGTH,
  recoverPendingApplicationTransaction,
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
    expect(sanitizeTrackerCell(raw)).toBe("Line one Line two / extra / pipe");
  });
});

describe("updateApplicationFile", () => {
  it("updates status and notes atomically, appends to status-log.tsv, and preserves untouched lines", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const beforeLines = readFileSync(trackerPath, "utf8").split("\n");

    const res = await updateApplicationFile({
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

  it("preserves Windows CRLF line endings across both applications.md and status-log.tsv", async () => {
    const crlfTracker = [
      "# Applications",
      "",
      "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|-----|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-03 | Northwind Labs | Direct | Platform Engineer | 4.4/5 | Applied | no | - | Initial note. |",
      "| 2 | 2026-11-06 | Paper Lantern | Direct | Product Analyst | 4.1/5 | Evaluated | no | - | Second note. |",
      "",
    ].join("\r\n");
    // Real CRLF ledger with an unterminated final row to test both CRLF preservation and newline termination.
    const crlfLedger =
      "1\t2026-11-03\t-\tApplied\tset-status\tFirst\r\n2\t2026-11-06\t-\tEvaluated\tset-status\tSecond";
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({
      tracker: crlfTracker,
      ledger: crlfLedger,
    });

    await updateApplicationFile({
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
      "1\t2026-11-03\t-\tApplied\tset-status\tFirst\r\n2\t2026-11-06\t-\tEvaluated\tset-status\tSecond\r\n1\t2026-12-19\tApplied\tResponded\tweb\t\r\n",
    );
  });

  it("matches reader row extraction for rows after headings and ignores malformed # cells like 3a", async () => {
    const tracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 3 | 2026-11-01 | Main Corp | Engineer | 4.0/5 | Applied | no | - | Main note |",
      "| 3a | 2026-11-02 | Bad Num Corp | Engineer | 3.5/5 | Applied | no | - | Ignored by reader |",
      "",
      "## Archive",
      "",
      "| 8 | 2026-10-15 | Archive Corp | Analyst | 3.9/5 | Evaluated | no | - | Under heading |",
      "",
    ].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker });

    // Row #3 must NOT collide with malformed "| 3a |".
    const r3 = await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "3", notes: "Updated main" },
    });
    expect(r3.trackerChanged).toBe(true);

    // Row #8 under "## Archive" must be editable just as readers.ts indexes it.
    const r8 = await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "8", status: "Applied", notes: "Reopened from archive" },
    });
    expect(r8.trackerChanged).toBe(true);

    const disk = readFileSync(trackerPath, "utf8");
    expect(disk).toContain(
      "| 3 | 2026-11-01 | Main Corp | Engineer | 4.0/5 | Applied | no | - | Updated main |",
    );
    expect(disk).toContain(
      "| 8 | 2026-10-15 | Archive Corp | Analyst | 3.9/5 | Applied | no | - | Reopened from archive |",
    );
  });

  it("preserves legacy annotation text after a status date when updating status only", async () => {
    const tracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 5 | 2026-11-01 | Cedar Labs | Architect | 4.3/5 | Applied 2026-11-01 via referral | no | - | Initial note |",
      "",
    ].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker });

    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      now: () => new Date(2026, 11, 19, 12, 0, 0),
      input: { id: "5", status: "Interview" },
    });

    const disk = readFileSync(trackerPath, "utf8");
    expect(disk).toContain(
      "| Interview | no | - | Applied 2026-11-01 via referral; Initial note |",
    );
  });

  it("creates status-log.tsv when missing and logs '-' for a non-canonical prior status", async () => {
    const tracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 7 | 2026-11-10 | Cedar Works | Engineer | 4.0/5 | CustomStage | no | - | Note |",
      "",
    ].join("\n");
    const { dataRoot, ledgerPath } = makeTempWorkspace({ tracker });

    const res = await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      now: () => new Date(2026, 11, 19, 10, 0, 0),
      input: { id: "7", status: "Applied" },
    });

    expect(res.statusLogged).toBe(true);
    expect(readFileSync(ledgerPath, "utf8")).toBe("7\t2026-12-19\t-\tApplied\tweb\t\n");
  });

  it("does not append to status-log.tsv when only notes change", async () => {
    const { dataRoot, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const ledgerBefore = readFileSync(ledgerPath, "utf8");

    const res = await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "3", notes: "Updated note only." },
    });

    expect(res.trackerChanged).toBe(true);
    expect(res.statusLogged).toBe(false);
    expect(readFileSync(ledgerPath, "utf8")).toBe(ledgerBefore);
  });

  it("rejects non-canonical status values and sanitized notes exceeding MAX_NOTES_LENGTH", async () => {
    const { dataRoot } = makeTempWorkspace({ seedDemo: true });
    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "1", status: "NotARealStatus" },
      }),
    ).rejects.toThrow(ApplicationWriteError);

    // 1000 pipes expand to 3000 chars (" / ") after sanitization -> rejected with 400.
    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "1", notes: "a|".repeat(900) },
      }),
    ).rejects.toMatchObject({ status: 400, code: "bad_body" });
  });

  it("rejects stale expectedStatus or expectedNotes with 409 conflict without mutating disk", async () => {
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    const before = readFileSync(trackerPath, "utf8");

    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: {
          id: "1",
          status: "Offer",
          expectedStatus: "Evaluated",
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });

    expect(readFileSync(trackerPath, "utf8")).toBe(before);
  });

  it("rejects ambiguous bare duplicate numbers and identical-content duplicates, while allowing distinct duplicate keys", async () => {
    const dupTracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 9 | 2026-11-01 | Alpha Corp | Engineer | 4.0/5 | Applied | no | - | First row |",
      "| 9 | 2026-11-02 | Beta Corp | Analyst | 3.8/5 | Evaluated | no | - | Second row |",
      "| 10 | 2026-11-03 | Twin Corp | Engineer | 4.0/5 | Applied | no | - | Copy A |",
      "| 10 | 2026-11-03 | Twin Corp | Engineer | 4.0/5 | Applied | no | - | Copy B |",
      "",
    ].join("\n");
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ tracker: dupTracker });

    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "9", status: "Interview" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "ambiguous_row" });

    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
      const betaRow = wsDb.db
        .prepare("SELECT id FROM main.applications WHERE company = ?")
        .get("Beta Corp") as { id: string } | undefined;
      expect(betaRow?.id).toMatch(/^9~[0-9a-f]{12}$/);

      // Status changes on duplicate tracker numbers are rejected because status-log.tsv keys by number.
      await expect(
        updateApplicationFile({
          dataRoot,
          engineDir,
          env: {},
          input: { id: betaRow!.id, status: "Interview", notes: "Beta note" },
        }),
      ).rejects.toMatchObject({ status: 409, code: "ambiguous_row" });

      // Notes-only edits on a distinct duplicate row still succeed cleanly.
      const res = await updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: betaRow!.id, notes: "Beta note" },
      });
      expect(res.trackerChanged).toBe(true);
      expect(res.statusLogged).toBe(false);

      // Identical-content duplicates have order-dependent tie-breakers and must fail with 409.
      const twinRows = wsDb.db
        .prepare("SELECT id FROM main.applications WHERE company = ? ORDER BY id ASC")
        .all("Twin Corp") as Array<{ id: string }>;
      expect(twinRows.length).toBe(2);
      await expect(
        updateApplicationFile({
          dataRoot,
          engineDir,
          env: {},
          input: { id: twinRows[0]!.id, notes: "Should fail" },
        }),
      ).rejects.toMatchObject({ status: 409, code: "ambiguous_row" });
    } finally {
      wsDb.close();
    }

    const updated = readFileSync(trackerPath, "utf8");
    expect(updated).toContain("| Alpha Corp | Engineer | 4.0/5 | Applied | no | - | First row |");
    expect(updated).toContain("| Beta Corp | Analyst | 3.8/5 | Evaluated | no | - | Beta note |");
    expect(() => readFileSync(ledgerPath, "utf8")).toThrow();
  });

  it("rolls back applications.md if status-log.tsv write fails after tracker rename", async () => {
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    const before = readFileSync(trackerPath, "utf8");

    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "1", status: "Offer", notes: "Should roll back" },
        onBeforeLedgerWrite: () => {
          throw new Error("Simulated ledger I/O failure");
        },
      }),
    ).rejects.toMatchObject({ status: 500, code: "ledger_write_failed" });

    // Tracker must be restored byte-for-byte to its prior content.
    expect(readFileSync(trackerPath, "utf8")).toBe(before);
  });

  it("refuses to write inside engineDir", async () => {
    const base = mkdtempSync(join(tmpdir(), "arsenal-engine-guard-"));
    created.push(base);
    const fakeEngine = join(base, "engine");
    mkdirSync(join(fakeEngine, "templates"), { recursive: true });
    mkdirSync(join(fakeEngine, "data"), { recursive: true });
    cpSync(join(engineDir, "templates", "states.yml"), join(fakeEngine, "templates", "states.yml"));
    cpSync(join(demoDir, "data", "applications.md"), join(fakeEngine, "data", "applications.md"));

    await expect(
      updateApplicationFile({
        dataRoot: fakeEngine,
        engineDir: fakeEngine,
        env: {},
        input: { id: "1", status: "Offer" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "protected_path" });
  });

  it("refuses to write when status-log.tsv is a symlink escaping dataRoot or aliasing tracker", async () => {
    if (process.platform === "win32") return;
    const { base, dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const outsideFile = join(base, "outside.tsv");
    writeFileSync(outsideFile, "", "utf8");
    rmSync(ledgerPath, { force: true });
    symlinkSync(outsideFile, ledgerPath);

    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "1", status: "Offer" },
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(readFileSync(outsideFile, "utf8")).toBe("");

    // Symlink status-log.tsv directly to applications.md (coincident target) -> 409.
    rmSync(ledgerPath, { force: true });
    symlinkSync(trackerPath, ledgerPath);
    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "1", status: "Offer" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "workspace_error" });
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

  it("clears Notes on a row without a closing pipe without dropping the row from the index", async () => {
    const tracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes",
      "|---|------|---------|------|-------|--------|-----|--------|------",
      "| 1 | 2026-11-03 | Northwind Labs | Engineer | 4.4/5 | Applied | no | - | Existing note",
      "",
    ].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker });
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    const queue = createWriteQueue();
    try {
      syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
      const updated = await updateApplication({
        db: wsDb.db,
        dataRoot,
        engineDir,
        env: {},
        queue,
        input: { id: "1", notes: "" },
      });
      expect(updated.item.id).toBe("1");
      expect(updated.item.notes).toBe("");
      expect(readFileSync(trackerPath, "utf8")).toContain("| Applied | no | - | |");
    } finally {
      wsDb.close();
    }
  });

  it("rejects stale expectedRevision even when another posting reuses the same tracker number with identical status and notes", async () => {
    const original = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Original Co | Engineer | 4.0/5 | Applied | no | - | Same note |",
      "",
    ].join("\n");
    const replaced = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Different Co | Engineer | 4.0/5 | Applied | no | - | Same note |",
      "",
    ].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker: original });
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
      const row = wsDb.db
        .prepare("SELECT alias, status_raw, notes FROM main.applications WHERE id = '1'")
        .get() as { alias: string; status_raw: string; notes: string };
      const oldRevision = computeRowRevision(row.alias, row.status_raw, row.notes);

      // External edit replaces #1 with a different company keeping the same status & notes.
      writeFileSync(trackerPath, replaced, "utf8");

      await expect(
        updateApplicationFile({
          dataRoot,
          engineDir,
          env: {},
          input: { id: "1", status: "Offer", expectedRevision: oldRevision },
        }),
      ).rejects.toMatchObject({ status: 409, code: "conflict" });
    } finally {
      wsDb.close();
    }
  });

  it("preserves legacy annotation text after a status date on combined status + notes edits too", async () => {
    const tracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 5 | 2026-11-01 | Cedar Labs | Architect | 4.3/5 | Applied 2026-11-01 via referral | no | - | Old note |",
      "",
    ].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker });

    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      now: () => new Date(2026, 11, 19, 12, 0, 0),
      input: { id: "5", status: "Interview", notes: "Scheduled panel" },
    });

    const disk = readFileSync(trackerPath, "utf8");
    expect(disk).toContain(
      "| Interview | no | - | Applied 2026-11-01 via referral; Scheduled panel |",
    );
  });

  it("appends a newline before new ledger entry when status-log.tsv ends with a lone CR and rejects invalid UTF-8", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({
      seedDemo: true,
      ledger: "1\t2026-11-03\t-\tApplied\tset-status\tFirst\r",
    });

    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      now: () => new Date(2026, 11, 19, 12, 0, 0),
      input: { id: "1", status: "Responded" },
    });
    expect(readFileSync(ledgerPath, "utf8")).toBe(
      "1\t2026-11-03\t-\tApplied\tset-status\tFirst\r\n1\t2026-12-19\tApplied\tResponded\tweb\t\n",
    );

    // Invalid UTF-8 bytes in tracker are rejected cleanly before mutating anything.
    writeFileSync(trackerPath, Buffer.from([0xff, 0xfe, 0x00]));
    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "1", status: "Offer" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "invalid_encoding" });
  });

  it("computes deterministic cross-process tracker lock dir under tmpdir", () => {
    const { trackerPath } = makeTempWorkspace({ seedDemo: true });
    const lockA = computeTrackerLockDir(trackerPath, {});
    const lockB = computeTrackerLockDir(trackerPath, {});
    expect(lockA).toBe(lockB);
    expect(lockA.endsWith(".lock")).toBe(true);
  });

  it("preserves UTF-8 BOM on applications.md and keeps compact trailing backslashes unambiguous", async () => {
    const bomTracker =
      "\uFEFF| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n" +
      "|---|------|---------|------|-------|--------|-----|--------|-------|\n" +
      "|1|2026-11-01|Compact Co|Engineer|4.0/5|Applied|no|-|Note|\n";
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker: bomTracker });

    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: {
        id: "1",
        notes: "Path C:\\work\\",
        expectedStatus: "Applied",
        expectedNotes: "Note",
      },
    });

    const raw = readFileSync(trackerPath);
    // Leading UTF-8 BOM bytes (EF BB BF) remain intact.
    expect(raw[0]).toBe(0xef);
    expect(raw[1]).toBe(0xbb);
    expect(raw[2]).toBe(0xbf);
    // Trailing backslash gets a separating space before "|" so it never escapes the delimiter.
    expect(raw.toString("utf8")).toContain("|Path C:\\work\\ |");
  });

  it("rejects cross-folder tracker symlinks so browser and CLI ledgers cannot diverge", async () => {
    if (process.platform === "win32") return;
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    const altDir = join(dataRoot, "archive");
    mkdirSync(altDir, { recursive: true });
    const realTarget = join(altDir, "applications.md");
    cpSync(trackerPath, realTarget);
    rmSync(trackerPath, { force: true });
    symlinkSync(realTarget, trackerPath);

    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: {
          id: "1",
          status: "Offer",
          expectedStatus: "Applied",
          expectedNotes: "Fictional application. A demo recruiter sent a scheduling note.",
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: "workspace_error" });
  });

  it("rejects stale expectedNotes with current expectedStatus", async () => {
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    const before = readFileSync(trackerPath, "utf8");

    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: {
          id: "1",
          notes: "New note",
          expectedStatus: "Applied",
          expectedNotes: "Stale notes value",
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });

    expect(readFileSync(trackerPath, "utf8")).toBe(before);
  });

  it("ignores numbered rows outside tracker tables and uses each tracker table's own column map", async () => {
    const multiTable = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Alpha Co | Engineer | 4.2/5 | Applied | no | - | Alpha note |",
      "",
      "## Summary metrics",
      "| Metric | Count |",
      "|---|---|",
      "| 99 | 42 |",
      "",
      "## Secondary tracker",
      "| # | Company | Role | Notes | Status | Date | Score | PDF | Report |",
      "|---|---------|------|-------|--------|------|-------|-----|--------|",
      "| 2 | Beta Co | Lead | Beta note | Evaluated | 2026-11-02 | 4.5/5 | no | - |",
      "",
    ].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker: multiTable });

    // Row 99 is in an unrelated summary table and must not be editable.
    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "99", status: "Applied" },
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });

    // Row 2 is in a second tracker table with reordered columns (Notes before Status).
    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "2", status: "Applied", notes: "Updated beta" },
    });

    const updated = readFileSync(trackerPath, "utf8");
    expect(updated).toContain(
      "| 2 | Beta Co | Lead | Updated beta | Applied | 2026-11-02 | 4.5/5 | no | - |",
    );
    expect(updated).toContain("| 99 | 42 |");
  });

  it("detects in-place external edits before commit and refuses to overwrite", async () => {
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    let externalText = "";

    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "1", notes: "Web edit" },
        onBeforeTrackerWrite: () => {
          const current = readFileSync(trackerPath, "utf8");
          externalText = current.replace("demo recruiter", "external editor");
          writeFileSync(trackerPath, externalText, "utf8");
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });

    expect(readFileSync(trackerPath, "utf8")).toBe(externalText);
  });

  it("refuses rollback if applications.md was externally modified after tracker commit", async () => {
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    let externalOverride = "";

    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "1", status: "Offer" },
        onBeforeLedgerWrite: () => {
          const committed = readFileSync(trackerPath, "utf8");
          externalOverride = committed + "\n<!-- external edit -->\n";
          writeFileSync(trackerPath, externalOverride, "utf8");
          throw new Error("Simulated ledger failure after external edit");
        },
      }),
    ).rejects.toMatchObject({ status: 500, code: "partial_commit" });

    expect(readFileSync(trackerPath, "utf8")).toBe(externalOverride);
  });

  it("recovers an interrupted two-file commit from .applications-tx.json on the next locked write", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const original = readFileSync(trackerPath, "utf8");
    const committed = original.replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committed, "utf8");

    const { createHash } = await import("node:crypto");
    const sha = createHash("sha256").update(Buffer.from(committed, "utf8")).digest("hex");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: sha,
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
      }),
      "utf8",
    );

    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "1", notes: "Follow-up note" },
    });

    const ledger = readFileSync(ledgerPath, "utf8");
    expect(ledger).toContain("1\t2026-12-19\tApplied\tInterview\tweb\t");
    expect(() => readFileSync(journalPath, "utf8")).toThrow();
  });

  it("refuses to erase a legacy status annotation when the tracker table has no Notes column", async () => {
    const noNotesTracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report |",
      "|---|------|---------|------|-------|--------|-----|--------|",
      "| 1 | 2026-11-01 | Legacy Co | Engineer | 4.0/5 | Evaluated 2026-11-02 referred by Sam | no | - |",
      "",
    ].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker: noNotesTracker });

    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "1", status: "Applied" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "missing_column" });

    expect(readFileSync(trackerPath, "utf8")).toBe(noNotesTracker);
  });

  it("does not write workspace paths into shared lock owner.json metadata", async () => {
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    const lockDir = computeTrackerLockDir(trackerPath, {}, engineDir);
    let capturedOwner = "";

    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "1", notes: "Check lock owner" },
      onBeforeTrackerWrite: () => {
        capturedOwner = readFileSync(join(lockDir, "owner.json"), "utf8");
      },
    });

    expect(capturedOwner).toContain('"source": "web"');
    expect(capturedOwner).not.toContain(dataRoot);
    expect(capturedOwner).not.toContain("applications.md");
  });

  it("does not duplicate an already-committed ledger row during crash recovery and ignores invalid stagedLedgerName", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const original = readFileSync(trackerPath, "utf8");
    const committed = original.replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committed, "utf8");

    const existingRow = "1\t2026-12-19\tApplied\tInterview\tweb\t";
    writeFileSync(ledgerPath, existingRow + "\n", "utf8");

    const { createHash } = await import("node:crypto");
    const sha = createHash("sha256").update(Buffer.from(committed, "utf8")).digest("hex");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    // Even if stagedLedgerName tries to point at applications.md, schema rejects it and never deletes it.
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: sha,
        ledgerName: "status-log.tsv",
        ledgerRow: existingRow,
        stagedLedgerName: "applications.md",
      }),
      "utf8",
    );

    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "1", notes: "No duplicate log" },
    });

    // Tracker still exists and ledger row was NOT duplicated.
    expect(readFileSync(trackerPath, "utf8")).toContain("No duplicate log");
    // Now test a valid journal where the row is ALREADY present in status-log.tsv (trailing tab preserved!).
    const updatedTracker = readFileSync(trackerPath, "utf8");
    const updatedSha = createHash("sha256")
      .update(Buffer.from(updatedTracker, "utf8"))
      .digest("hex");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: updatedSha,
        ledgerName: "status-log.tsv",
        ledgerRow: existingRow,
      }),
      "utf8",
    );

    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "1", notes: "Still no duplicate" },
    });

    const ledgerLines = readFileSync(ledgerPath, "utf8")
      .split("\n")
      .filter((line) => line.length > 0);
    expect(ledgerLines).toEqual([existingRow]);
  });

  it("ignores tracker-shaped rows inside fenced code blocks and normalizes tabs in notes", async () => {
    const fencedTracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | no | - | Real note |",
      "",
      "```markdown",
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Example Co | Example | 4.0/5 | Applied | no | - | Example |",
      "```",
      "",
    ].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker: fencedTracker });

    // The CLI scans fenced lines too, so the fenced example makes #1 ambiguous
    // for bare-number ids. The full row alias still edits notes safely.
    const { extractTrackerTableRows } = await import("../arsenal/src/applications/readers.ts");
    const realAlias = extractTrackerTableRows(fencedTracker.split("\n")).rows.find(
      (row) => row.company === "Real Co",
    )!.alias;
    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: realAlias, notes: "Tab\there" },
    });

    const updated = readFileSync(trackerPath, "utf8");
    expect(updated).toContain("| Real Co | Engineer | 4.2/5 | Applied | no | - | Tab here |");
    expect(updated).toContain("| Example Co | Example | 4.0/5 | Applied | no | - | Example |");
  });

  it("refuses to edit rows containing escaped pipes so shifted columns are never overwritten", async () => {
    const escapedTracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Alpha \\| Beta | Engineer | 4.2/5 | Applied | no | - | Note |",
      "",
    ].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker: escapedTracker });

    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "1", status: "Interview" },
      }),
    ).rejects.toMatchObject({ status: 409, code: "uneditable_row" });

    expect(readFileSync(trackerPath, "utf8")).toBe(escapedTracker);
  });

  it("does not misclassify an all-digit 12-hex row hash as a tie-breaker and respects writable: false", () => {
    expect(TIE_BREAKER_ID_RE.test("12~483920175562")).toBe(false);
    expect(TIE_BREAKER_ID_RE.test("12~483920175562~2")).toBe(true);

    const { dataRoot } = makeTempWorkspace({ seedDemo: true });
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
      const writableDetail = queryApplicationDetail(wsDb.db, {
        rawQuery: { id: "1" },
        writable: true,
      });
      expect(writableDetail?.item.canEditStatus).toBe(true);
      expect(writableDetail?.item.canEditNotes).toBe(true);

      const readonlyDetail = queryApplicationDetail(wsDb.db, {
        rawQuery: { id: "1" },
        writable: false,
      });
      expect(readonlyDetail?.item.canEditStatus).toBe(false);
      expect(readonlyDetail?.item.canEditNotes).toBe(false);
    } finally {
      wsDb.close();
    }
  });

  it("replays an interrupted transaction on startup via recoverPendingApplicationTransaction", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const committed = readFileSync(trackerPath, "utf8").replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committed, "utf8");

    const { createHash } = await import("node:crypto");
    const sha = createHash("sha256").update(Buffer.from(committed, "utf8")).digest("hex");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: sha,
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
      }),
      "utf8",
    );

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });

    expect(readFileSync(ledgerPath, "utf8")).toContain("1\t2026-12-19\tApplied\tInterview\tweb\t");
    expect(() => readFileSync(journalPath, "utf8")).toThrow();
  });

  it("allows clearing Notes and subsequent edits on a row without a closing pipe", async () => {
    const noClosingPipe = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | NoPipe Co | Engineer | 4.2/5 | Applied | no | - | Initial note",
      "",
    ].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker: noClosingPipe });

    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "1", notes: "" },
    });

    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "1", notes: "Second edit works" },
    });
    expect(readFileSync(trackerPath, "utf8")).toContain("Second edit works");
  });

  it("ignores unrelated GFM tables whose separator omits a closing pipe", async () => {
    const trackerWithGfm = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | no | - | Note |",
      "",
      "| Metric | Count",
      "| --- | ---",
      "| 88 | 12",
      "",
    ].join("\n");
    const { dataRoot } = makeTempWorkspace({ tracker: trackerWithGfm });

    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "88", status: "Applied" },
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("replays a repeated same-day status transition when ledger is still at pre-commit baseline", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const existingRow = "1\t2026-12-19\tApplied\tInterview\tweb\t";
    const baselineLedger = existingRow + "\n";
    writeFileSync(ledgerPath, baselineLedger, "utf8");

    const committed = readFileSync(trackerPath, "utf8").replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committed, "utf8");

    const { createHash } = await import("node:crypto");
    const trackerSha = createHash("sha256").update(Buffer.from(committed, "utf8")).digest("hex");
    const beforeLedgerBuf = Buffer.from(baselineLedger, "utf8");
    const beforeLedgerSha = createHash("sha256").update(beforeLedgerBuf).digest("hex");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: trackerSha,
        ledgerName: "status-log.tsv",
        ledgerRow: existingRow,
        beforeLedgerSha256: beforeLedgerSha,
        beforeLedgerBytesLen: beforeLedgerBuf.length,
      }),
      "utf8",
    );

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });

    const lines = readFileSync(ledgerPath, "utf8")
      .split("\n")
      .filter((line) => line.length > 0);
    expect(lines).toEqual([existingRow, existingRow]);
  });
});

describe("round 7 recovery and confinement hardening", () => {
  const sha = async (text: string): Promise<string> => {
    const { createHash } = await import("node:crypto");
    return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
  };

  async function aliasOfRow1(trackerPath: string): Promise<string> {
    const { extractTrackerTableRows } = await import("../arsenal/src/applications/readers.ts");
    const lines = readFileSync(trackerPath, "utf8").split(/\r?\n/);
    const row = extractTrackerTableRows(lines).rows.find((r) => r.num === 1);
    if (row === undefined) throw new Error("row 1 missing");
    return row.alias;
  }

  it("quarantines the stale intent journal when recovery cannot prove whether the tracker commit landed", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const original = readFileSync(trackerPath, "utf8");
    const committed = original.replace("| Applied |", "| Interview |");
    // A later CLI edit moved the row on to a third status, so recovery cannot tell
    // whether the interrupted web commit landed before that edit.
    const thirdState = original.replace("| Applied |", "| Offer |");
    writeFileSync(trackerPath, thirdState, "utf8");
    const ledgerBefore = readFileSync(ledgerPath, "utf8");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: await sha(committed),
        targetAlias: await aliasOfRow1(trackerPath),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: await sha(ledgerBefore),
        beforeLedgerBytesLen: Buffer.byteLength(ledgerBefore, "utf8"),
      }),
      "utf8",
    );

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });

    expect(() => readFileSync(journalPath, "utf8")).toThrow();
    expect(
      readdirSync(dirname(journalPath)).filter((name) =>
        name.startsWith(".applications-tx.unresolved."),
      ),
    ).toHaveLength(1);
    expect(readFileSync(ledgerPath, "utf8")).toBe(ledgerBefore);
    expect(readFileSync(trackerPath, "utf8")).toBe(thirdState);
  });

  it("quarantines the stale intent journal when a later edit changed notes, since the row status is not proof", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const original = readFileSync(trackerPath, "utf8");
    const committed = original.replace("| Applied |", "| Interview |");
    const editedLater = committed.replace(
      "Fictional application. A demo recruiter sent a scheduling note.",
      "CLI changed the note later.",
    );
    expect(editedLater).not.toBe(committed);
    writeFileSync(trackerPath, editedLater, "utf8");
    const ledgerBefore = readFileSync(ledgerPath, "utf8");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: await sha(committed),
        targetAlias: await aliasOfRow1(trackerPath),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: await sha(ledgerBefore),
        beforeLedgerBytesLen: Buffer.byteLength(ledgerBefore, "utf8"),
      }),
      "utf8",
    );

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });

    expect(() => readFileSync(journalPath, "utf8")).toThrow();
    expect(
      readdirSync(dirname(journalPath)).filter((name) =>
        name.startsWith(".applications-tx.unresolved."),
      ),
    ).toHaveLength(1);
    expect(readFileSync(ledgerPath, "utf8")).toBe(ledgerBefore);
  });

  it("quarantines the stale intent journal when the row still shows the pre-edit status, since that is not proof", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const original = readFileSync(trackerPath, "utf8");
    const committed = original.replace("| Applied |", "| Interview |");
    const ledgerBefore = readFileSync(ledgerPath, "utf8");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: await sha(committed),
        targetAlias: await aliasOfRow1(trackerPath),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: await sha(ledgerBefore),
        beforeLedgerBytesLen: Buffer.byteLength(ledgerBefore, "utf8"),
      }),
      "utf8",
    );

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });

    expect(() => readFileSync(journalPath, "utf8")).toThrow();
    expect(
      readdirSync(dirname(journalPath)).filter((name) =>
        name.startsWith(".applications-tx.unresolved."),
      ),
    ).toHaveLength(1);
    expect(readFileSync(ledgerPath, "utf8")).toBe(ledgerBefore);
  });

  it("restores the process working directory after anchored commits", async () => {
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    const before = process.cwd();
    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "1", status: "Interview", notes: "Anchored write" },
    });
    expect(process.cwd()).toBe(before);
    expect(readFileSync(trackerPath, "utf8")).toContain("Anchored write");
  });

  it("ignores unrelated tables whose separator uses single hyphens", async () => {
    const tracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | no | - | Note |",
      "",
      "| Metric | Count |",
      "| :- | -: |",
      "| 88 | 12 |",
      "",
    ].join("\n");
    const { dataRoot } = makeTempWorkspace({ tracker });
    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "88", status: "Applied" },
      }),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });
});

describe("round 8 review fixes", () => {
  const header = [
    "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
    "|---|------|---------|------|-------|--------|-----|--------|-------|",
    "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | no | - | Note |",
  ];

  it("keeps a tracker row editable when a bare --- horizontal rule follows it", async () => {
    const tracker = [...header, "", "---", "", "Some text.", ""].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker });
    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "1", notes: "Still editable" },
    });
    expect(readFileSync(trackerPath, "utf8")).toContain("Still editable");
  });

  it("ignores numbered rows in unrelated GFM tables whose header omits the leading pipe", async () => {
    const tracker = [
      ...header,
      "",
      "Metric | Count | Status",
      "--- | --- | ---",
      "| 88 | 12 | Applied",
      "77 | 3 | Applied",
      "",
    ].join("\n");
    const { dataRoot } = makeTempWorkspace({ tracker });
    for (const id of ["88", "77"]) {
      await expect(
        updateApplicationFile({
          dataRoot,
          engineDir,
          env: {},
          input: { id, status: "Interview" },
        }),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
    }
  });

  it("quarantines the stale intent journal instead of duplicating when the ledger baseline was rewritten", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const committed = readFileSync(trackerPath, "utf8").replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committed, "utf8");
    const row = "1\t2026-12-19\tApplied\tInterview\tweb\t";
    const baseline = "9\t2026-12-01\tApplied\tInterview\tweb\t\n";
    // Ledger append landed, then an earlier line was edited by hand.
    writeFileSync(ledgerPath, "9\t2026-12-02\tApplied\tInterview\tweb\t\n" + row + "\n", "utf8");
    const { createHash } = await import("node:crypto");
    const digest = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: digest(committed),
        ledgerName: "status-log.tsv",
        ledgerRow: row,
        beforeLedgerSha256: digest(baseline),
        beforeLedgerBytesLen: Buffer.byteLength(baseline, "utf8"),
        afterLedgerSha256: digest(baseline + row + "\n"),
      }),
      "utf8",
    );

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });

    const lines = readFileSync(ledgerPath, "utf8")
      .split("\n")
      .filter((line) => line.length > 0);
    expect(lines.filter((line) => line === row)).toHaveLength(1);
    expect(() => readFileSync(journalPath, "utf8")).toThrow();
    expect(
      readdirSync(dirname(journalPath)).filter((name) =>
        name.startsWith(".applications-tx.unresolved."),
      ),
    ).toHaveLength(1);

    // A later status change is not blocked by the quarantined stale intent.
    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "1", status: "Offer" },
    });
    expect(readFileSync(trackerPath, "utf8")).toContain("| Offer |");
    expect(() => readFileSync(journalPath, "utf8")).toThrow();
    expect(
      readdirSync(dirname(journalPath)).filter((name) =>
        name.startsWith(".applications-tx.unresolved."),
      ),
    ).toHaveLength(1);
  });

  it("never deletes a tracker that is itself named .applications-tx.json", async () => {
    const { base, dataRoot } = makeTempWorkspace({ seedDemo: true });
    const oddTracker = join(dataRoot, "data", ".applications-tx.json");
    writeFileSync(oddTracker, readFileSync(join(dataRoot, "data", "applications.md"), "utf8"));
    const before = readFileSync(oddTracker, "utf8");
    await recoverPendingApplicationTransaction({
      dataRoot,
      engineDir,
      env: { CAREER_OPS_TRACKER: oddTracker },
    });
    expect(readFileSync(oddTracker, "utf8")).toBe(before);
    expect(base.length).toBeGreaterThan(0);
  });
});

describe("round 9 review fixes", () => {
  it("ignores full-width numbered rows in unrelated tables whose delimiter omits outer pipes", async () => {
    const tracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | no | - | Note |",
      "",
      "# | Date | Company | Role | Score | Status | PDF | Report | Notes",
      "--- | --- | --- | --- | --- | --- | --- | --- | ---",
      "| 88 | 2026-11-01 | Other Co | Engineer | 4.2/5 | Applied | no | - | Other |",
      "89 | 2026-11-01 | Other Co | Engineer | 4.2/5 | Applied | no | - | Other",
      "| 90 | 2026-11-01 | Other Co | Engineer | 4.2/5 | Applied | no | - | Other |",
      "",
    ].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker });
    for (const id of ["88", "89", "90"]) {
      await expect(
        updateApplicationFile({
          dataRoot,
          engineDir,
          env: {},
          input: { id, status: "Interview" },
        }),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
    }
    expect(readFileSync(trackerPath, "utf8")).toBe(tracker);
  });

  it("allows status edits when the configured tracker is named .applications-tx.json", async () => {
    const { dataRoot } = makeTempWorkspace({ seedDemo: true });
    const oddTracker = join(dataRoot, "data", ".applications-tx.json");
    writeFileSync(oddTracker, readFileSync(join(dataRoot, "data", "applications.md"), "utf8"));
    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: { CAREER_OPS_TRACKER: oddTracker },
      input: { id: "1", status: "Interview" },
    });
    expect(readFileSync(oddTracker, "utf8")).toContain("| Interview |");
    expect(readFileSync(join(dataRoot, "data", "status-log.tsv"), "utf8")).toContain("1\t");
    expect(() =>
      readFileSync(join(dataRoot, "data", ".applications-tx.alt.json"), "utf8"),
    ).toThrow();
  });
});

describe("round 10 review fixes", () => {
  it("removes its intent journal when the tracker rename is refused, so later status saves work", async () => {
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    await expect(
      updateApplicationFile({
        dataRoot,
        engineDir,
        env: {},
        input: { id: "1", status: "Interview" },
        onBeforeTrackerWrite: () => {
          const current = readFileSync(trackerPath, "utf8");
          writeFileSync(trackerPath, current.replace("demo recruiter", "external editor"), "utf8");
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });
    expect(() => readFileSync(journalPath, "utf8")).toThrow();

    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "1", status: "Interview" },
    });
    expect(readFileSync(trackerPath, "utf8")).toContain("| Interview |");
  });

  it("drops a crash intent when the tracker still holds its pre-edit bytes", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const original = readFileSync(trackerPath, "utf8");
    const committed = original.replace("| Applied |", "| Interview |");
    const ledgerBefore = readFileSync(ledgerPath, "utf8");
    const { createHash } = await import("node:crypto");
    const digest = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: digest(committed),
        beforeTrackerSha256: digest(original),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: digest(ledgerBefore),
        beforeLedgerBytesLen: Buffer.byteLength(ledgerBefore, "utf8"),
      }),
      "utf8",
    );
    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    expect(() => readFileSync(journalPath, "utf8")).toThrow();
    expect(readFileSync(ledgerPath, "utf8")).toBe(ledgerBefore);
  });

  it("does not append a web event when the CLI already recorded the same transition", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const original = readFileSync(trackerPath, "utf8");
    const committed = original.replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committed + "\n<!-- cli touch -->\n", "utf8");
    const ledgerBefore = readFileSync(ledgerPath, "utf8");
    const cliRow = "1\t2026-12-19\tApplied\tInterview\tset-status\t";
    writeFileSync(ledgerPath, ledgerBefore.replace(/\n?$/, "\n") + cliRow + "\n", "utf8");
    const { extractTrackerTableRows } = await import("../arsenal/src/applications/readers.ts");
    const alias = extractTrackerTableRows(committed.split(/\r?\n/)).rows.find(
      (r) => r.num === 1,
    )!.alias;
    const committedLine = committed.split(/\r?\n/).find((l) => l.startsWith("| 1 |"))!;
    const { createHash } = await import("node:crypto");
    const digest = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: digest(committed),
        targetAlias: alias,
        trackerLineSha256: digest(committedLine),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: digest(ledgerBefore),
        beforeLedgerBytesLen: Buffer.byteLength(ledgerBefore, "utf8"),
      }),
      "utf8",
    );
    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    const lines = readFileSync(ledgerPath, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("1\t2026-12-19"));
    expect(lines).toEqual([cliRow]);
  });

  it("keeps unrelated tables intact across escaped pipes in headers and one-cell body rows", async () => {
    const tracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | no | - | Note |",
      "",
      "| Metric \\|| Label",
      "| --- | --- |",
      "| 88 | 2026-11-01 | Other Co | Engineer | 4.2/5 | Applied | no | - | Other |",
      "",
      "Name | Value",
      "--- | ---",
      "plain one cell row",
      "| 89 | 2026-11-01 | Other Co | Engineer | 4.2/5 | Applied | no | - | Other |",
      "",
    ].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker });
    for (const id of ["88", "89"]) {
      await expect(
        updateApplicationFile({
          dataRoot,
          engineDir,
          env: {},
          input: { id, status: "Interview" },
        }),
      ).rejects.toMatchObject({ status: 404, code: "not_found" });
    }
    expect(readFileSync(trackerPath, "utf8")).toBe(tracker);
  });
});

describe("round 12 review fixes", () => {
  it("sets aside a pre-edit tracker intent when the ledger changed after the crash", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const original = readFileSync(trackerPath, "utf8");
    const committed = original.replace("| Applied |", "| Interview |");
    const ledgerBefore = readFileSync(ledgerPath, "utf8");
    const { createHash } = await import("node:crypto");
    const digest = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: digest(committed),
        beforeTrackerSha256: digest(original),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: digest(ledgerBefore),
        beforeLedgerBytesLen: Buffer.byteLength(ledgerBefore, "utf8"),
      }),
      "utf8",
    );
    // A later CLI change appended a row and a reversal restored the tracker.
    writeFileSync(
      ledgerPath,
      ledgerBefore.replace(/\n?$/, "\n") + "1\t2026-12-19\tApplied\tInterview\tset-status\t\n",
      "utf8",
    );
    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    expect(existsSync(journalPath)).toBe(false);
    const moved = readdirSync(dirname(trackerPath)).filter((n) =>
      n.startsWith(".applications-tx.unresolved."),
    );
    expect(moved).toHaveLength(1);
  });

  it("does not treat tracker-like rows inside an unrelated table as applications", async () => {
    const tracker = [
      "| Metric | Label |",
      "| --- | --- |",
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "| 88 | 2026-11-01 | Other Co | Engineer | 4.2/5 | Applied | no | - | Other |",
      "",
      "## Real tracker",
      "",
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | no | - | Note |",
      "",
    ].join("\n");
    const { extractTrackerTableRows } = await import("../arsenal/src/applications/readers.ts");
    const rows = extractTrackerTableRows(tracker.split("\n")).rows;
    expect(rows.map((r) => r.num)).toEqual([1]);
    const headingAfter = [
      "| Metric | Label |",
      "| --- | --- |",
      "plain",
      "## Applications",
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | no | - | Note |",
      "",
    ].join("\n");
    expect(extractTrackerTableRows(headingAfter.split("\n")).rows.map((r) => r.num)).toEqual([1]);
  });

  it("keeps tracker rows read-only when an escaped pipe hides an unknown header label", async () => {
    const tracker = [
      "| # | Date | Company | Custom\\|Label | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Real Co | Engineer | 4.2/5 | Applied | no | - | Note |",
      "",
    ].join("\n");
    const { dataRoot, trackerPath } = makeTempWorkspace({ tracker });
    await expect(
      updateApplicationFile({ dataRoot, engineDir, env: {}, input: { id: "1", notes: "x" } }),
    ).rejects.toBeInstanceOf(Error);
    expect(readFileSync(trackerPath, "utf8")).toBe(tracker);
  });
});

describe("round 13 and 14 writer and recovery fixes", () => {
  it("does not drop a row appended after a ledger baseline without a trailing newline", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const original = readFileSync(trackerPath, "utf8");
    const committed = original.replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committed, "utf8");

    // Baseline has NO trailing newline.
    const baseline = "2\t2026-11-05\t-\tApplied\tset-status\tFirst";
    const appended = "1\t2026-12-19\tApplied\tInterview\tset-status\t";
    writeFileSync(ledgerPath, baseline + "\n" + appended + "\n", "utf8");

    const { createHash } = await import("node:crypto");
    const digest = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: digest(committed),
        beforeTrackerSha256: digest(original),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: digest(baseline),
        beforeLedgerBytesLen: Buffer.byteLength(baseline, "utf8"),
      }),
      "utf8",
    );

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    expect(existsSync(journalPath)).toBe(false);
    // Should recognize the appended row and NOT append a duplicate.
    const lines = readFileSync(ledgerPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
  });

  it("rejects a bare tracker number duplicated only by an indented row with 409 ambiguous_row", async () => {
    const tracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Northwind | Engineer | 4.2/5 | Applied | no | - | Main |",
      "  | 1 | 2026-11-02 | Southwind | Architect | 4.0/5 | Applied | no | - | Indented |",
      "",
    ].join("\n");
    const { dataRoot } = makeTempWorkspace({ tracker });
    await expect(
      updateApplicationFile({ dataRoot, engineDir, env: {}, input: { id: "1", notes: "Edit" } }),
    ).rejects.toMatchObject({ status: 409, code: "ambiguous_row" });
  });

  it("uses canonical ledger parsing in recovery: ignores impossible dates and recognizes case variants", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const original = readFileSync(trackerPath, "utf8");
    const committed = original.replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committed, "utf8");

    const { createHash } = await import("node:crypto");
    const digest = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const baseline = "2\t2026-11-05\t-\tApplied\tset-status\tInit\n";
    // Case 1: Impossible calendar date in tail must NOT trigger quarantine; recovery replays the real row.
    writeFileSync(
      ledgerPath,
      baseline + "1\t2026-02-30\tApplied\tInterview\tset-status\tBad\n",
      "utf8",
    );
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: digest(committed),
        beforeTrackerSha256: digest(original),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: digest(baseline),
        beforeLedgerBytesLen: Buffer.byteLength(baseline, "utf8"),
      }),
      "utf8",
    );

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    expect(existsSync(journalPath)).toBe(false);
    expect(readFileSync(ledgerPath, "utf8")).toContain("1\t2026-12-19\tApplied\tInterview\tweb\t");

    // Case 2: Valid lowercase/alias state variant on same date counts as already committed (no duplicate).
    writeFileSync(
      ledgerPath,
      baseline + "1\t2026-12-19\tapplied\tINTERVIEW\tset-status\t\n",
      "utf8",
    );
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: digest(committed),
        beforeTrackerSha256: digest(original),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: digest(baseline),
        beforeLedgerBytesLen: Buffer.byteLength(baseline, "utf8"),
      }),
      "utf8",
    );

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    expect(existsSync(journalPath)).toBe(false);
    const lines = readFileSync(ledgerPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
  });

  it("quarantines malformed intent journals instead of deleting them", async () => {
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(journalPath, "{not valid json", "utf8");

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    expect(existsSync(journalPath)).toBe(false);
    const quarantined = readdirSync(dirname(trackerPath)).filter((n) =>
      n.startsWith(".applications-tx.unresolved."),
    );
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(join(dirname(trackerPath), quarantined[0]!), "utf8")).toBe(
      "{not valid json",
    );
  });

  it("does not delete a replaced staged temp file whose inode differs even when bytes match", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const original = readFileSync(trackerPath, "utf8");
    const committed = original.replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committed, "utf8");

    const ledgerContent =
      readFileSync(ledgerPath, "utf8").replace(/\n?$/, "\n") +
      "1\t2026-12-19\tApplied\tInterview\tweb\t\n";
    writeFileSync(ledgerPath, ledgerContent, "utf8");

    const stagedName = ".status-log.tsv.12345.00000000-0000-4000-8000-000000000001.tmp";
    const stagedPath = join(dirname(trackerPath), stagedName);
    writeFileSync(stagedPath, ledgerContent, "utf8");

    const { createHash } = await import("node:crypto");
    const digest = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: digest(committed),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        afterLedgerSha256: digest(ledgerContent),
        stagedLedgerName: stagedName,
        stagedLedgerDev: "999999999",
        stagedLedgerIno: "999999999",
      }),
      "utf8",
    );

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    expect(existsSync(journalPath)).toBe(false);
    // Replacement file with different dev/ino is preserved despite identical bytes.
    expect(existsSync(stagedPath)).toBe(true);
  });

  it("picks a distinct journal name when tracker symlink occupies both default and first alternate names", async () => {
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    const dir = dirname(trackerPath);
    const altTarget = join(dir, ".applications-tx.alt.json");
    const defaultLink = join(dir, ".applications-tx.json");
    writeFileSync(altTarget, readFileSync(trackerPath, "utf8"), "utf8");
    try {
      const { symlinkSync } = await import("node:fs");
      symlinkSync(altTarget, defaultLink);
    } catch {
      return; // Skip on platforms without symlink privileges.
    }

    const res = await updateApplicationFile({
      dataRoot,
      engineDir,
      env: { CAREER_OPS_TRACKER: defaultLink },
      input: { id: "1", status: "interview" },
    });
    expect(res.statusLogged).toBe(true);
    expect(readFileSync(altTarget, "utf8")).toContain("| Interview |");
    // Neither tracker file was touched as a journal, and no stray journal remains.
    expect(existsSync(defaultLink)).toBe(true);
    expect(existsSync(altTarget)).toBe(true);
    expect(existsSync(join(dir, ".applications-tx.alt-2.json"))).toBe(false);
  });

  it("refuses recovery replay when status-log.tsv was retargeted to a different folder", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const original = readFileSync(trackerPath, "utf8");
    const committed = original.replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committed, "utf8");

    const otherDir = join(dataRoot, "other");
    mkdirSync(otherDir, { recursive: true });
    const otherLedger = join(otherDir, "status-log.tsv");
    const baseline = readFileSync(ledgerPath, "utf8");
    writeFileSync(otherLedger, baseline, "utf8");
    rmSync(ledgerPath);
    try {
      const { symlinkSync } = await import("node:fs");
      symlinkSync(otherLedger, ledgerPath);
    } catch {
      return;
    }

    const { createHash } = await import("node:crypto");
    const digest = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: digest(committed),
        beforeTrackerSha256: digest(original),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: digest(baseline),
        beforeLedgerBytesLen: Buffer.byteLength(baseline, "utf8"),
      }),
      "utf8",
    );

    await expect(
      recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} }),
    ).rejects.toMatchObject({ status: 409, code: "workspace_error" });
    expect(readFileSync(otherLedger, "utf8")).toBe(baseline);
  });

  it("allows notes-only save and SQLite reconciliation when status-log.tsv is unreadable, even on a row with a pending status intent", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const ws = openWorkspaceDatabase({ dataRoot, engineDir });
    const db = ws.db;
    const queue = createWriteQueue();
    syncApplications(db, { dataRoot, engineDir, env: {} });
    const initialEvents = db.prepare("SELECT COUNT(*) AS count FROM main.status_events").get() as {
      count: number;
    };

    // Simulate a crash after tracker commit while ledger is unreadable (replaced by a folder).
    const beforeTracker = readFileSync(trackerPath, "utf8");
    const committedTracker = beforeTracker.replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committedTracker, "utf8");
    const { extractTrackerTableRows } = await import("../arsenal/src/applications/readers.ts");
    const beforeRows = extractTrackerTableRows(beforeTracker.split("\n")).rows;
    const afterRows = extractTrackerTableRows(committedTracker.split("\n")).rows;
    const targetRow = afterRows.find((r) => r.num === 1)!;
    const beforeLine = beforeTracker.split("\n")[beforeRows.find((r) => r.num === 1)!.lineIdx]!;
    const afterLine = committedTracker.split("\n")[targetRow.lineIdx]!;

    const { createHash } = await import("node:crypto");
    const digest = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const coreDigest = (line: string): string => {
      const trimmed = line.trimEnd();
      const raw = trimmed.endsWith("|") ? trimmed.slice(0, -1) : trimmed;
      const cells = raw.split("|");
      cells[targetRow.colmap.notes!] = "";
      while (cells.length > 0 && cells.at(-1) === "") cells.pop();
      return digest(cells.join("|"));
    };

    const baselineLedger = readFileSync(ledgerPath, "utf8");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 2,
        trackerSha256: digest(committedTracker),
        beforeTrackerSha256: digest(beforeTracker),
        targetAlias: targetRow.alias,
        trackerLineSha256: digest(afterLine),
        beforeTrackerCoreSha256: coreDigest(beforeLine),
        trackerCoreSha256: coreDigest(afterLine),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: digest(baselineLedger),
        beforeLedgerBytesLen: Buffer.byteLength(baselineLedger, "utf8"),
      }),
      "utf8",
    );

    // Replace status-log.tsv with a directory so ledger read/write fails.
    rmSync(ledgerPath);
    mkdirSync(ledgerPath);

    // Notes-only save on the SAME row succeeds and reconciles SQLite while preserving stored events!
    const updated = await updateApplication({
      db,
      dataRoot,
      engineDir,
      env: {},
      queue,
      input: { id: "1", notes: "Saved while ledger broken" },
    });
    expect(updated.item.notes).toBe("Saved while ledger broken");
    const preservedEvents = db
      .prepare("SELECT COUNT(*) AS count FROM main.status_events")
      .get() as { count: number };
    expect(preservedEvents.count).toBe(initialEvents.count);
    // Pending intent journal is still intact.
    expect(existsSync(journalPath)).toBe(true);

    // Once status-log.tsv is restored, recovery still replays the status transition cleanly!
    rmSync(ledgerPath, { recursive: true });
    writeFileSync(ledgerPath, baselineLedger, "utf8");
    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    expect(existsSync(journalPath)).toBe(false);
    expect(readFileSync(ledgerPath, "utf8")).toContain("1\t2026-12-19\tApplied\tInterview\tweb\t");
    ws.close();
  });
});

describe("round 15 review fixes", () => {
  it("preserves recovery proof when clearing Notes on a row without a closing pipe", async () => {
    const trackerBefore = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-01 | Northwind | Engineer | 4.2/5 | Applied | no | - | Keep note",
      "",
    ].join("\n");
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ tracker: trackerBefore });
    const baselineLedger = "2\t2026-11-05\t-\tApplied\tset-status\tInit\n";
    writeFileSync(ledgerPath, baselineLedger, "utf8");

    // Make ledger unreadable (replaced by a folder) and place a v2 pending journal.
    rmSync(ledgerPath);
    mkdirSync(ledgerPath);
    const committedTracker = trackerBefore.replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committedTracker, "utf8");
    const { extractTrackerTableRows } = await import("../arsenal/src/applications/readers.ts");
    const beforeRow = extractTrackerTableRows(trackerBefore.split("\n")).rows[0]!;
    const afterRow = extractTrackerTableRows(committedTracker.split("\n")).rows[0]!;
    const { createHash } = await import("node:crypto");
    const digest = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const coreDigest = (line: string, notesCol: number): string => {
      const trimmed = line.trimEnd();
      const raw = trimmed.endsWith("|") ? trimmed.slice(0, -1) : trimmed;
      const parts = raw.split("|");
      parts[notesCol] = "";
      while (parts.length > 0 && parts.at(-1) === "") parts.pop();
      return digest(parts.join("|"));
    };
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 2,
        trackerSha256: digest(committedTracker),
        beforeTrackerSha256: digest(trackerBefore),
        targetAlias: afterRow.alias,
        trackerLineSha256: digest(committedTracker.split("\n")[afterRow.lineIdx]!),
        beforeTrackerCoreSha256: coreDigest(
          trackerBefore.split("\n")[beforeRow.lineIdx]!,
          beforeRow.colmap.notes!,
        ),
        trackerCoreSha256: coreDigest(
          committedTracker.split("\n")[afterRow.lineIdx]!,
          afterRow.colmap.notes!,
        ),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: digest(baselineLedger),
        beforeLedgerBytesLen: Buffer.byteLength(baselineLedger, "utf8"),
      }),
      "utf8",
    );

    // Clear Notes on row 1 (which adds a closing pipe!) while ledger is still broken.
    await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "1", notes: "" },
    });
    expect(readFileSync(trackerPath, "utf8")).toContain("| Interview | no | - | |");

    // Restore ledger and run recovery: it must replay the status row, NOT quarantine!
    rmSync(ledgerPath, { recursive: true });
    writeFileSync(ledgerPath, baselineLedger, "utf8");
    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    expect(existsSync(journalPath)).toBe(false);
    expect(readFileSync(ledgerPath, "utf8")).toContain("1\t2026-12-19\tApplied\tInterview\tweb\t");
  });

  it("discovers and replays an alternate pending journal after repairing a ledger symlink without touching the former TSV ledger", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const dir = dirname(trackerPath);
    const original = readFileSync(trackerPath, "utf8");
    const committed = original.replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committed, "utf8");
    const baseline = readFileSync(ledgerPath, "utf8");

    // Simulate status-log.tsv originally pointing to .applications-tx.json (>16 KiB TSV)
    // and a whitespace-only file at .applications-tx.alt-2.json, while the real
    // pending intent is in .applications-tx.alt.json.
    const formerTsv = join(dir, ".applications-tx.json");
    const largeFormerTsv = baseline + "2\t2026-11-05\t-\tApplied\tset-status\tpad\n".repeat(600);
    expect(Buffer.byteLength(largeFormerTsv, "utf8")).toBeGreaterThan(16_384);
    writeFileSync(formerTsv, largeFormerTsv, "utf8");
    const blankFile = join(dir, ".applications-tx.alt-2.json");
    writeFileSync(blankFile, "   \n", "utf8");

    const { createHash } = await import("node:crypto");
    const digest = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const altJournal = join(dir, ".applications-tx.alt.json");
    writeFileSync(
      altJournal,
      JSON.stringify({
        version: 2,
        trackerSha256: digest(committed),
        beforeTrackerSha256: digest(original),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: digest(baseline),
        beforeLedgerBytesLen: Buffer.byteLength(baseline, "utf8"),
      }),
      "utf8",
    );

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    // The real alternate journal was replayed and removed, and the former TSV
    // file at .applications-tx.json was NOT renamed or quarantined!
    expect(existsSync(altJournal)).toBe(false);
    expect(existsSync(formerTsv)).toBe(true);
    expect(readFileSync(formerTsv, "utf8")).toBe(largeFormerTsv);
    expect(existsSync(blankFile)).toBe(true);
    expect(readFileSync(ledgerPath, "utf8")).toContain("1\t2026-12-19\tApplied\tInterview\tweb\t");
  });

  it("preserves recovery compatibility for version 1 core-digest journals", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const beforeTracker = readFileSync(trackerPath, "utf8");
    const committedTracker = beforeTracker.replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committedTracker, "utf8");
    const baseline = readFileSync(ledgerPath, "utf8");

    const { extractTrackerTableRows } = await import("../arsenal/src/applications/readers.ts");
    const beforeRow = extractTrackerTableRows(beforeTracker.split("\n")).rows.find(
      (r) => r.num === 1,
    )!;
    const afterRow = extractTrackerTableRows(committedTracker.split("\n")).rows.find(
      (r) => r.num === 1,
    )!;
    const { createHash } = await import("node:crypto");
    const digest = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const v1CoreDigest = (line: string, notesCol: number): string => {
      const parts = line.split("|");
      parts[notesCol] = "";
      return digest(parts.join("|"));
    };

    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: digest(committedTracker),
        beforeTrackerSha256: digest(beforeTracker),
        targetAlias: afterRow.alias,
        beforeTrackerCoreSha256: v1CoreDigest(
          beforeTracker.split("\n")[beforeRow.lineIdx]!,
          beforeRow.colmap.notes!,
        ),
        trackerCoreSha256: v1CoreDigest(
          committedTracker.split("\n")[afterRow.lineIdx]!,
          afterRow.colmap.notes!,
        ),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: digest(baseline),
        beforeLedgerBytesLen: Buffer.byteLength(baseline, "utf8"),
      }),
      "utf8",
    );

    // Edit Notes on row 1 so full trackerSha256 no longer matches, forcing v1 core-digest recovery!
    const noteEdited = committedTracker.replace(
      "Waiting on a decision in this demo.",
      "Edited note after v1 crash",
    );
    writeFileSync(trackerPath, noteEdited, "utf8");

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    expect(existsSync(journalPath)).toBe(false);
    expect(readFileSync(ledgerPath, "utf8")).toContain("1\t2026-12-19\tApplied\tInterview\tweb\t");
  });

  it("supports a same-folder ledger symlink whose target filename contains spaces", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const spacedLedger = join(dirname(trackerPath), "status history.tsv");
    writeFileSync(spacedLedger, readFileSync(ledgerPath, "utf8"), "utf8");
    rmSync(ledgerPath);
    try {
      symlinkSync(spacedLedger, ledgerPath);
    } catch {
      return; // Skip on platforms without symlink privileges.
    }

    const res = await updateApplicationFile({
      dataRoot,
      engineDir,
      env: {},
      input: { id: "1", status: "interview" },
    });
    expect(res.statusLogged).toBe(true);
    expect(readFileSync(spacedLedger, "utf8")).toContain("\tApplied\tInterview\tweb\t");
  });
});

describe("round 18 review fixes", () => {
  it("refuses a notes save on another row when a legacy journal only records whole-file hashes", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const ws = openWorkspaceDatabase({ dataRoot, engineDir });
    const db = ws.db;
    const queue = createWriteQueue();
    syncApplications(db, { dataRoot, engineDir, env: {} });
    const beforeTracker = readFileSync(trackerPath, "utf8");
    const committedTracker = beforeTracker.replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committedTracker, "utf8");
    const baselineLedger = readFileSync(ledgerPath, "utf8");
    const { createHash } = await import("node:crypto");
    const digest = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: digest(committedTracker),
        beforeTrackerSha256: digest(beforeTracker),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-12-19\tApplied\tInterview\tweb\t",
        beforeLedgerSha256: digest(baselineLedger),
        beforeLedgerBytesLen: Buffer.byteLength(baselineLedger, "utf8"),
      }),
      "utf8",
    );
    rmSync(ledgerPath);
    mkdirSync(ledgerPath);
    await expect(
      updateApplication({
        db,
        dataRoot,
        engineDir,
        env: {},
        queue,
        input: { id: "2", notes: "Other row note" },
      }),
    ).rejects.toThrow();
    expect(readFileSync(trackerPath, "utf8")).toBe(committedTracker);
    expect(existsSync(journalPath)).toBe(true);
    ws.close();
  });

  it("never quarantines an oversized former TSV ledger sitting in a journal slot", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const baseline = readFileSync(ledgerPath, "utf8");
    const former = join(dirname(trackerPath), ".applications-tx.json");
    const large = baseline + "2\t2026-11-05\t-\tApplied\tset-status\tpad\n".repeat(600);
    writeFileSync(former, large, "utf8");
    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    expect(readFileSync(former, "utf8")).toBe(large);
  });
});

describe("round 21 review fixes", () => {
  it("does not treat an older identical event as committed for a legacy journal without a baseline length", async () => {
    const { dataRoot, trackerPath, ledgerPath } = makeTempWorkspace({ seedDemo: true });
    const { createHash } = await import("node:crypto");
    const sha = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    const older = "1\t2026-12-19\tApplied\tInterview\tweb\t";
    const baseline = older + "\n";
    // The CLI later appended an unrelated row, so the ledger is no longer the baseline.
    const current = baseline + "2\t2026-12-19\tApplied\tOffer\tweb\t\n";
    writeFileSync(ledgerPath, current, "utf8");
    const committed = readFileSync(trackerPath, "utf8").replace("| Applied |", "| Interview |");
    writeFileSync(trackerPath, committed, "utf8");
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: sha(committed),
        ledgerName: "status-log.tsv",
        ledgerRow: older,
        beforeLedgerSha256: sha(baseline),
      }),
      "utf8",
    );

    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });

    // The journal is kept aside for inspection instead of being deleted as committed.
    expect(existsSync(journalPath)).toBe(false);
    expect(
      readdirSync(dirname(journalPath)).filter((name) =>
        name.startsWith(".applications-tx.unresolved."),
      ).length,
    ).toBe(1);
    expect(readFileSync(ledgerPath, "utf8")).toBe(current);
  });

  it("leaves a normal-size non-JSON file that replaced a journal candidate alone", async () => {
    const { dataRoot, trackerPath } = makeTempWorkspace({ seedDemo: true });
    const journalPath = join(dirname(trackerPath), ".applications-tx.json");
    writeFileSync(journalPath, "plain workspace note, not a journal\n", "utf8");
    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    expect(readFileSync(journalPath, "utf8")).toBe("plain workspace note, not a journal\n");
  });
});
