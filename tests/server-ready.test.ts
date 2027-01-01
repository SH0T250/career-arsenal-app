import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function startReadyServer(): Promise<Harness> {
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
      ready: { db, liveHub },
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

describe("Ready to Send HTTP routes", () => {
  it("serves GET /ready with 200 HTML and strict CSP headers", async () => {
    const { port } = await startReadyServer();
    const res = await rawRequest(port, { path: "/ready" });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(res.headers["content-security-policy"]).not.toContain("unsafe-inline");
    expect(res.body).toContain('<link rel="stylesheet" href="/css/ready.css" />');
  });

  it("returns an empty ready payload with no-store cache header and rejects query params", async () => {
    const { port } = await startReadyServer();
    const okRes = await rawRequest(port, { path: "/api/ready" });
    expect(okRes.status).toBe(200);
    expect(okRes.headers["cache-control"]).toBe("no-store");
    const body = JSON.parse(okRes.body);
    expect(body.ready).toEqual([]);
    expect(body.held).toEqual([]);
    expect(body.counts).toEqual({
      ready: 0,
      approved: 0,
      pending: 0,
      approvable: 0,
      incompletePending: 0,
      held: 0,
    });
    expect(body.undoState).toEqual({ canUndo: false, count: 0 });

    const badQuery = await rawRequest(port, { path: "/api/ready?x=1" });
    expect(badQuery.status).toBe(400);
  });

  it("enforces same-origin and X-Dashboard: 1 on writes and validates bodies with Zod strict", async () => {
    const { port } = await startReadyServer();

    const noHeader = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/decision",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ row: 1, decision: "approve" }),
    });
    expect(noHeader.status).toBe(403);

    const badOrigin = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/decision",
      headers: {
        Origin: "https://evil.example.com",
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ row: 1, decision: "approve" }),
    });
    expect(badOrigin.status).toBe(403);

    const extraField = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/decision",
      headers: writeHeaders(port),
      body: JSON.stringify({ row: 1, decision: "approve", extra: true }),
    });
    expect(extraField.status).toBe(400);

    const badUrl = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/packet",
      headers: writeHeaders(port),
      body: JSON.stringify({
        company: "Northwind",
        role: "Engineer",
        applyUrl: "javascript:alert(1)",
      }),
    });
    expect(badUrl.status).toBe(400);
  });

  it("serves confined /pdf/ and /doc/ files from output/ and rejects traversal or wrong extensions", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "arsenal-ready-files-"));
    mkdirSync(join(dataRoot, "output"), { recursive: true });
    writeFileSync(join(dataRoot, "output", "resume.pdf"), "%PDF-1.4 test");
    writeFileSync(join(dataRoot, "output", "cover.docx"), "PKdocx");
    const db = openDatabase(":memory:");
    migrate(db, loadMigrations());
    const liveHub = createLiveHub();
    const server = await startServer({
      port: 0,
      staticDir: publicDir,
      routes: appRoutes(repoRoot, { liveHub, ready: { db, dataRoot, liveHub } }),
    });
    active.push({ server, port: server.port, db, liveHub, refreshes: 0 });
    try {
      const pdfRes = await rawRequest(server.port, { path: "/pdf/resume.pdf" });
      expect(pdfRes.status).toBe(200);
      expect(pdfRes.headers["content-type"]).toBe("application/pdf");

      const docRes = await rawRequest(server.port, { path: "/doc/cover.docx" });
      expect(docRes.status).toBe(200);
      expect(docRes.headers["content-type"]).toBe(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      );

      expect((await rawRequest(server.port, { path: "/pdf/missing.pdf" })).status).toBe(404);
      expect((await rawRequest(server.port, { path: "/pdf/..%2Fsecret.pdf" })).status).toBe(400);
      expect((await rawRequest(server.port, { path: "/pdf/cover.docx" })).status).toBe(400);
      expect((await rawRequest(server.port, { path: "/doc/resume.pdf" })).status).toBe(400);
      expect(
        (await rawRequest(server.port, { path: "/doc/missing.docx" })).headers[
          "content-disposition"
        ],
      ).toBeUndefined();

      // Symlink pointing outside output/ must be refused
      const outside = join(dataRoot, "secret.pdf");
      writeFileSync(outside, "secret");
      try {
        symlinkSync(outside, join(dataRoot, "output", "escape.pdf"));
        expect((await rawRequest(server.port, { path: "/pdf/escape.pdf" })).status).toBe(404);
      } catch {
        // Windows without symlink privilege skips link creation.
      }

      const badBulk = await rawRequest(server.port, {
        method: "POST",
        path: "/api/ready/approve-all",
        headers: writeHeaders(server.port),
        body: JSON.stringify({ extra: true }),
      });
      expect(badBulk.status).toBe(400);
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it("runs full packet, decision, Approve All, Undo, and Career Costs lifecycle over HTTP", async () => {
    const harness = await startReadyServer();
    const { port } = harness;

    const create1 = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/packet",
      headers: writeHeaders(port),
      body: JSON.stringify({
        row: 11,
        company: "Northwind Labs",
        role: "Platform Engineer",
        location: "Remote",
        pay: "$120k",
        fit: 4.5,
        applyUrl: "https://jobs.example.com/11",
        cover: "northwind-cover.pdf",
      }),
    });
    expect(create1.status).toBe(201);

    const create2 = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/packet",
      headers: writeHeaders(port),
      body: JSON.stringify({
        row: 12,
        company: "Paper Lantern Studio",
        role: "Product Analyst",
        fit: 3.9,
        cover: "paper-lantern-cover.pdf",
      }),
    });
    expect(create2.status).toBe(201);

    const approveAll = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/approve-all",
      headers: writeHeaders(port),
      body: JSON.stringify({}),
    });
    expect(approveAll.status).toBe(200);
    expect(JSON.parse(approveAll.body)).toMatchObject({ ok: true, count: 2, canUndo: true });

    const stateRes = await rawRequest(port, { path: "/api/ready/approve-all/state" });
    expect(stateRes.status).toBe(200);
    const approvedBody = JSON.parse(approveAll.body) as { batchId: string };
    expect(approvedBody.batchId).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(JSON.parse(stateRes.body)).toEqual({
      canUndo: true,
      count: 2,
      batchId: approvedBody.batchId,
    });

    const undoRes = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/approve-all/undo",
      headers: writeHeaders(port),
      body: JSON.stringify({}),
    });
    expect(undoRes.status).toBe(200);
    expect(JSON.parse(undoRes.body)).toEqual({ ok: true, restored: [11, 12], kept: [] });

    const costRes = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/cost",
      headers: writeHeaders(port),
      body: JSON.stringify({
        service: "Board Pro",
        plan: "Plus",
        amount: 29,
        cycle: "monthly",
        nextCharge: "2026-12-28",
      }),
    });
    expect(costRes.status).toBe(201);
    const costId = JSON.parse(costRes.body).item.id;

    const delBody = JSON.stringify({ id: costId });
    const delCost = await rawRequest(port, {
      method: "DELETE",
      path: "/api/ready/cost",
      headers: { ...writeHeaders(port), "content-length": String(Buffer.byteLength(delBody)) },
      body: delBody,
    });
    expect(delCost.status).toBe(200);
    expect(harness.refreshes).toBeGreaterThanOrEqual(5);
  });
});
