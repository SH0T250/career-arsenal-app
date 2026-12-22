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

async function startActionQueueServer(): Promise<Harness> {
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
      actionQueue: { db, liveHub },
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

describe("action queue HTTP routes", () => {
  it("lists an empty queue with no-store cache header and rejects query params", async () => {
    const { port } = await startActionQueueServer();

    const okRes = await rawRequest(port, { path: "/api/action-queue" });
    expect(okRes.status).toBe(200);
    expect(okRes.headers["cache-control"]).toBe("no-store");
    const body = JSON.parse(okRes.body);
    expect(body.ok).toBe(true);
    expect(body.items).toEqual([]);
    expect(body.done).toEqual([]);
    expect(body.counts).toEqual({
      open: 0,
      totalOpen: 0,
      done: 0,
      autoHidden: 0,
      capped: false,
    });

    const badQuery = await rawRequest(port, { path: "/api/action-queue?foo=1" });
    expect(badQuery.status).toBe(400);
  });

  it("enforces Origin and X-Dashboard: 1 on writes", async () => {
    const { port } = await startActionQueueServer();

    const noHeader = await rawRequest(port, {
      method: "POST",
      path: "/api/action-queue",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title: "Missing header" }),
    });
    expect(noHeader.status).toBe(403);

    const badOrigin = await rawRequest(port, {
      method: "POST",
      path: "/api/action-queue",
      headers: {
        Origin: "https://evil.example",
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title: "Bad origin" }),
    });
    expect(badOrigin.status).toBe(403);
  });

  it("supports create, check off, restore, partial update, version checks, credential rejection, and delete", async () => {
    const harness = await startActionQueueServer();
    const { port } = harness;

    // Rejects unsafe link and credentialed URL
    const badLink = await rawRequest(port, {
      method: "POST",
      path: "/api/action-queue",
      headers: writeHeaders(port),
      body: JSON.stringify({ title: "Bad link", link: "javascript:alert(1)" }),
    });
    expect(badLink.status).toBe(400);

    const credLink = await rawRequest(port, {
      method: "POST",
      path: "/api/action-queue",
      headers: writeHeaders(port),
      body: JSON.stringify({ title: "Cred link", link: "https://user:pass@example.com/x" }),
    });
    expect(credLink.status).toBe(400);

    // Create
    const createRes = await rawRequest(port, {
      method: "POST",
      path: "/api/action-queue",
      headers: writeHeaders(port),
      body: JSON.stringify({
        title: "Verify API key",
        detail: "Needed for local connector.",
        by: "Ops",
        link: "#settings",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = JSON.parse(createRes.body).item;
    expect(created.version).toBe(1);
    expect(harness.refreshes).toBe(1);

    // Check off requires version
    const missingVersion = await rawRequest(port, {
      method: "POST",
      path: "/api/action-queue/check",
      headers: writeHeaders(port),
      body: JSON.stringify({ id: created.id, done: true }),
    });
    expect(missingVersion.status).toBe(400);

    // Check off
    const checkRes = await rawRequest(port, {
      method: "POST",
      path: "/api/action-queue/check",
      headers: writeHeaders(port),
      body: JSON.stringify({ id: created.id, done: true, version: 1 }),
    });
    expect(checkRes.status).toBe(200);
    const checked = JSON.parse(checkRes.body);
    expect(checked.done).toBe(true);
    expect(checked.version).toBe(2);

    // Stale version conflict
    const staleRes = await rawRequest(port, {
      method: "POST",
      path: "/api/action-queue/check",
      headers: writeHeaders(port),
      body: JSON.stringify({ id: created.id, done: false, version: 1 }),
    });
    expect(staleRes.status).toBe(409);

    // Restore
    const restoreRes = await rawRequest(port, {
      method: "POST",
      path: "/api/action-queue/check",
      headers: writeHeaders(port),
      body: JSON.stringify({ id: created.id, done: false, version: 2 }),
    });
    expect(restoreRes.status).toBe(200);
    expect(JSON.parse(restoreRes.body).version).toBe(3);

    // Partial PATCH preserves detail, by, and link
    const patchRes = await rawRequest(port, {
      method: "PATCH",
      path: "/api/action-queue",
      headers: writeHeaders(port),
      body: JSON.stringify({
        id: created.id,
        version: 3,
        title: "Verify API key (updated)",
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = JSON.parse(patchRes.body).item;
    expect(patched.version).toBe(4);
    expect(patched.detail).toBe("Needed for local connector.");
    expect(patched.by).toBe("Ops");
    expect(patched.link).toBe("#settings");

    // Delete
    const delRes = await fetch(`${harness.server.url}/api/action-queue`, {
      method: "DELETE",
      headers: {
        Origin: harness.server.url,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: created.id, version: 4 }),
    });
    expect(delRes.status).toBe(200);
    expect(harness.refreshes).toBe(5);
  });
});
