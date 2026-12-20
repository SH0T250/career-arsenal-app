import { createHash } from "node:crypto";
import {
  existsSync,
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
import { queryApplicationDetail } from "../arsenal/src/applications/query.ts";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import {
  ApplicationWriteError,
  createWriteQueue,
  recoverPendingApplicationTransaction,
  updateApplication,
} from "../arsenal/src/applications/writer.ts";
import { isRetryableRecoveryError } from "../arsenal/src/applications/recovery-retry.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const created: string[] = [];
afterEach(() => {
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("round 24 ledger states", () => {
  it("refuses a status change permanently when the ledger is a dangling link", async () => {
    const base = mkdtempSync(join(tmpdir(), "arsenal-r24-"));
    created.push(base);
    const dataRoot = join(base, "workspace");
    mkdirSync(join(dataRoot, "data"), { recursive: true });
    writeFileSync(
      join(dataRoot, "data", "applications.md"),
      [
        "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
        "|---|---|---|---|---|---|---|---|---|",
        "| 1 | 2026-01-01 | Alpha | Dev | 4 | Applied | no | - | note |",
        "",
      ].join("\n"),
    );
    try {
      symlinkSync(
        join(dataRoot, "data", "missing-ledger.tsv"),
        join(dataRoot, "data", "status-log.tsv"),
      );
    } catch (error) {
      throw new Error("symlink creation failed", { cause: error });
    }
    const ws = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      syncApplications(ws.db, { dataRoot, engineDir, env: {} });
      const detail = queryApplicationDetail(ws.db, { rawQuery: { id: "1" } });
      expect(detail).not.toBeNull();
      let caught: unknown = null;
      try {
        await updateApplication({
          db: ws.db,
          dataRoot,
          engineDir,
          env: {},
          queue: createWriteQueue(),
          input: { id: "1", status: "offer", expectedRevision: detail!.item.revision ?? "" },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ApplicationWriteError);
      expect((caught as Error).message).toContain("dangling link");
      expect(isRetryableRecoveryError(caught)).toBe(false);
    } finally {
      ws.close();
    }
  });
});

function sha(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

describe("round 25 ledger and descriptor checks", () => {
  function workspaceWithJournal(): { dataRoot: string; journalPath: string; ledgerPath: string } {
    const base = mkdtempSync(join(tmpdir(), "arsenal-r25-"));
    created.push(base);
    const dataRoot = join(base, "workspace");
    mkdirSync(join(dataRoot, "data"), { recursive: true });
    const tracker = [
      "| # | Date | Company | Role | Score | Status | PDF | Report | Notes |",
      "|---|---|---|---|---|---|---|---|---|",
      "| 1 | 2026-01-01 | Alpha | Dev | 4 | Interview | no | - | note |",
      "",
    ].join("\n");
    writeFileSync(join(dataRoot, "data", "applications.md"), tracker);
    const journalPath = join(dataRoot, "data", ".applications-tx.json");
    writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        trackerSha256: sha(tracker),
        ledgerName: "status-log.tsv",
        ledgerRow: "1\t2026-01-02\tApplied\tInterview\tweb\t",
      }),
    );
    return { dataRoot, journalPath, ledgerPath: join(dataRoot, "data", "status-log.tsv") };
  }

  it("refuses recovery permanently when the ledger is a dangling link and keeps the journal", async () => {
    const { dataRoot, journalPath, ledgerPath } = workspaceWithJournal();
    try {
      symlinkSync(join(dataRoot, "data", "missing-ledger.tsv"), ledgerPath);
    } catch (error) {
      throw new Error("symlink creation failed", { cause: error });
    }
    let caught: unknown = null;
    try {
      await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApplicationWriteError);
    expect((caught as Error).message).toContain("dangling link");
    expect(isRetryableRecoveryError(caught)).toBe(false);
    expect(existsSync(journalPath)).toBe(true);
  });

  it("recovers a pending journal normally when the ledger is a regular file", async () => {
    const { dataRoot, journalPath, ledgerPath } = workspaceWithJournal();
    await recoverPendingApplicationTransaction({ dataRoot, engineDir, env: {} });
    expect(existsSync(journalPath)).toBe(false);
    expect(readFileSync(ledgerPath, "utf8")).toContain("Applied\tInterview");
  });
});
