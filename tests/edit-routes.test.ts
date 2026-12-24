import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startServer } from "../arsenal/src/server/app.ts";
import { createLiveHub } from "../arsenal/src/server/events.ts";
import { editRoutes } from "../arsenal/src/server/edit-routes.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function makeServer() {
  const dataRoot = mkdtempSync(join(tmpdir(), "ca-edit-routes-"));
  const staticDir = mkdtempSync(join(tmpdir(), "ca-edit-static-"));
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  const liveHub = createLiveHub();
  let broadcasts = 0;
  const origBroadcast = liveHub.broadcastRefresh.bind(liveHub);
  liveHub.broadcastRefresh = () => {
    broadcasts += 1;
    origBroadcast();
  };

  const server = await startServer({
    port: 0,
    staticDir,
    routes: editRoutes({ dataRoot, liveHub }),
  });

  cleanups.push(async () => {
    liveHub.close();
    await server.close();
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(staticDir, { recursive: true, force: true });
  });

  return {
    base: server.url,
    dataRoot,
    getBroadcasts: () => broadcasts,
  };
}

describe("edit mode HTTP routes", () => {
  it("returns default state and history with Cache-Control: no-store and rejects query params", async () => {
    const { base } = await makeServer();

    const stateRes = await fetch(`${base}/api/edit/state`);
    expect(stateRes.status).toBe(200);
    expect(stateRes.headers.get("cache-control")).toBe("no-store");
    const state = await stateRes.json();
    expect(state).toEqual({
      ok: true,
      layout: { version: 1, panels: {} },
      followups: {},
      history: [],
      nextUndo: null,
    });

    const histRes = await fetch(`${base}/api/edit/history`);
    expect(histRes.status).toBe(200);
    expect(await histRes.json()).toEqual({ ok: true, items: [] });

    const badQuery = await fetch(`${base}/api/edit/state?extra=1`);
    expect(badQuery.status).toBe(400);
  });

  it("enforces X-Dashboard, same-origin Origin, JSON Content-Type (415), and strict Zod (400)", async () => {
    const { base } = await makeServer();

    // Missing X-Dashboard header -> 403
    const noHeader = await fetch(`${base}/api/edit/layout`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ op: "reset-layout" }),
    });
    expect(noHeader.status).toBe(403);

    // Cross-origin Origin -> 403
    const badOrigin = await fetch(`${base}/api/edit/layout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Dashboard": "1",
        Origin: "http://evil.example",
      },
      body: JSON.stringify({ op: "reset-layout" }),
    });
    expect(badOrigin.status).toBe(403);

    // Non-JSON Content-Type -> 415
    const badType = await fetch(`${base}/api/edit/layout`, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "X-Dashboard": "1",
        Origin: base,
      },
      body: JSON.stringify({ op: "reset-layout" }),
    });
    expect(badType.status).toBe(415);

    // Extra field rejected by strict Zod -> 400
    const badBody = await fetch(`${base}/api/edit/layout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Dashboard": "1",
        Origin: base,
      },
      body: JSON.stringify({ op: "reset-layout", extra: true }),
    });
    expect(badBody.status).toBe(400);

    // Invalid calendar date -> 400
    const badDate = await fetch(`${base}/api/edit/followup`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Dashboard": "1",
        Origin: base,
      },
      body: JSON.stringify({ id: "1", date: "2026-02-30" }),
    });
    expect(badDate.status).toBe(400);
  });

  it("mutates layout, tool prefs, and follow-ups, broadcasts SSE refresh, and undoes cleanly", async () => {
    const { base, getBroadcasts } = await makeServer();
    const headers = {
      "Content-Type": "application/json",
      "X-Dashboard": "1",
      Origin: base,
    };

    const layoutRes = await fetch(`${base}/api/edit/layout`, {
      method: "POST",
      headers,
      body: JSON.stringify({ op: "panel-title", id: "attention", title: "Priority" }),
    });
    expect(layoutRes.status).toBe(200);
    const layoutJson = (await layoutRes.json()) as {
      ok: boolean;
      state: { layout: { panels: { attention?: { title?: string } } } };
    };
    expect(layoutJson.ok).toBe(true);
    expect(layoutJson.state.layout.panels.attention?.title).toBe("Priority");

    const toolRes = await fetch(`${base}/api/edit/tool`, {
      method: "POST",
      headers,
      body: JSON.stringify({ op: "note", id: "node", note: "Node 22" }),
    });
    expect(toolRes.status).toBe(200);

    const fuRes = await fetch(`${base}/api/edit/followup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "7", date: "2026-12-29" }),
    });
    expect(fuRes.status).toBe(200);
    const fuJson = (await fuRes.json()) as { state: { followups: Record<string, string> } };
    expect(fuJson.state.followups["7"]).toBe("2026-12-29");

    // Stale expected backup id returns 409 conflict
    const staleUndo = await fetch(`${base}/api/edit/undo`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "wrong-backup-id" }),
    });
    expect(staleUndo.status).toBe(409);

    const undoRes = await fetch(`${base}/api/edit/undo`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(undoRes.status).toBe(200);
    const undoJson = (await undoRes.json()) as {
      ok: boolean;
      state: { followups: Record<string, string> };
    };
    expect(undoJson.ok).toBe(true);
    expect(undoJson.state.followups).toEqual({});
    expect(getBroadcasts()).toBe(4);
  });

  it("refuses a missing or blank follow-up date and clears only on explicit null", async () => {
    const { base } = await makeServer();
    const headers = {
      "Content-Type": "application/json",
      "X-Dashboard": "1",
      Origin: base,
    };
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    expect((await post("/api/edit/followup", { id: "7", date: "2026-12-29" })).status).toBe(200);
    expect((await post("/api/edit/followup", { id: "7" })).status).toBe(400);
    expect((await post("/api/edit/followup", { id: "7", date: "" })).status).toBe(400);
    expect((await post("/api/edit/followup", { id: "7", date: "   " })).status).toBe(400);
    const state = (await (await fetch(`${base}/api/edit/state`)).json()) as {
      followups: Record<string, string>;
    };
    expect(state.followups["7"]).toBe("2026-12-29");
    expect((await post("/api/edit/followup", { id: "7", date: null })).status).toBe(200);
  });

  it("skips a blocked Undo entry successfully and broadcasts a refresh", async () => {
    const { base, dataRoot, getBroadcasts } = await makeServer();
    const headers = {
      "Content-Type": "application/json",
      "X-Dashboard": "1",
      Origin: base,
    };
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    expect(
      (await post("/api/edit/layout", { op: "panel-hidden", id: "hero", hidden: true })).status,
    ).toBe(200);
    expect(
      (await post("/api/edit/tool", { op: "note", id: "database", note: "Tool note" })).status,
    ).toBe(200);
    const stateBefore = (await (await fetch(`${base}/api/edit/state`)).json()) as {
      nextUndo: { id: string } | null;
    };
    const blockedId = stateBefore.nextUndo!.id;
    const prefsPath = join(dataRoot, "data", "tools-panel.json");
    const outside = JSON.stringify({ version: 1, rows: { database: { note: "Edited outside" } } });
    writeFileSync(prefsPath, outside, "utf8");
    expect((await post("/api/edit/undo", { id: blockedId })).status).toBe(409);
    const broadcastsBefore = getBroadcasts();
    const skip = await post("/api/edit/undo", { id: blockedId, dismissBlocked: true });
    expect(skip.status).toBe(200);
    const skipJson = (await skip.json()) as {
      label: string;
      state: {
        nextUndo: { id: string } | null;
        layout: { panels: Record<string, { hidden?: boolean }> };
      };
    };
    expect(skipJson.label).toContain("Skipped blocked change");
    expect(getBroadcasts()).toBe(broadcastsBefore + 1);
    // The outside edit is untouched, and the older layout edit can be undone again.
    expect(readFileSync(prefsPath, "utf8")).toBe(outside);
    expect(skipJson.state.nextUndo!.id).not.toBe(blockedId);
    const undo = await post("/api/edit/undo", { id: skipJson.state.nextUndo!.id });
    expect(undo.status).toBe(200);
    const layoutState = (await (await fetch(`${base}/api/edit/state`)).json()) as {
      layout: { panels: Record<string, { hidden?: boolean }> };
    };
    expect(layoutState.layout.panels.hero?.hidden ?? false).toBe(false);
  });

  it("skips a blocked Undo entry only through dismissBlocked with its id", async () => {
    const { base } = await makeServer();
    const headers = {
      "Content-Type": "application/json",
      "X-Dashboard": "1",
      Origin: base,
    };
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    expect((await post("/api/edit/undo", { dismissBlocked: true })).status).toBe(400);
    expect((await post("/api/edit/undo", { id: "missing", dismissBlocked: true })).status).toBe(
      400,
    );
  });
});
