import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request, type OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { overviewResponseSchema } from "../arsenal/src/applications/overview.ts";
import { applicationDetailResponseSchema } from "../arsenal/src/applications/query.ts";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { MAX_NOTES_LENGTH } from "../arsenal/src/applications/writer.ts";
import { openWorkspaceDatabase, type WorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { createLiveHub, type LiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { rawRequest, writeHeaders } from "./http-client.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const demoDir = resolve(repoRoot, "demo");
const staticDir = resolve(repoRoot, "arsenal", "public");

const created: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function startWritableServer(): Promise<{
  server: RunningServer;
  dataRoot: string;
  wsDb: WorkspaceDatabase;
  liveHub: LiveHub;
}> {
  const base = mkdtempSync(join(tmpdir(), "arsenal-srv-write-"));
  created.push(base);
  const dataRoot = join(base, "workspace");
  mkdirSync(dataRoot, { recursive: true });
  cpSync(demoDir, dataRoot, { recursive: true });

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
  const liveHub = createLiveHub();

  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      applications: {
        db: wsDb.db,
        now: () => new Date(2026, 11, 19, 15, 0, 0),
        workspace: {
          dataRoot,
          engineDir,
          env: {},
          liveHub,
        },
      },
    }),
    onBeforeClose: () => {
      liveHub.close();
    },
    onAfterClose: () => {
      wsDb.close();
    },
  });

  cleanups.push(() => server.close());
  return { server, dataRoot, wsDb, liveHub };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (created.length > 0) {
    rmSync(created.pop()!, { recursive: true, force: true });
  }
});

