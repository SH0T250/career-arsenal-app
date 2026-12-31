import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { loadMigrations, migrate } from "../arsenal/src/db/migrate.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { createLiveHub, type LiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { rawRequest, writeHeaders } from "./http-client.ts";
import { publicDir, repoRoot } from "./shell-paths.ts";

interface Harness {
  server: RunningServer;
  port: number;
  db: Database;
  liveHub: LiveHub;
  refreshes: number;
}

const active: Harness[] = [];

afterEach(async () => {
  while (active.length > 0) {
    const item = active.pop();
    if (!item) continue;
    item.liveHub.close();
    await item.server.close();
    closeDatabase(item.db);
  }
});

async function startMailServer(): Promise<Harness> {
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations());
  const liveHub = createLiveHub();
  let refreshes = 0;
  const origBroadcast = liveHub.broadcastRefresh.bind(liveHub);
  liveHub.broadcastRefresh = () => {
    refreshes += 1;
    origBroadcast();
  };

  const server = await startServer({
    port: 0,
    staticDir: publicDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      mail: { db, liveHub },
    }),
  });

  const harness: Harness = {
    server,
    port: server.port,
    db,
    liveHub,
    get refreshes() {
      return refreshes;
    },
  };
  active.push(harness);
  return harness;
}

describe("email sweep HTTP routes", () => {
  it("lists an empty sweep log and rejects unexpected query parameters", async () => {
    const { port } = await startMailServer();

    const okRes = await rawRequest(port, { path: "/api/mail" });
    expect(okRes.status).toBe(200);
    expect(okRes.headers["cache-control"]).toBe("no-store");
    const body = JSON.parse(okRes.body);
    expect(body.ok).toBe(true);
    expect(body.items).toEqual([]);
    expect(body.meta.scannedAt).toBeNull();

    const badQuery = await rawRequest(port, { path: "/api/mail?extra=1" });
    expect(badQuery.status).toBe(400);
  });

  it("enforces same-origin, X-Dashboard, and application/json on writes", async () => {
    const { port } = await startMailServer();

    const noHeader = await rawRequest(port, {
      method: "POST",
      path: "/api/mail",
      headers: {
        origin: `http://127.0.0.1:${port}`,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "action", who: "A", title: "B" }),
    });
    expect(noHeader.status).toBe(403);

    const crossSite = await rawRequest(port, {
      method: "POST",
      path: "/api/mail",
      headers: {
        ...writeHeaders(port),
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ kind: "action", who: "A", title: "B" }),
    });
    expect(crossSite.status).toBe(403);

    const wrongType = await rawRequest(port, {
      method: "POST",
      path: "/api/mail",
      headers: {
        ...writeHeaders(port),
        "sec-fetch-site": "same-origin",
        "content-type": "text/plain",
      },
      body: "plain",
    });
    expect(wrongType.status).toBe(415);
  });

  it("supports create, triage, full update, delete, and sweep metadata updates with 409 conflict checks", async () => {
    const harness = await startMailServer();
    const { port } = harness;

    const createRes = await rawRequest(port, {
      method: "POST",
      path: "/api/mail",
      headers: { ...writeHeaders(port), "sec-fetch-site": "same-origin" },
      body: JSON.stringify({
        kind: "action",
        who: "Northwind Grid",
        title: "Send availability",
        eventDate: "2026-12-22",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = JSON.parse(createRes.body).item;
    expect(created.version).toBe(1);
    expect(harness.refreshes).toBe(1);

    const triageRes = await rawRequest(port, {
      method: "PATCH",
      path: "/api/mail",
      headers: { ...writeHeaders(port), "sec-fetch-site": "same-origin" },
      body: JSON.stringify({
        id: created.id,
        expectedVersion: 1,
        done: true,
      }),
    });
    expect(triageRes.status).toBe(200);
    expect(JSON.parse(triageRes.body).item.done).toBe(true);
    expect(JSON.parse(triageRes.body).item.version).toBe(2);

    const stalePatch = await rawRequest(port, {
      method: "PATCH",
      path: "/api/mail",
      headers: { ...writeHeaders(port), "sec-fetch-site": "same-origin" },
      body: JSON.stringify({
        id: created.id,
        expectedVersion: 1,
        done: false,
      }),
    });
    expect(stalePatch.status).toBe(409);

    const updateRes = await rawRequest(port, {
      method: "PATCH",
      path: "/api/mail",
      headers: { ...writeHeaders(port), "sec-fetch-site": "same-origin" },
      body: JSON.stringify({
        id: created.id,
        expectedVersion: 2,
        kind: "action",
        who: "Northwind Grid",
        title: "Send updated availability",
        eventDate: "2026-12-23",
        done: false,
      }),
    });
    expect(updateRes.status).toBe(200);
    expect(JSON.parse(updateRes.body).item.version).toBe(3);

    const metaRes = await rawRequest(port, {
      method: "PUT",
      path: "/api/mail/meta",
      headers: { ...writeHeaders(port), "sec-fetch-site": "same-origin" },
      body: JSON.stringify({
        expectedVersion: 1,
        scannedAt: "2026-12-21",
        labels: { Action: 1, Replies: 2 },
        notes: "Daily check",
      }),
    });
    expect(metaRes.status).toBe(200);
    expect(JSON.parse(metaRes.body).meta.version).toBe(2);

    const staleMeta = await rawRequest(port, {
      method: "PUT",
      path: "/api/mail/meta",
      headers: { ...writeHeaders(port), "sec-fetch-site": "same-origin" },
      body: JSON.stringify({
        expectedVersion: 1,
        scannedAt: "2026-12-22",
      }),
    });
    expect(staleMeta.status).toBe(409);

    const delRes = await fetch(`${harness.server.url}/api/mail`, {
      method: "DELETE",
      headers: {
        Origin: harness.server.url,
        "X-Dashboard": "1",
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id: created.id,
        expectedVersion: 3,
      }),
    });
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as { id: string };
    expect(delBody.id).toBe(created.id);
  });
});
