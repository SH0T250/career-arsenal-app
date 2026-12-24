import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { rawRequest, writeHeaders } from "./http-client.ts";
import { publicDir, repoRoot } from "./shell-paths.ts";

let tempRoot: string;
let db: Database;
let server: RunningServer;
let port: number;

beforeAll(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), "ca-server-tools-"));
  mkdirSync(join(tempRoot, "data"), { recursive: true });
  writeFileSync(
    join(tempRoot, "data", "applications.md"),
    [
      "| # | Date | Company | Role | Score | Status |",
      "|---|---|---|---|---|---|",
      "| 1 | 2026-12-23 | Acme | PM | 4.5 | Applied |",
      "",
    ].join("\n"),
    "utf8",
  );
  db = openDatabase(":memory:");
  migrate(db);
  server = await startServer({
    port: 0,
    staticDir: publicDir,
    routes: appRoutes(repoRoot, {
      tools: {
        dataRoot: tempRoot,
        repoRoot,
        db,
      },
    }),
  });
  port = server.port;
});

afterAll(async () => {
  await server.close();
  if (db.isOpen) db.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("tools API routes", () => {
  it("GET /api/tools returns status payload with Cache-Control: no-store", async () => {
    const res = await rawRequest(port, { method: "GET", path: "/api/tools" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = JSON.parse(res.body) as { tools: unknown[]; counts: { green: number } };
    expect(Array.isArray(body.tools)).toBe(true);
    expect(body.tools).toHaveLength(10);
    expect(body.counts.green).toBeGreaterThanOrEqual(3);
  });

  it("GET /api/tools rejects unexpected query parameters with 400", async () => {
    const res = await rawRequest(port, { method: "GET", path: "/api/tools?foo=bar" });
    expect(res.status).toBe(400);
  });

  it("POST /api/tools/recheck rechecks all or one tool and rejects bad inputs", async () => {
    const badMedia = await rawRequest(port, {
      method: "POST",
      path: "/api/tools/recheck",
      headers: { ...writeHeaders(port), "content-type": "text/plain" },
      body: "{}",
    });
    expect(badMedia.status).toBe(415);

    const badTool = await rawRequest(port, {
      method: "POST",
      path: "/api/tools/recheck",
      headers: writeHeaders(port),
      body: JSON.stringify({ id: "nonexistent" }),
    });
    expect(badTool.status).toBe(400);

    const ok = await rawRequest(port, {
      method: "POST",
      path: "/api/tools/recheck",
      headers: writeHeaders(port),
      body: JSON.stringify({ id: "node" }),
    });
    expect(ok.status).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
    const body = JSON.parse(ok.body) as {
      ok: boolean;
      started: string;
      data: { tools: unknown[] };
    };
    expect(body.ok).toBe(true);
    expect(body.started).toBe("node");
    expect(body.data.tools).toHaveLength(10);
  });

  it("POST /api/tools/prefs hides/shows rows and saves notes", async () => {
    const saveNote = await rawRequest(port, {
      method: "POST",
      path: "/api/tools/prefs",
      headers: writeHeaders(port),
      body: JSON.stringify({ op: "note", id: "alerts", note: "Enable next week" }),
    });
    expect(saveNote.status).toBe(200);
    const noteBody = JSON.parse(saveNote.body) as {
      ok: boolean;
      data: { tools: { id: string; note: string; hidden: boolean }[] };
    };
    expect(noteBody.ok).toBe(true);
    expect(noteBody.data.tools.find((t) => t.id === "alerts")?.note).toBe("Enable next week");

    const hide = await rawRequest(port, {
      method: "POST",
      path: "/api/tools/prefs",
      headers: writeHeaders(port),
      body: JSON.stringify({ op: "hide", id: "alerts" }),
    });
    expect(hide.status).toBe(200);
    const hideBody = JSON.parse(hide.body) as {
      data: { tools: { id: string; hidden: boolean }[] };
    };
    expect(hideBody.data.tools.find((t) => t.id === "alerts")?.hidden).toBe(true);

    const show = await rawRequest(port, {
      method: "POST",
      path: "/api/tools/prefs",
      headers: writeHeaders(port),
      body: JSON.stringify({ op: "show", id: "alerts" }),
    });
    expect(show.status).toBe(200);
    const showBody = JSON.parse(show.body) as {
      data: { tools: { id: string; hidden: boolean }[] };
    };
    expect(showBody.data.tools.find((t) => t.id === "alerts")?.hidden).toBe(false);
  });

  it("returns 503 when database is closed", async () => {
    const closedDb = openDatabase(":memory:");
    migrate(closedDb);
    closedDb.close();
    const closedServer = await startServer({
      port: 0,
      staticDir: publicDir,
      routes: appRoutes(repoRoot, {
        tools: { dataRoot: tempRoot, repoRoot, db: closedDb },
      }),
    });
    try {
      const res = await rawRequest(closedServer.port, { method: "GET", path: "/api/tools" });
      expect(res.status).toBe(503);
    } finally {
      await closedServer.close();
    }
  });
});
