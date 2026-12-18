import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applicationDetailResponseSchema,
  applicationsListResponseSchema,
  applicationsStatesResponseSchema,
} from "../arsenal/src/applications/query.ts";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { openWorkspaceDatabase, type WorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { createLiveHub, type LiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { createWorkspaceWatcher, type WorkspaceWatcher } from "../arsenal/src/server/watcher.ts";
import { rawRequest, writeHeaders } from "./http-client.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const demoDir = resolve(repoRoot, "demo");
const staticDir = resolve(repoRoot, "arsenal", "public");

const created: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function startTestApp(options: { seedDemo?: boolean; watch?: boolean } = {}): Promise<{
  server: RunningServer;
  dataRoot: string;
  wsDb: WorkspaceDatabase;
  liveHub: LiveHub;
  watcher: WorkspaceWatcher | null;
}> {
  const base = mkdtempSync(join(tmpdir(), "arsenal-srv-apps-"));
  created.push(base);
  const dataRoot = join(base, "workspace");
  mkdirSync(dataRoot, { recursive: true });
  if (options.seedDemo !== false) {
    cpSync(demoDir, dataRoot, { recursive: true });
  }

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  const syncNow = (): void => {
    if (!wsDb.db.isOpen) return;
    syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
  };
  syncNow();

  const liveHub = createLiveHub();
  const watcher = options.watch
    ? createWorkspaceWatcher({
        dataRoot,
        debounceMs: 50,
        onChange: () => {
          syncNow();
          liveHub.broadcastRefresh();
        },
      })
    : null;

  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      applications: {
        db: wsDb.db,
        dataRoot,
        engineDir,
      },
    }),
    onBeforeClose: () => {
      watcher?.close();
      liveHub.close();
    },
    onAfterClose: () => {
      wsDb.close();
    },
  });

  cleanups.push(() => server.close());
  return { server, dataRoot, wsDb, liveHub, watcher };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Applications HTTP API", () => {
  it("serves GET /api/applications with Zod-validated shape, security headers, and no path leaks", async () => {
    const { server, dataRoot } = await startTestApp();
    const res = await rawRequest(server.port, { path: "/api/applications" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    for (const secret of [dataRoot, repoRoot]) {
      // Check the raw body and the JSON-escaped form (Windows backslashes are doubled in JSON).
      expect(res.body).not.toContain(secret);
      expect(res.body).not.toContain(JSON.stringify(secret).slice(1, -1));
    }

    const parsed = applicationsListResponseSchema.parse(JSON.parse(res.body));
    expect(parsed.total).toBe(5);
    expect(parsed.matched).toBe(5);
    expect(parsed.items).toHaveLength(5);
  });

  it("filters, searches, sorts, and validates query parameters", async () => {
    const { server } = await startTestApp();

    const filtered = await rawRequest(server.port, {
      path: "/api/applications?q=Northwind&status=applied&sort=score&dir=desc&limit=10&offset=0",
    });
    expect(filtered.status).toBe(200);
    const body = applicationsListResponseSchema.parse(JSON.parse(filtered.body));
    expect(body.matched).toBe(1);
    expect(body.items[0]?.company).toBe("Northwind Labs");

    const badParam = await rawRequest(server.port, { path: "/api/applications?bogus=1" });
    expect(badParam.status).toBe(400);
    expect(JSON.parse(badParam.body)).toMatchObject({ ok: false, error: { code: "bad_query" } });

    const dupParam = await rawRequest(server.port, { path: "/api/applications?limit=5&limit=10" });
    expect(dupParam.status).toBe(400);
    expect(JSON.parse(dupParam.body)).toMatchObject({ ok: false, error: { code: "bad_query" } });
  });

  it("serves GET /api/applications/detail and /api/applications/states", async () => {
    const { server, dataRoot } = await startTestApp();

    const detail = await rawRequest(server.port, { path: "/api/applications/detail?id=1" });
    expect(detail.status).toBe(200);
    expect(detail.body).not.toContain(dataRoot);
    const parsedDetail = applicationDetailResponseSchema.parse(JSON.parse(detail.body));
    expect(parsedDetail.item.company).toBe("Northwind Labs");
    expect(parsedDetail.item.report?.available).toBe(true);
    expect(parsedDetail.item.history).toHaveLength(1);

    const missing = await rawRequest(server.port, { path: "/api/applications/detail?id=999" });
    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.body)).toMatchObject({ ok: false, error: { code: "not_found" } });

    const badId = await rawRequest(server.port, { path: "/api/applications/detail?id=abc" });
    expect(badId.status).toBe(400);

    const states = await rawRequest(server.port, { path: "/api/applications/states" });
    expect(states.status).toBe(200);
    const parsedStates = applicationsStatesResponseSchema.parse(JSON.parse(states.body));
    expect(parsedStates.states.length).toBeGreaterThanOrEqual(11);

    const statesBad = await rawRequest(server.port, { path: "/api/applications/states?extra=1" });
    expect(statesBad.status).toBe(400);
  });

  it("enforces loopback Host check, rejects write methods, and returns 503 when DB is closed", async () => {
    const { server, wsDb } = await startTestApp();

    const foreignHost = await rawRequest(server.port, {
      path: "/api/applications",
      headers: { host: "evil.example:7777" },
    });
    expect(foreignHost.status).toBe(403);

    const post = await rawRequest(server.port, {
      method: "POST",
      path: "/api/applications",
      headers: writeHeaders(server.port),
      body: JSON.stringify({ status: "Interview" }),
    });
    expect(post.status).toBe(404);

    wsDb.close();
    const unavailable = await rawRequest(server.port, { path: "/api/applications" });
    expect(unavailable.status).toBe(503);
    expect(JSON.parse(unavailable.body)).toMatchObject({
      ok: false,
      error: { code: "index_unavailable" },
    });
  });

  it("syncs edited tracker before broadcasting SSE refresh so immediate refetch sees new data", async () => {
    const { server, dataRoot } = await startTestApp({ watch: true });

    const gotRefresh = new Promise<void>((resolveRefresh, rejectRefresh) => {
      const timer = setTimeout(
        () => rejectRefresh(new Error("Timed out waiting for SSE refresh")),
        5000,
      );
      const req = request(
        {
          host: "127.0.0.1",
          port: server.port,
          path: "/api/events",
          headers: { host: `127.0.0.1:${server.port}` },
        },
        (res) => {
          let buf = "";
          res.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            if (buf.includes("event: ready")) {
              // Trigger a real edit on disk once connected.
              writeFileSync(
                join(dataRoot, "data", "applications.md"),
                "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |\n" +
                  "|---|---|---|---|---|---|---|---|---|---|\n" +
                  "| 1 | 2026-12-17 | LiveSignal Inc | Direct | Staff Engineer | 4.9/5 | Offer | no | - | Live update test |\n",
              );
            }
            if (buf.includes("event: refresh")) {
              clearTimeout(timer);
              res.destroy();
              resolveRefresh();
            }
          });
        },
      );
      req.on("error", () => {
        // Expected on destroy.
      });
      req.end();
    });

    await gotRefresh;
    const res = await rawRequest(server.port, { path: "/api/applications" });
    expect(res.status).toBe(200);
    const body = applicationsListResponseSchema.parse(JSON.parse(res.body));
    expect(body.total).toBe(1);
    expect(body.items[0]?.company).toBe("LiveSignal Inc");
    expect(body.summary.offers).toBe(1);
  });
});
