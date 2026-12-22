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

async function startLeadsServer(): Promise<Harness> {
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
      leads: { db, liveHub },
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

function jsonWriteHeaders(port: number) {
  return {
    ...writeHeaders(port),
    "Content-Type": "application/json",
    "Sec-Fetch-Site": "same-origin",
  };
}

describe("GET/POST/PATCH/DELETE /api/leads and PUT /api/leads/region", () => {
  it("lists, creates, triages, updates, deletes leads, and updates region config with SSE refresh", async () => {
    const h = await startLeadsServer();

    const initial = await rawRequest(h.port, { path: "/api/leads" });
    expect(initial.status).toBe(200);
    expect(initial.headers["cache-control"]).toBe("no-store");
    const initJson = JSON.parse(initial.body) as {
      leads: unknown[];
      summary: { totalActiveCount: number };
    };
    expect(initJson.leads).toEqual([]);
    expect(initJson.summary.totalActiveCount).toBe(0);

    // Create posting
    const createdRes = await rawRequest(h.port, {
      method: "POST",
      path: "/api/leads",
      headers: jsonWriteHeaders(h.port),
      body: JSON.stringify({
        kind: "posting",
        company: "Northwind Grid",
        role: "Senior Implementation Manager",
        location: "Remote (US)",
        lane: "career_track",
        remoteOk: true,
        url: "https://northwind.example/jobs/99",
      }),
    });
    expect(createdRes.status).toBe(201);
    const createdBody = JSON.parse(createdRes.body) as {
      ok: boolean;
      lead: { id: string; version: number };
    };
    expect(createdBody.ok).toBe(true);
    expect(createdBody.lead.version).toBe(1);
    expect(h.refreshes).toBe(1);

    // Quick triage PATCH
    const triageRes = await rawRequest(h.port, {
      method: "PATCH",
      path: "/api/leads",
      headers: jsonWriteHeaders(h.port),
      body: JSON.stringify({
        id: createdBody.lead.id,
        expectedVersion: 1,
        status: "saved",
      }),
    });
    expect(triageRes.status).toBe(200);
    const triageBody = JSON.parse(triageRes.body) as { lead: { version: number; status: string } };
    expect(triageBody.lead.version).toBe(2);
    expect(triageBody.lead.status).toBe("saved");
    expect(h.refreshes).toBe(2);

    // Stale version conflict
    const staleRes = await rawRequest(h.port, {
      method: "PATCH",
      path: "/api/leads",
      headers: jsonWriteHeaders(h.port),
      body: JSON.stringify({
        id: createdBody.lead.id,
        expectedVersion: 1,
        status: "applied",
      }),
    });
    expect(staleRes.status).toBe(409);

    // Update region config
    const regionRes = await rawRequest(h.port, {
      method: "PUT",
      path: "/api/leads/region",
      headers: jsonWriteHeaders(h.port),
      body: JSON.stringify({
        expectedVersion: 0,
        label: "Colorado",
        terms: "CO, Colorado, Denver",
      }),
    });
    expect(regionRes.status).toBe(200);

    // Stale region expectedVersion returns 409
    const staleRegionRes = await rawRequest(h.port, {
      method: "PUT",
      path: "/api/leads/region",
      headers: jsonWriteHeaders(h.port),
      body: JSON.stringify({ expectedVersion: 0, label: "Oregon", terms: "OR" }),
    });
    expect(staleRegionRes.status).toBe(409);
    const regionBody = JSON.parse(regionRes.body) as {
      regionConfig: { label: string; parsedTerms: string[] };
    };
    expect(regionBody.regionConfig.label).toBe("Colorado");
    expect(regionBody.regionConfig.parsedTerms).toEqual(["CO", "Colorado", "Denver"]);
    expect(h.refreshes).toBe(3);

    // Delete lead
    const delRes = await fetch(`${h.server.url}/api/leads`, {
      method: "DELETE",
      headers: {
        Origin: h.server.url,
        "X-Dashboard": "1",
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: createdBody.lead.id, expectedVersion: 2 }),
    });
    expect(delRes.status).toBe(200);
    expect(h.refreshes).toBe(4);
  });

  it("enforces same-origin, Sec-Fetch-Site, X-Dashboard, JSON Content-Type, no query, and body caps", async () => {
    const h = await startLeadsServer();
    const validBody = JSON.stringify({ company: "Northwind", role: "PM" });

    // Missing X-Dashboard / Origin
    const bare = await rawRequest(h.port, {
      method: "POST",
      path: "/api/leads",
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
      body: validBody,
    });
    expect(bare.status).toBe(403);

    // Missing Sec-Fetch-Site: same-origin
    const crossSite = await rawRequest(h.port, {
      method: "POST",
      path: "/api/leads",
      headers: {
        ...writeHeaders(h.port),
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
      },
      body: validBody,
    });
    expect(crossSite.status).toBe(403);

    // Wrong Content-Type
    const wrongType = await rawRequest(h.port, {
      method: "POST",
      path: "/api/leads",
      headers: {
        ...writeHeaders(h.port),
        "Content-Type": "text/plain",
        "Sec-Fetch-Site": "same-origin",
      },
      body: validBody,
    });
    expect(wrongType.status).toBe(415);

    // Unexpected query parameter on GET and POST
    const badQueryGet = await rawRequest(h.port, { path: "/api/leads?foo=1" });
    expect(badQueryGet.status).toBe(400);

    const badQueryPost = await rawRequest(h.port, {
      method: "POST",
      path: "/api/leads?foo=1",
      headers: jsonWriteHeaders(h.port),
      body: validBody,
    });
    expect(badQueryPost.status).toBe(400);

    // Oversized body (>32 KB)
    const huge = await rawRequest(h.port, {
      method: "POST",
      path: "/api/leads",
      headers: jsonWriteHeaders(h.port),
      body: JSON.stringify({ company: "A", role: "B", notes: "x".repeat(40_000) }),
    });
    expect(huge.status).toBe(413);

    // Closed database returns 503
    closeDatabase(h.db);
    const closedGet = await rawRequest(h.port, { path: "/api/leads" });
    expect(closedGet.status).toBe(503);
  });
});
