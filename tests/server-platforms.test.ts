import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { createLiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const staticDir = join(repoRoot, "arsenal", "public");
const engineDir = join(repoRoot, "engine");

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function bootPlatformsServer(): Promise<{ server: RunningServer; dataRoot: string }> {
  const dataRoot = mkdtempSync(join(tmpdir(), "arsenal-srv-platforms-"));
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  writeFileSync(
    join(dataRoot, "data", "gig-platforms.json"),
    JSON.stringify({
      checked: "2026-12-18",
      guide: { checked: "2026-12-18", status: "Verify onboarding before applying." },
      ai: [
        {
          id: "northstar-ai",
          name: "Northstar AI",
          url: "https://northstar.example.com/",
          rating: 4.2,
          priority: 1,
          kind: "AI evaluation",
          what: "Task-based model evaluation.",
          sources: ["https://www.reddit.com/r/workonline/1"],
        },
      ],
      local: [],
    }),
  );

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  const liveHub = createLiveHub();
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      platforms: {
        db: wsDb.db,
        dataRoot,
        liveHub,
        now: () => new Date("2026-12-23T12:00:00Z"),
      },
    }),
  });

  cleanups.push(async () => {
    liveHub.close();
    await server.close();
    wsDb.db.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });

  return { server, dataRoot };
}

describe("Platforms API routes", () => {
  it("returns curated platforms on GET /api/platforms and rejects query parameters", async () => {
    const { server } = await bootPlatformsServer();
    const res = await fetch(server.url + "/api/platforms");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { ai: { id: string; status: string }[] };
    expect(body.ai).toHaveLength(1);
    expect(body.ai[0]?.id).toBe("northstar-ai");
    expect(body.ai[0]?.status).toBe("");

    const badQuery = await fetch(server.url + "/api/platforms?foo=1");
    expect(badQuery.status).toBe(400);
  });

  it("enforces same-origin, X-Dashboard header, Content-Type, and strict Zod on POST /api/platforms", async () => {
    const { server } = await bootPlatformsServer();

    const noHeader = await fetch(server.url + "/api/platforms", {
      method: "POST",
      headers: {
        Origin: server.url,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: "northstar-ai", status: "active" }),
    });
    expect(noHeader.status).toBe(403);

    const badOrigin = await fetch(server.url + "/api/platforms", {
      method: "POST",
      headers: {
        Origin: "https://evil.example.com",
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: "northstar-ai", status: "active" }),
    });
    expect(badOrigin.status).toBe(403);

    const badContentType = await fetch(server.url + "/api/platforms", {
      method: "POST",
      headers: {
        Origin: server.url,
        "X-Dashboard": "1",
        "Content-Type": "text/plain",
      },
      body: JSON.stringify({ id: "northstar-ai", status: "active" }),
    });
    expect(badContentType.status).toBe(415);

    const badStatus = await fetch(server.url + "/api/platforms", {
      method: "POST",
      headers: {
        Origin: server.url,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: "northstar-ai", status: "invalid" }),
    });
    expect(badStatus.status).toBe(400);

    const ok = await fetch(server.url + "/api/platforms", {
      method: "POST",
      headers: {
        Origin: server.url,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: "northstar-ai", status: "active" }),
    });
    expect(ok.status).toBe(200);
    const saved = (await ok.json()) as { ok: boolean; status: string; statusAt: string };
    expect(saved).toEqual({
      ok: true,
      id: "northstar-ai",
      status: "active",
      statusAt: "2026-12-23",
    });

    const after = (await (await fetch(server.url + "/api/platforms")).json()) as {
      ai: { status: string }[];
    };
    expect(after.ai[0]?.status).toBe("active");
  });
});
