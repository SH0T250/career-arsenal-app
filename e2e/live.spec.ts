import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer } from "../arsenal/src/server/app.ts";
import { createLiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { createWorkspaceWatcher } from "../arsenal/src/server/watcher.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const staticDir = join(repoRoot, "arsenal", "public");

test("connects to /api/events, shows Live (local), serves /api/status, and supports Refresh button", async ({
  page,
  request,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto("/");

  const statusChip = page.locator("#live-status");
  await expect(statusChip).toHaveAttribute("data-state", "live");
  await expect(statusChip).toContainText("Live (local)");

  const statusRes = await request.get("/api/status");
  expect(statusRes.status()).toBe(200);
  const statusJson = (await statusRes.json()) as {
    ok: boolean;
    live: boolean;
    dbReady: boolean;
    watchedCount: number;
  };
  expect(statusJson.ok).toBe(true);
  expect(statusJson.live).toBe(true);
  expect(statusJson.dbReady).toBe(true);
  expect(statusJson.watchedCount).toBeGreaterThanOrEqual(1);

  const refreshBtn = page.getByRole("button", { name: "Refresh" });
  await expect(refreshBtn).toBeVisible();
  const box = await refreshBtn.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThanOrEqual(44);

  // Clicking Refresh dispatches career-arsenal:refresh without reloading the page.
  const navCountBefore = await page.evaluate(
    () => performance.getEntriesByType("navigation").length,
  );
  await page.evaluate(() => {
    (window as unknown as { __refreshes?: Array<{ reason: string }> }).__refreshes = [];
    window.addEventListener("career-arsenal:refresh", (event) => {
      const detail = (event as CustomEvent<{ reason: string }>).detail;
      (window as unknown as { __refreshes: Array<{ reason: string }> }).__refreshes.push(detail);
    });
  });

  await refreshBtn.click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __refreshes?: Array<{ reason: string }> }).__refreshes?.length ??
          0,
      ),
    )
    .toBe(1);
  const reasons = await page.evaluate(() =>
    (window as unknown as { __refreshes: Array<{ reason: string }> }).__refreshes.map(
      (r) => r.reason,
    ),
  );
  expect(reasons).toEqual(["manual"]);
  const navCountAfter = await page.evaluate(
    () => performance.getEntriesByType("navigation").length,
  );
  expect(navCountAfter).toBe(navCountBefore);

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("receives a live refresh event without reload when a watched workspace file changes", async ({
  page,
}) => {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-live-"));
  const engineDir = join(base, "engine");
  const dataRoot = join(base, "workspace");
  mkdirSync(engineDir);
  mkdirSync(join(dataRoot, "data"), { recursive: true });

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  const liveHub = createLiveHub();
  const watcher = createWorkspaceWatcher({
    dataRoot,
    debounceMs: 60,
    onChange: () => liveHub.broadcastRefresh("change"),
  });
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      getStatus: () => ({
        ok: true,
        live: true,
        dbReady: true,
        watchedCount: watcher.watchedCount,
        lastChangeAt: liveHub.lastChangeAt,
      }),
    }),
    onClose: () => {
      watcher.close();
      liveHub.close();
      wsDb.close();
    },
  });

  try {
    await page.goto(server.url);
    const statusChip = page.locator("#live-status");
    await expect(statusChip).toHaveAttribute("data-state", "live");
    await expect(statusChip).not.toHaveAttribute("data-last-refresh", /.+/);

    writeFileSync(join(dataRoot, "data", "applications.md"), "# Updated\n");

    await expect(statusChip).toHaveAttribute("data-last-refresh", /.+/, { timeout: 5000 });
    await expect(statusChip).toContainText("Live (local)");
  } finally {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("header status chip and Refresh button wrap cleanly at 320 px with 32 px text", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/");
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "32px";
  });

  await expect(page.locator("#live-status")).toHaveAttribute("data-state", "live");
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
