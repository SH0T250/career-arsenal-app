import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
  dataRoot: string;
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
    rmSync(item.dataRoot, { recursive: true, force: true });
  }
});

async function startAnswersServer(): Promise<Harness> {
  const dataRoot = mkdtempSync(join(tmpdir(), "ca-srv-answers-"));
  mkdirSync(join(dataRoot, "config"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });
  writeFileSync(
    join(dataRoot, "config", "profile.yml"),
    [
      "application_defaults:",
      "  screener_answers:",
      "    requires_visa_sponsorship_now_or_future: false",
    ].join("\n"),
  );
  writeFileSync(
    join(dataRoot, "reports", "001-northwind-labs-2026-11-03.md"),
    [
      "# Report",
      "",
      "## Application Answers",
      "",
      "**Date:** 2026-11-03",
      "**State:** submitted",
      "",
      "### Selections made",
      "",
      "1. **Years of Python experience:** 5 years",
      "",
    ].join("\n"),
  );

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
      answers: { db, dataRoot, liveHub },
    }),
  });

  const harness: Harness = {
    server,
    port: server.port,
    db,
    liveHub,
    dataRoot,
    get refreshes() {
      return refreshes;
    },
  };
  active.push(harness);
  return harness;
}

describe("Answers HTTP routes", () => {
  it("serves GET /api/answers with rules, standing, saved, needed, review, and learned", async () => {
    const { port } = await startAnswersServer();
    const res = await rawRequest(port, { path: "/api/answers" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = JSON.parse(res.body);
    expect(body.rules.can.length).toBeGreaterThan(0);
    expect(body.standing.some((s: { topic: string }) => s.topic === "sponsorship")).toBe(true);
    expect(body.learned).toHaveLength(1);
    expect(body.learned[0].question).toBe("Years of Python experience");

    const badQuery = await rawRequest(port, { path: "/api/answers?foo=1" });
    expect(badQuery.status).toBe(400);
  });

  it("enforces same-origin, X-Dashboard, and JSON content-type on POST /api/answers", async () => {
    const { port } = await startAnswersServer();
    const noHeaders = await rawRequest(port, {
      method: "POST",
      path: "/api/answers",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "save", question: "Q", answer: "A" }),
    });
    expect(noHeaders.status).toBe(403);

    const wrongType = await rawRequest(port, {
      method: "POST",
      path: "/api/answers",
      headers: { ...writeHeaders(port), "Content-Type": "text/plain" },
      body: "hello",
    });
    expect(wrongType.status).toBe(415);

    const disallowedAction = await rawRequest(port, {
      method: "POST",
      path: "/api/answers",
      headers: writeHeaders(port),
      body: JSON.stringify({ action: "need", question: "Q" }),
    });
    expect(disallowedAction.status).toBe(400);
  });

  it("supports save, update, delete, and hide and broadcasts SSE refreshes", async () => {
    const harness = await startAnswersServer();
    const { port } = harness;

    const addRes = await rawRequest(port, {
      method: "POST",
      path: "/api/answers",
      headers: writeHeaders(port),
      body: JSON.stringify({
        action: "save",
        question: "Willing to work weekends?",
        answer: "Occasionally",
      }),
    });
    expect(addRes.status).toBe(200);
    const added = JSON.parse(addRes.body);
    expect(added.ok).toBe(true);
    expect(typeof added.id).toBe("string");
    expect(harness.refreshes).toBe(1);

    const updateRes = await rawRequest(port, {
      method: "POST",
      path: "/api/answers",
      headers: writeHeaders(port),
      body: JSON.stringify({
        action: "save",
        id: added.id,
        answer: "Yes",
      }),
    });
    expect(updateRes.status).toBe(200);
    expect(harness.refreshes).toBe(2);

    const getRes = await rawRequest(port, { path: "/api/answers" });
    const bank = JSON.parse(getRes.body);
    expect(bank.saved).toHaveLength(1);
    expect(bank.saved[0].answer).toBe("Yes");
    const learnedKey = bank.learned[0].key;

    const hideRes = await rawRequest(port, {
      method: "POST",
      path: "/api/answers",
      headers: writeHeaders(port),
      body: JSON.stringify({ action: "hide", key: learnedKey }),
    });
    expect(hideRes.status).toBe(200);

    const delRes = await rawRequest(port, {
      method: "POST",
      path: "/api/answers",
      headers: writeHeaders(port),
      body: JSON.stringify({ action: "delete", id: added.id }),
    });
    expect(delRes.status).toBe(200);

    const missingDel = await rawRequest(port, {
      method: "POST",
      path: "/api/answers",
      headers: writeHeaders(port),
      body: JSON.stringify({ action: "delete", id: added.id }),
    });
    expect(missingDel.status).toBe(404);
  });
});
