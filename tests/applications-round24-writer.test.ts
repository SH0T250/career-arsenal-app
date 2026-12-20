import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { queryApplicationDetail } from "../arsenal/src/applications/query.ts";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import {
  ApplicationWriteError,
  createWriteQueue,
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
    } catch {
      return;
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
