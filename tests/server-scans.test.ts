import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { scansResponseSchema } from "../arsenal/src/scans/schema.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const staticDir = join(repoRoot, "arsenal", "public");
const engineDir = join(repoRoot, "engine");

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const fn = cleanup.pop();
    if (fn) await fn();
  }
});

async function createTestServer(
  seeded = true,
): Promise<{ server: RunningServer; closeDb: () => void }> {
  const base = mkdtempSync(join(tmpdir(), "arsenal-srv-scans-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });

  if (seeded) {
    writeFileSync(
      join(dataRoot, "data", "scan-runs.tsv"),
      [
        "timestamp\tstatus\tcompanies\tboards\tfound\tfiltered_title\tfiltered_location\tdupes\tnew_added\terrors",
        "2026-12-23T06:00:00.000Z\tcompleted\t5\t2\t42\t10\t4\t18\t10\t1",
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(dataRoot, "data", "portal-health.tsv"),
      [
        "2026-12-23T06:00:00.000Z\tNorthwind Labs\treachable",
        "2026-12-23T06:00:00.000Z\tBeacon Systems\tauth",
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(dataRoot, "portals.yml"),
      [
        "companies:",
        "  - name: Northwind Labs",
        "    careers_url: https://jobs.example.com/northwind",
        "    enabled: true",
        "  - name: Beacon Systems",
        "    careers_url: https://jobs.example.com/beacon",
        "    enabled: true",
      ].join("\n") + "\n",
      "utf8",
    );
  }

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      scans: {
        db: wsDb.db,
        dataRoot,
        now: () => Date.parse("2026-12-23T12:00:00.000Z"),
      },
    }),
  });

  cleanup.push(async () => {
    await server.close();
    wsDb.close();
    rmSync(base, { recursive: true, force: true });
  });

  return { server, closeDb: () => wsDb.close() };
}

describe("scans HTTP routes", () => {
  it("serves populated /api/scans payload with no-store caching", async () => {
    const { server } = await createTestServer(true);
    const res = await fetch(server.url + "/api/scans");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const parsed = scansResponseSchema.parse(await res.json());
    expect(parsed.runs).toHaveLength(1);
    expect(parsed.sourceHealth?.counts).toEqual({ failing: 1, partial: 0, ok: 1, total: 2 });
    expect(parsed.boards).toHaveLength(2);
  });

  it("serves clean empty payload when workspace has no scan files", async () => {
    const { server } = await createTestServer(false);
    const res = await fetch(server.url + "/api/scans");
    expect(res.status).toBe(200);
    const parsed = scansResponseSchema.parse(await res.json());
    expect(parsed.runs).toEqual([]);
    expect(parsed.sourceHealth).toBeNull();
    expect(parsed.boards).toEqual([]);
    expect(parsed.scanLog).toEqual([]);
  });

  it("rejects unexpected query parameters with 400 and closed DB with 503", async () => {
    const { server, closeDb } = await createTestServer(false);
    const badQuery = await fetch(server.url + "/api/scans?foo=bar");
    expect(badQuery.status).toBe(400);

    closeDb();
    const closedRes = await fetch(server.url + "/api/scans");
    expect(closedRes.status).toBe(503);
  });
});
