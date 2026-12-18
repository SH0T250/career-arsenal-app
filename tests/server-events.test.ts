import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { sendJson, startServer } from "../arsenal/src/server/app.ts";
import { createLiveHub, statusResponseSchema } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { SECURITY_HEADERS } from "../arsenal/src/server/security.ts";
import { createWorkspaceWatcher } from "../arsenal/src/server/watcher.ts";
import { rawRequest, writeHeaders } from "./http-client.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const staticDir = join(repoRoot, "arsenal", "public");
const made: string[] = [];

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

interface SseClient {
  status: number;
  headers: IncomingMessage["headers"];
  chunks: string[];
  waitForText: (needle: string, timeoutMs?: number) => Promise<string>;
  close: () => void;
}

function connectSse(port: number, hostHeader?: string): Promise<SseClient> {
  return new Promise((resolve, reject) => {
    const req: ClientRequest = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/api/events",
        method: "GET",
        headers: hostHeader ? { Host: hostHeader } : undefined,
      },
      (res) => {
        res.setEncoding("utf8");
        const chunks: string[] = [];
        const waiters: Array<() => void> = [];
        res.on("data", (chunk: string) => {
          chunks.push(chunk);
          for (const wake of waiters.splice(0)) wake();
        });
        const joined = (): string => chunks.join("");
        const waitForText = (needle: string, timeoutMs = 2000): Promise<string> =>
          new Promise((resWait, rejWait) => {
            if (joined().includes(needle)) {
              resWait(joined());
              return;
            }
            const timer = setTimeout(
              () => rejWait(new Error(`Timed out waiting for ${needle}`)),
              timeoutMs,
            );
            const check = (): void => {
              if (joined().includes(needle)) {
                clearTimeout(timer);
                resWait(joined());
              } else {
                waiters.push(check);
              }
            };
            waiters.push(check);
          });
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          chunks,
          waitForText,
          close: () => {
            req.destroy();
            res.destroy();
          },
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("live SSE hub and /api/status", () => {
  it("streams ready and refresh events with security headers and enforces client cap", async () => {
    const liveHub = createLiveHub({ maxClients: 2, keepAliveMs: 60_000 });
    const server = await startServer({
      port: 0,
      staticDir,
      routes: appRoutes(repoRoot, {
        liveHub,
        getStatus: () => ({
          ok: true,
          live: !liveHub.closed,
          dbReady: true,
          watchedCount: 3,
          lastChangeAt: liveHub.lastChangeAt,
        }),
      }),
      onBeforeClose: () => liveHub.close(),
    });

    const openClients: SseClient[] = [];
    try {
      const badOrigin = await rawRequest(server.port, {
        path: "/api/events",
        headers: { Origin: "http://evil.example:9999" },
      });
      expect(badOrigin.status).toBe(403);

      const badFetchSite = await rawRequest(server.port, {
        path: "/api/events",
        headers: { "Sec-Fetch-Site": "cross-site" },
      });
      expect(badFetchSite.status).toBe(403);

      const badHost = await rawRequest(server.port, {
        path: "/api/events",
        headers: { Host: "evil.example:7777" },
      });
      expect(badHost.status).toBe(403);

      const postBare = await rawRequest(server.port, { method: "POST", path: "/api/events" });
      expect(postBare.status).toBe(403);
      const postSame = await rawRequest(server.port, {
        method: "POST",
        path: "/api/events",
        headers: writeHeaders(server.port),
      });
      expect(postSame.status).toBe(404);

      const c1 = await connectSse(server.port);
      openClients.push(c1);
      expect(c1.status).toBe(200);
      expect(c1.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
      expect(c1.headers["cache-control"]).toBe("no-store");
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        expect(c1.headers[name.toLowerCase()]).toBe(value);
      }
      await c1.waitForText("event: ready");

      const c2 = await connectSse(server.port);
      openClients.push(c2);
      await c2.waitForText("event: ready");
      expect(liveHub.clientCount).toBe(2);

      const capped = await rawRequest(server.port, { path: "/api/events" });
      expect(capped.status).toBe(503);
      expect(JSON.parse(capped.body)).toEqual({
        ok: false,
        error: { code: "too_many_clients", message: "Too many live connections open." },
      });

      liveHub.broadcastRefresh();
      const text = await c1.waitForText("event: refresh");
      expect(text).toContain('"reason":"change"');

      const statusRes = await rawRequest(server.port, { path: "/api/status" });
      expect(statusRes.status).toBe(200);
      expect(statusRes.headers["cache-control"]).toBe("no-store");
      const parsed = statusResponseSchema.parse(JSON.parse(statusRes.body));
      expect(parsed.live).toBe(true);
      expect(parsed.dbReady).toBe(true);
      expect(parsed.watchedCount).toBe(3);
      expect(parsed.lastChangeAt).not.toBeNull();
      expect(statusRes.body).not.toContain(repoRoot);

      c2.close();
      await new Promise((r) => setTimeout(r, 80));
      expect(liveHub.clientCount).toBe(1);
    } finally {
      for (const client of openClients) client.close();
      await server.close();
    }
  });

  it("drops a stalled SSE client whose buffered writes exceed maxClientBufferBytes", () => {
    const liveHub = createLiveHub({ maxClientBufferBytes: 256, keepAliveMs: 60_000 });
    let destroyed = false;
    let buffered = 0;
    const fakeReq = {
      headers: {},
      socket: { setTimeout: () => undefined },
      once: () => undefined,
    } as unknown as IncomingMessage;
    const fakeRes = {
      destroyed: false,
      writableEnded: false,
      get writableLength() {
        return buffered;
      },
      setTimeout: () => undefined,
      writeHead: () => undefined,
      flushHeaders: () => undefined,
      once: () => undefined,
      write: (chunk: string) => {
        buffered += Buffer.byteLength(chunk);
        return false;
      },
      destroy: () => {
        destroyed = true;
      },
    } as unknown as ServerResponse;

    liveHub.handleEvents(fakeReq, fakeRes);
    expect(liveHub.clientCount).toBe(1);
    for (let i = 0; i < 10; i += 1) liveHub.broadcastRefresh();
    expect(destroyed).toBe(true);
    expect(liveHub.clientCount).toBe(0);
    liveHub.close();
  });

  it("closes SSE streams before draining and closes SQLite only after in-flight requests finish", async () => {
    const base = mkdtempSync(join(tmpdir(), "arsenal-shutdown-"));
    made.push(base);
    const engineDir = join(base, "engine");
    const dataRoot = join(base, "workspace");
    mkdirSync(engineDir);
    mkdirSync(join(dataRoot, "data"), { recursive: true });

    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    const liveHub = createLiveHub();
    const watcher = createWorkspaceWatcher({
      dataRoot,
      onChange: () => liveHub.broadcastRefresh(),
    });

    let releaseSlow!: () => void;
    let slowStarted!: () => void;
    const slowReady = new Promise<void>((r) => {
      slowStarted = r;
    });
    let dbOpenDuringSlow = false;

    const server = await startServer({
      port: 0,
      graceMs: 5000,
      staticDir,
      routes: [
        ...appRoutes(repoRoot, { liveHub }),
        {
          method: "GET",
          path: "/api/slow",
          handler: async (_req, res) => {
            slowStarted();
            await new Promise<void>((r) => {
              releaseSlow = r;
            });
            dbOpenDuringSlow = wsDb.db.isOpen;
            sendJson(res, 200, { ok: true, dbOpen: dbOpenDuringSlow });
          },
        },
      ],
      onBeforeClose: () => {
        watcher.close();
        liveHub.close();
      },
      onAfterClose: () => {
        wsDb.close();
      },
    });

    const client = await connectSse(server.port);
    await client.waitForText("event: ready");

    const slowReq = rawRequest(server.port, { path: "/api/slow" });
    await slowReady;

    const closing = server.close();
    // Watcher and liveHub closed immediately, while DB stays open for the in-flight request.
    expect(liveHub.closed).toBe(true);
    expect(watcher.watchedCount).toBe(0);
    expect(wsDb.db.isOpen).toBe(true);

    releaseSlow();
    const slowRes = await slowReq;
    expect(slowRes.status).toBe(200);
    expect(dbOpenDuringSlow).toBe(true);

    await closing;
    client.close();
    expect(wsDb.db.isOpen).toBe(false);
  });

  it("handles reentrant close() from onBeforeClose without running hooks twice", async () => {
    let beforeRuns = 0;
    let afterRuns = 0;
    const ref: { close?: () => Promise<void> } = {};
    const handle = await startServer({
      port: 0,
      staticDir,
      routes: appRoutes(repoRoot),
      onBeforeClose: () => {
        beforeRuns += 1;
        void ref.close?.();
      },
      onAfterClose: () => {
        afterRuns += 1;
      },
    });
    ref.close = handle.close;
    await handle.close();
    expect(beforeRuns).toBe(1);
    expect(afterRuns).toBe(1);
  });
});
