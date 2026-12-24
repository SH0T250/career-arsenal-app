import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer } from "../arsenal/src/server/app.ts";
import { createLiveHub } from "../arsenal/src/server/events.ts";
import { prepRoutes } from "../arsenal/src/server/prep-routes.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function makeServer() {
  const baseDir = mkdtempSync(join(tmpdir(), "ca-prep-routes-"));
  const dataRoot = join(baseDir, "workspace");
  const engineDir = join(baseDir, "engine");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(engineDir, { recursive: true });

  const ws = openWorkspaceDatabase({ dataRoot, engineDir });
  ws.db
    .prepare(
      `INSERT INTO applications (
         id, alias, num, line_no, date, company, via, role, location, url,
         score_text, score, status_raw, status_id, pdf_ready, report_numbers,
         report_file, report_link, report_target, report_text, notes,
         applied_date, applied_date_approx, duplicate_num, search_doc_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "7",
      "7~xyz",
      7,
      1,
      "2026-12-20",
      "Beacon Labs",
      "Direct",
      "Staff Platform Engineer",
      "Remote",
      "https://example.com/jobs/7",
      "4.5/5",
      4.5,
      "Interview",
      "interview",
      0,
      "[]",
      null,
      null,
      null,
      null,
      "Prepare architecture walkthrough.",
      "2026-12-20",
      0,
      0,
      "app:7",
    );

  const liveHub = createLiveHub();
  let broadcasts = 0;
  const orig = liveHub.broadcastRefresh.bind(liveHub);
  liveHub.broadcastRefresh = () => {
    broadcasts += 1;
    orig();
  };

  const server = await startServer({
    port: 0,
    staticDir: join(repoRoot, "arsenal", "public"),
    routes: prepRoutes({
      db: ws.db,
      dataRoot,
      repoRoot,
      engineDir,
      liveHub,
    }),
  });

  cleanups.push(async () => {
    liveHub.close();
    await server.close();
    ws.close();
    rmSync(baseDir, { recursive: true, force: true });
  });

  return { base: server.url, getBroadcasts: () => broadcasts };
}

describe("prep HTTP routes", () => {
  it("serves /prep with strict CSP and validates GET /api/prep endpoints", async () => {
    const { base } = await makeServer();

    const htmlRes = await fetch(`${base}/prep?id=7`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(await htmlRes.text()).toContain("prep-reader.js");

    const listRes = await fetch(`${base}/api/prep`);
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toBe("no-store");
    expect(await listRes.json()).toEqual({ ok: true, items: [], byApplicationId: {} });

    const badQuery = await fetch(`${base}/api/prep?extra=1`);
    expect(badQuery.status).toBe(400);

    const missingPack = await fetch(`${base}/api/prep/pack?applicationId=7`);
    expect(missingPack.status).toBe(404);

    const badId = await fetch(`${base}/api/prep/pack?applicationId=../etc`);
    expect(badId.status).toBe(400);
  });

  it("enforces write security gates and supports build, patch, conflict, and download", async () => {
    const { base, getBroadcasts } = await makeServer();

    // Missing X-Dashboard header -> 403
    const noHeader = await fetch(`${base}/api/prep/build`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ applicationId: "7" }),
    });
    expect(noHeader.status).toBe(403);

    // Wrong Content-Type -> 415
    const badMime = await fetch(`${base}/api/prep/build`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", Origin: base, "X-Dashboard": "1" },
      body: "{}",
    });
    expect(badMime.status).toBe(415);

    // Extra field -> 400
    const extraField = await fetch(`${base}/api/prep/build`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base, "X-Dashboard": "1" },
      body: JSON.stringify({ applicationId: "7", extra: true }),
    });
    expect(extraField.status).toBe(400);

    // Build succeeds and broadcasts SSE
    const buildRes = await fetch(`${base}/api/prep/build`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base, "X-Dashboard": "1" },
      body: JSON.stringify({ applicationId: "7" }),
    });
    expect(buildRes.status).toBe(200);
    const built = (await buildRes.json()) as {
      ok: true;
      pack: { version: number; company: string };
    };
    expect(built.pack.version).toBe(1);
    expect(built.pack.company).toBe("Beacon Labs");
    expect(getBroadcasts()).toBe(1);

    // Patch succeeds
    const patchRes = await fetch(`${base}/api/prep/pack`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Origin: base, "X-Dashboard": "1" },
      body: JSON.stringify({
        applicationId: "7",
        expectedVersion: 1,
        customNotes: "Ask about engineering culture.",
      }),
    });
    expect(patchRes.status).toBe(200);
    expect(getBroadcasts()).toBe(2);

    // Stale patch -> 409
    const staleRes = await fetch(`${base}/api/prep/pack`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Origin: base, "X-Dashboard": "1" },
      body: JSON.stringify({
        applicationId: "7",
        expectedVersion: 1,
        customNotes: "Stale note",
      }),
    });
    expect(staleRes.status).toBe(409);

    // Whitespace-only markdown is rejected with 400
    const blankMd = await fetch(`${base}/api/prep/pack`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Origin: base, "X-Dashboard": "1" },
      body: JSON.stringify({ applicationId: "7", expectedVersion: 2, markdown: "   \n\t  " }),
    });
    expect(blankMd.status).toBe(400);

    // Download Markdown attachment
    const dlRes = await fetch(`${base}/api/prep/download?applicationId=7`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(dlRes.headers.get("content-disposition")).toContain("attachment; filename=");
    expect(dlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await dlRes.text()).toContain("# Interview prep pack: Beacon Labs");
  });
});