describe("PATCH /api/applications/detail", () => {
  it("enforces Origin, Sec-Fetch-Site, X-Dashboard, and Content-Type protections", async () => {
    const { server } = await startWritableServer();
    const body = JSON.stringify({ id: "1", status: "Interview" });

    const noOrigin = await rawRequest(server.port, {
      method: "PATCH",
      path: "/api/applications/detail",
      headers: {
        "x-dashboard": "1",
        "content-type": "application/json",
      },
      body,
    });
    expect(noOrigin.status).toBe(403);
    expect(JSON.parse(noOrigin.body).error.code).toBe("origin_not_allowed");

    const badOrigin = await rawRequest(server.port, {
      method: "PATCH",
      path: "/api/applications/detail",
      headers: {
        ...writeHeaders(server.port),
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body,
    });
    expect(badOrigin.status).toBe(403);
    expect(JSON.parse(badOrigin.body).error.code).toBe("origin_not_allowed");

    for (const fetchSite of [undefined, "none", "cross-site"]) {
      const headers: OutgoingHttpHeaders = {
        ...writeHeaders(server.port),
        "content-type": "application/json",
      };
      if (fetchSite !== undefined) headers["sec-fetch-site"] = fetchSite;
      const res = await rawRequest(server.port, {
        method: "PATCH",
        path: "/api/applications/detail",
        headers,
        body,
      });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body).error.code).toBe("origin_not_allowed");
    }

    const noDash = await rawRequest(server.port, {
      method: "PATCH",
      path: "/api/applications/detail",
      headers: {
        origin: `http://127.0.0.1:${server.port}`,
        "content-type": "application/json",
      },
      body,
    });
    expect(noDash.status).toBe(403);
    expect(JSON.parse(noDash.body).error.code).toBe("missing_dashboard_header");

    const wrongType = await rawRequest(server.port, {
      method: "PATCH",
      path: "/api/applications/detail",
      headers: {
        ...writeHeaders(server.port),
        "sec-fetch-site": "same-origin",
        "content-type": "text/plain",
      },
      body,
    });
    expect(wrongType.status).toBe(415);
    expect(JSON.parse(wrongType.body).error.code).toBe("unsupported_media_type");
  });

  it("validates body with Zod and rejects query parameters or oversized notes", async () => {
    const { server } = await startWritableServer();
    const jsonHeaders = {
      ...writeHeaders(server.port),
      "sec-fetch-site": "same-origin",
      "content-type": "application/json; charset=utf-8",
    };

    const withQuery = await rawRequest(server.port, {
      method: "PATCH",
      path: "/api/applications/detail?id=1",
      headers: jsonHeaders,
      body: JSON.stringify({ id: "1", status: "Interview" }),
    });
    expect(withQuery.status).toBe(400);

    const emptyUpdate = await rawRequest(server.port, {
      method: "PATCH",
      path: "/api/applications/detail",
      headers: jsonHeaders,
      body: JSON.stringify({ id: "1" }),
    });
    expect(emptyUpdate.status).toBe(400);

    const unknownField = await rawRequest(server.port, {
      method: "PATCH",
      path: "/api/applications/detail",
      headers: jsonHeaders,
      body: JSON.stringify({ id: "1", status: "Interview", extra: true }),
    });
    expect(unknownField.status).toBe(400);

    const missingPrecondition = await rawRequest(server.port, {
      method: "PATCH",
      path: "/api/applications/detail",
      headers: jsonHeaders,
      body: JSON.stringify({ id: "1", status: "Interview" }),
    });
    expect(missingPrecondition.status).toBe(400);

    const detailBefore = await fetch(
      "http://127.0.0.1:" + String(server.port) + "/api/applications/detail?id=1",
    );
    const detailJson = (await detailBefore.json()) as { item: { revision: string } };
    const tooLongNotes = await rawRequest(server.port, {
      method: "PATCH",
      path: "/api/applications/detail",
      headers: jsonHeaders,
      body: JSON.stringify({
        id: "1",
        notes: "a".repeat(MAX_NOTES_LENGTH + 1),
        expectedRevision: detailJson.item.revision,
      }),
    });
    expect(tooLongNotes.status).toBe(400);
    expect(tooLongNotes.body).toMatch(/notes/i);
    expect(tooLongNotes.body).not.toMatch(/expectedRevision/);
  });

  it("updates files, syncs SQLite and Overview, and broadcasts an SSE refresh event", async () => {
    const { server, dataRoot } = await startWritableServer();

    const sseReceived: string[] = [];
    let sseResolveReady: () => void;
    let sseResolveRefresh: () => void;
    const sseReady = new Promise<void>((resolvePromise) => {
      sseResolveReady = resolvePromise;
    });
    const sseRefresh = new Promise<void>((resolvePromise) => {
      sseResolveRefresh = resolvePromise;
    });

    const sseReq = request({
      hostname: "127.0.0.1",
      port: server.port,
      path: "/api/events",
      headers: { Origin: `http://127.0.0.1:${server.port}` },
    });
    sseReq.on("response", (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        sseReceived.push(chunk);
        const joined = sseReceived.join("");
        if (joined.includes("event: ready")) sseResolveReady();
        if (joined.includes("event: refresh")) sseResolveRefresh();
      });
    });
    sseReq.end();
    cleanups.push(() => {
      sseReq.destroy();
    });

    await sseReady;

    const initialDetailRes = await rawRequest(server.port, {
      method: "GET",
      path: "/api/applications/detail?id=1",
    });
    const initialDetail = applicationDetailResponseSchema.parse(JSON.parse(initialDetailRes.body));

    const patchRes = await rawRequest(server.port, {
      method: "PATCH",
      path: "/api/applications/detail",
      headers: {
        ...writeHeaders(server.port),
        "content-type": "application/json",
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({
        id: "1",
        status: "offer",
        notes: "Verbal offer received | reviewing comp",
        expectedRevision: initialDetail.item.revision,
      }),
    });

    expect(patchRes.status).toBe(200);
    expect(patchRes.headers["cache-control"]).toBe("no-store");
    const parsed = applicationDetailResponseSchema.parse(JSON.parse(patchRes.body));
    expect(parsed.item.statusId).toBe("offer");
    expect(parsed.item.statusLabel).toBe("Offer");
    expect(parsed.item.notes).toBe("Verbal offer received / reviewing comp");
    expect(parsed.item.history.at(-1)).toEqual({
      date: "2026-12-19",
      from: "Applied",
      to: "Offer",
      source: "web",
      note: "",
    });

    await sseRefresh;

    const overviewRes = await rawRequest(server.port, {
      method: "GET",
      path: "/api/overview",
    });
    expect(overviewRes.status).toBe(200);
    const overview = overviewResponseSchema.parse(JSON.parse(overviewRes.body));
    expect(overview.kpis.offers).toBe(1);

    const trackerDisk = readFileSync(join(dataRoot, "data", "applications.md"), "utf8");
    expect(trackerDisk).toContain("| Offer |");
    expect(trackerDisk).toContain("Verbal offer received / reviewing comp");
    const ledgerDisk = readFileSync(join(dataRoot, "data", "status-log.tsv"), "utf8");
    expect(ledgerDisk).toContain("1\t2026-12-19\tApplied\tOffer\tweb\t");
  });

  it("returns 409 conflict on stale expected values and 404 on unknown id", async () => {
    const { server } = await startWritableServer();
    const jsonHeaders = {
      ...writeHeaders(server.port),
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    };

    const conflict = await rawRequest(server.port, {
      method: "PATCH",
      path: "/api/applications/detail",
      headers: jsonHeaders,
      body: JSON.stringify({
        id: "1",
        status: "Interview",
        expectedRevision: "000000000000000000000000",
      }),
    });
    expect(conflict.status).toBe(409);
    expect(JSON.parse(conflict.body).error.code).toBe("conflict");

    const staleNotes = await rawRequest(server.port, {
      method: "PATCH",
      path: "/api/applications/detail",
      headers: jsonHeaders,
      body: JSON.stringify({
        id: "1",
        notes: "Updated notes",
        expectedRevision: "111111111111111111111111",
      }),
    });
    expect(staleNotes.status).toBe(409);
    expect(JSON.parse(staleNotes.body).error.code).toBe("conflict");

    const missing = await rawRequest(server.port, {
      method: "PATCH",
      path: "/api/applications/detail",
      headers: jsonHeaders,
      body: JSON.stringify({
        id: "999",
        status: "Interview",
        expectedRevision: "000000000000000000000000",
      }),
    });
    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.body).error.code).toBe("not_found");
  });
});
