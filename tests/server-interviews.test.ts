import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { createLiveHub, type LiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";

const repoRoot = resolve(import.meta.dirname, "..");
const staticDir = resolve(repoRoot, "arsenal", "public");

const servers: RunningServer[] = [];
const hubs: LiveHub[] = [];
const dbs: Database[] = [];

afterAll(async () => {
  for (const hub of hubs) hub.close();
  for (const server of servers) await server.close();
  for (const db of dbs) closeDatabase(db);
});

async function bootServer() {
  const db = openDatabase(":memory:");
  migrate(db);
  dbs.push(db);
  const liveHub = createLiveHub();
  hubs.push(liveHub);
  let broadcasts = 0;
  const origBroadcast = liveHub.broadcastRefresh.bind(liveHub);
  liveHub.broadcastRefresh = () => {
    broadcasts += 1;
    origBroadcast();
  };
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      interviews: {
        db,
        liveHub,
        now: () => new Date(2026, 11, 21, 10, 0, 0),
      },
    }),
  });
  servers.push(server);
  return { server, db, getBroadcasts: () => broadcasts };
}

function writeHeaders(origin: string): Record<string, string> {
  return {
    Origin: origin,
    "X-Dashboard": "1",
    "Sec-Fetch-Site": "same-origin",
    "Content-Type": "application/json",
  };
}

describe("interviews HTTP API", () => {
  it("supports GET, POST, PATCH, DELETE, version 409 conflicts, and SSE broadcasts", async () => {
    const { server, getBroadcasts } = await bootServer();

    const initial = await fetch(`${server.url}/api/interviews`);
    expect(initial.status).toBe(200);
    expect(initial.headers.get("cache-control")).toBe("no-store");
    const initialBody = (await initial.json()) as {
      ok: boolean;
      today: string;
      interviews: unknown[];
      calendarDays: unknown[];
    };
    expect(initialBody.ok).toBe(true);
    expect(initialBody.today).toBe("2026-12-21");
    expect(initialBody.interviews).toEqual([]);
    expect(initialBody.calendarDays).toHaveLength(14);

    // POST creates an interview at version 1.
    const createdRes = await fetch(`${server.url}/api/interviews`, {
      method: "POST",
      headers: writeHeaders(server.url),
      body: JSON.stringify({
        company: "Northwind Labs",
        role: "Senior PM",
        round: "Hiring Manager",
        interviewDate: "2026-12-23",
        interviewTime: "14:00",
        meetingUrl: "https://meet.example.com/nw",
      }),
    });
    expect(createdRes.status).toBe(201);
    const createdBody = (await createdRes.json()) as {
      ok: boolean;
      interview: { id: string; version: number; company: string };
    };
    expect(createdBody.ok).toBe(true);
    expect(createdBody.interview.version).toBe(1);
    expect(getBroadcasts()).toBe(1);

    // PATCH updates to version 2.
    const patchRes = await fetch(`${server.url}/api/interviews`, {
      method: "PATCH",
      headers: writeHeaders(server.url),
      body: JSON.stringify({
        id: createdBody.interview.id,
        expectedVersion: 1,
        company: "Northwind Labs",
        role: "Senior PM",
        round: "Final Panel",
        interviewDate: "2026-12-24",
        outcome: "awaiting_outcome",
        followUpDate: "2026-12-26",
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as {
      ok: boolean;
      interview: { id: string; round: string; version: number };
    };
    expect(patchBody.interview.version).toBe(2);
    expect(getBroadcasts()).toBe(2);

    // Stale PATCH with version 1 returns 409 Conflict.
    const stalePatch = await fetch(`${server.url}/api/interviews`, {
      method: "PATCH",
      headers: writeHeaders(server.url),
      body: JSON.stringify({
        id: createdBody.interview.id,
        expectedVersion: 1,
        company: "Northwind Labs",
        role: "Senior PM",
        round: "Stale",
        interviewDate: "2026-12-24",
      }),
    });
    expect(stalePatch.status).toBe(409);

    // Stale DELETE with version 1 returns 409 Conflict.
    const staleDel = await fetch(`${server.url}/api/interviews`, {
      method: "DELETE",
      headers: writeHeaders(server.url),
      body: JSON.stringify({
        id: createdBody.interview.id,
        expectedVersion: 1,
      }),
    });
    expect(staleDel.status).toBe(409);

    // DELETE with version 2 succeeds.
    const delRes = await fetch(`${server.url}/api/interviews`, {
      method: "DELETE",
      headers: writeHeaders(server.url),
      body: JSON.stringify({
        id: createdBody.interview.id,
        expectedVersion: 2,
      }),
    });
    expect(delRes.status).toBe(200);
    expect(getBroadcasts()).toBe(3);

    const afterDel = await fetch(`${server.url}/api/interviews`);
    const afterBody = (await afterDel.json()) as { interviews: unknown[] };
    expect(afterBody.interviews).toEqual([]);
  });

  it("enforces security headers, content-type, query refusal, and body validation", async () => {
    const { server } = await bootServer();

    const badQuery = await fetch(`${server.url}/api/interviews?foo=1`);
    expect(badQuery.status).toBe(400);

    // Missing Sec-Fetch-Site refused on POST.
    const noFetchSite = await fetch(`${server.url}/api/interviews`, {
      method: "POST",
      headers: {
        Origin: server.url,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        company: "Acme",
        role: "PM",
        round: "Screen",
        interviewDate: "2026-12-22",
      }),
    });
    expect(noFetchSite.status).toBe(403);

    // Missing X-Dashboard refused on PATCH and DELETE.
    const noDashPatch = await fetch(`${server.url}/api/interviews`, {
      method: "PATCH",
      headers: {
        Origin: server.url,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(noDashPatch.status).toBe(403);

    const noDashDel = await fetch(`${server.url}/api/interviews`, {
      method: "DELETE",
      headers: {
        Origin: server.url,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(noDashDel.status).toBe(403);

    // Wrong Content-Type returns 415.
    const wrongType = await fetch(`${server.url}/api/interviews`, {
      method: "POST",
      headers: {
        Origin: server.url,
        "X-Dashboard": "1",
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "text/plain",
      },
      body: "{}",
    });
    expect(wrongType.status).toBe(415);

    // Non-https meeting link rejected with 400.
    const badUrl = await fetch(`${server.url}/api/interviews`, {
      method: "POST",
      headers: writeHeaders(server.url),
      body: JSON.stringify({
        company: "Acme",
        role: "PM",
        round: "Screen",
        interviewDate: "2026-12-22",
        meetingUrl: "http://insecure.example.com/meet",
      }),
    });
    expect(badUrl.status).toBe(400);

    // Unknown id on PATCH returns 404.
    const missingPatch = await fetch(`${server.url}/api/interviews`, {
      method: "PATCH",
      headers: writeHeaders(server.url),
      body: JSON.stringify({
        id: "11111111-1111-4111-8111-111111111111",
        expectedVersion: 1,
        company: "Acme",
        role: "PM",
        round: "Screen",
        interviewDate: "2026-12-22",
      }),
    });
    expect(missingPatch.status).toBe(404);
  });
});
