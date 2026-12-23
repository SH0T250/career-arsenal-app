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

async function startLearnServer(): Promise<Harness> {
  const dataRoot = mkdtempSync(join(tmpdir(), "ca-srv-learn-"));
  mkdirSync(join(dataRoot, "data", "cache"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });

  writeFileSync(
    join(dataRoot, "data", "certifications.json"),
    JSON.stringify({
      checked: "2026-12-18",
      certs: [
        {
          id: "ckad",
          name: "CKAD",
          issuer: "CNCF",
          kind: "proctored",
          cost: "$395",
          format: "Hands-on lab exam",
          fit: "Directly addresses Kubernetes gaps",
          plan: "Labs + killer.sh",
          url: "https://training.linuxfoundation.org/",
        },
      ],
    }),
  );

  writeFileSync(
    join(dataRoot, "data", "cache", "awesome-index.json"),
    JSON.stringify({
      at: "2026-12-23T12:00:00.000Z",
      source: "https://github.com/sindresorhus/awesome",
      lists: [
        {
          section: "Learn",
          name: "Free Programming Books",
          url: "https://github.com/EbookFoundation/free-programming-books",
          desc: "Freely available programming books",
        },
      ],
    }),
  );

  writeFileSync(
    join(dataRoot, "reports", "001-northwind.md"),
    "## Gaps\n- Kubernetes\n- Terraform\n",
  );

  const db = openDatabase(":memory:");
  migrate(db, loadMigrations());
  const liveHub = createLiveHub();
  const harness: Harness = {
    server: null as unknown as RunningServer,
    port: 0,
    db,
    liveHub,
    dataRoot,
    refreshes: 0,
  };
  const origBroadcast = liveHub.broadcastRefresh.bind(liveHub);
  liveHub.broadcastRefresh = () => {
    harness.refreshes += 1;
    origBroadcast();
  };

  const server = await startServer({
    port: 0,
    staticDir: publicDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      learn: {
        db,
        dataRoot,
        liveHub,
        now: () => new Date("2026-12-23T12:00:00.000Z"),
      },
    }),
  });
  harness.server = server;
  harness.port = server.port;
  active.push(harness);
  return harness;
}

describe("Learn HTTP routes", () => {
  it("serves GET /api/learn and GET /api/learn/index with Cache-Control: no-store", async () => {
    const h = await startLearnServer();
    const res = await rawRequest(h.port, { method: "GET", path: "/api/learn" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = JSON.parse(res.body);
    expect(body.topics).toEqual([]);
    expect(body.gaps.map((g: { skill: string }) => g.skill)).toEqual(["Kubernetes", "Terraform"]);
    expect(body.certs).toHaveLength(1);
    expect(body.certs[0].id).toBe("ckad");

    const idxRes = await rawRequest(h.port, { method: "GET", path: "/api/learn/index" });
    expect(idxRes.status).toBe(200);
    expect(idxRes.headers["cache-control"]).toBe("no-store");
    const idxBody = JSON.parse(idxRes.body);
    expect(idxBody.lists).toHaveLength(1);
    expect(idxBody.lists[0].name).toBe("Free Programming Books");
  });

  it("enforces same-origin, X-Dashboard: 1, and JSON content-type on POST /api/learn", async () => {
    const h = await startLearnServer();
    const noHeader = await rawRequest(h.port, {
      method: "POST",
      path: "/api/learn",
      headers: {
        "Content-Type": "application/json",
        Origin: `http://127.0.0.1:${h.port}`,
      },
      body: JSON.stringify({ action: "addTopic", name: "Kubernetes" }),
    });
    expect(noHeader.status).toBe(403);

    const wrongType = await rawRequest(h.port, {
      method: "POST",
      path: "/api/learn",
      headers: {
        ...writeHeaders(h.port),
        "Content-Type": "text/plain",
      },
      body: JSON.stringify({ action: "addTopic", name: "Kubernetes" }),
    });
    expect(wrongType.status).toBe(415);
  });

  it("runs full addTopic -> setPath -> toggleStep -> certStatus -> removeTopic lifecycle and broadcasts refreshes", async () => {
    const h = await startLearnServer();
    const post = (payload: unknown) =>
      rawRequest(h.port, {
        method: "POST",
        path: "/api/learn",
        headers: writeHeaders(h.port),
        body: JSON.stringify(payload),
      });

    expect((await post({ action: "addTopic", name: "Kubernetes" })).status).toBe(200);
    expect(
      (
        await post({
          action: "setPath",
          topic: "kubernetes",
          steps: [
            { title: "Pods and Deployments", url: "https://kubernetes.io/docs/", kind: "reading" },
          ],
        })
      ).status,
    ).toBe(200);
    expect(
      (await post({ action: "toggleStep", topic: "kubernetes", step: "s1", done: true })).status,
    ).toBe(200);
    expect((await post({ action: "certStatus", id: "ckad", status: "booked" })).status).toBe(200);

    const mid = JSON.parse((await rawRequest(h.port, { method: "GET", path: "/api/learn" })).body);
    expect(mid.topics[0].doneCount).toBe(1);
    expect(mid.gaps.find((g: { skill: string }) => g.skill === "Kubernetes").onPath).toBe(true);
    expect(mid.certs[0].status).toBe("booked");
    expect(h.refreshes).toBe(4);

    expect((await post({ action: "removeTopic", topic: "kubernetes" })).status).toBe(200);
    expect((await post({ action: "removeTopic", topic: "kubernetes" })).status).toBe(404);
  });
});
