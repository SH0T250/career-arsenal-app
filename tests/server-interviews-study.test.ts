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

describe("interviews study blocks HTTP API", () => {
  it("supports GET, POST, PATCH, DELETE, version 409 conflicts, and SSE broadcasts", async () => {
    const { server, getBroadcasts } = await bootServer();

    const listRes = await fetch(`${server.url}/api/interviews/study-blocks`);
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toBe("no-store");
    const listBody = (await listRes.json()) as { ok: boolean; studyBlocks: unknown[] };
    expect(listBody).toEqual({ ok: true, studyBlocks: [] });

    // POST creates a study block at version 1.
    const createRes = await fetch(`${server.url}/api/interviews/study-blocks`, {
      method: "POST",
      headers: writeHeaders(server.url),
      body: JSON.stringify({
        title: "SQL and analytics drills",
        days: [1, 3, 5],
        startTime: "19:00",
        durationMinutes: 90,
        calendarUrl: "https://calendar.example.com/sql",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      ok: boolean;
      studyBlock: { id: string; version: number; endTime: string; enabled: boolean };
    };
    expect(created.ok).toBe(true);
    expect(created.studyBlock.version).toBe(1);
    expect(created.studyBlock.endTime).toBe("20:30");
    expect(created.studyBlock.enabled).toBe(true);
    expect(getBroadcasts()).toBe(1);

    // GET /api/interviews reflects the recurring study block on the two-week calendar.
    const ivRes = await fetch(`${server.url}/api/interviews`);
    expect(ivRes.status).toBe(200);
    const ivBody = (await ivRes.json()) as {
      summary: { activeStudyBlockCount: number; studyMinutesTwoWeeks: number };
      studyBlocks: unknown[];
      calendarDays: { studyBlocks: unknown[] }[];
    };
    expect(ivBody.studyBlocks).toHaveLength(1);
    expect(ivBody.summary.activeStudyBlockCount).toBe(1);
    expect(ivBody.summary.studyMinutesTwoWeeks).toBe(540); // 6 occurrences x 90 min
    expect(ivBody.calendarDays[0]?.studyBlocks).toHaveLength(1);

    // PATCH pauses the block and bumps version to 2.
    const pauseRes = await fetch(`${server.url}/api/interviews/study-blocks`, {
      method: "PATCH",
      headers: writeHeaders(server.url),
      body: JSON.stringify({
        id: created.studyBlock.id,
        expectedVersion: 1,
        enabled: false,
      }),
    });
    expect(pauseRes.status).toBe(200);
    const paused = (await pauseRes.json()) as {
      ok: boolean;
      studyBlock: { version: number; enabled: boolean };
    };
    expect(paused.studyBlock.version).toBe(2);
    expect(paused.studyBlock.enabled).toBe(false);
    expect(getBroadcasts()).toBe(2);

    // Stale expectedVersion returns 409.
    const conflictRes = await fetch(`${server.url}/api/interviews/study-blocks`, {
      method: "PATCH",
      headers: writeHeaders(server.url),
      body: JSON.stringify({
        id: created.studyBlock.id,
        expectedVersion: 1,
        enabled: true,
      }),
    });
    expect(conflictRes.status).toBe(409);

    // DELETE removes the study block.
    const deleteRes = await fetch(`${server.url}/api/interviews/study-blocks`, {
      method: "DELETE",
      headers: writeHeaders(server.url),
      body: JSON.stringify({
        id: created.studyBlock.id,
        expectedVersion: 2,
      }),
    });
    expect(deleteRes.status).toBe(200);
    expect(getBroadcasts()).toBe(3);

    // Deleting again returns 404.
    const missingRes = await fetch(`${server.url}/api/interviews/study-blocks`, {
      method: "DELETE",
      headers: writeHeaders(server.url),
      body: JSON.stringify({
        id: created.studyBlock.id,
        expectedVersion: 2,
      }),
    });
    expect(missingRes.status).toBe(404);
  });

  it("enforces same-site fetch, JSON content-type, strict body validation, and no query params", async () => {
    const { server } = await bootServer();

    const badQuery = await fetch(`${server.url}/api/interviews/study-blocks?foo=bar`);
    expect(badQuery.status).toBe(400);

    const noFetchSite = await fetch(`${server.url}/api/interviews/study-blocks`, {
      method: "POST",
      headers: {
        Origin: server.url,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: "Test",
        days: [1],
        startTime: "19:00",
        durationMinutes: 60,
      }),
    });
    expect(noFetchSite.status).toBe(403);

    const wrongType = await fetch(`${server.url}/api/interviews/study-blocks`, {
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

    const strictReject = await fetch(`${server.url}/api/interviews/study-blocks`, {
      method: "POST",
      headers: writeHeaders(server.url),
      body: JSON.stringify({
        title: "Strict test",
        days: [1],
        startTime: "19:00",
        durationMinutes: 60,
        unexpected: true,
      }),
    });
    expect(strictReject.status).toBe(400);
  });
});
