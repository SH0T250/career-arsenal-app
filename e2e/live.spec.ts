import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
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

test("shares one SSE stream across 6 tabs without stalling and relays live file changes to all tabs", async ({
  context,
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
    onChange: () => liveHub.broadcastRefresh(),
    // This fixture keeps no index, so a dropped startup burst needs no client refresh.
    onStartupWindowEnd: () => {},
  });
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      actionQueue: { db: wsDb.db, liveHub },
      getStatus: () => ({
        ok: true,
        live: !liveHub.closed,
        dbReady: wsDb.db.isOpen,
        watchedCount: watcher.watchedCount,
        lastChangeAt: liveHub.lastChangeAt,
      }),
    }),
    onBeforeClose: () => {
      watcher.close();
      liveHub.close();
    },
    onAfterClose: () => {
      wsDb.close();
    },
  });

  const pages: Page[] = [];
  try {
    for (let i = 0; i < 6; i += 1) {
      const p = await context.newPage();
      await p.goto(server.url);
      await expect(p.locator("#live-status")).toHaveAttribute("data-state", "live", {
        timeout: 5000,
      });
      pages.push(p);
    }

    // All 6 tabs share a single EventSource connection, so HTTP/1.1 never stalls.
    expect(liveHub.clientCount).toBe(1);
    const statusOk = await pages[5]!.evaluate(async () => {
      const res = await fetch("/api/status");
      return res.ok;
    });
    expect(statusOk).toBe(true);

    // One file write updates all 6 tabs without a page reload.
    writeFileSync(join(dataRoot, "data", "applications.md"), "# Updated\n");
    for (const p of pages) {
      await expect(p.locator("#live-status")).toHaveAttribute("data-last-refresh", /.+/, {
        timeout: 5000,
      });
    }

    // Closing the first tab hands leadership to a remaining tab, and subsequent writes still propagate.
    const beforeHandoff = await pages[1]!.locator("#live-status").getAttribute("data-last-refresh");
    await pages[0]!.close();
    await expect.poll(() => liveHub.clientCount, { timeout: 5000 }).toBe(1);
    await pages[1]!.waitForTimeout(50);
    writeFileSync(join(dataRoot, "data", "applications.md"), "# After handoff\n");
    await expect
      .poll(() => pages[1]!.locator("#live-status").getAttribute("data-last-refresh"), {
        timeout: 5000,
      })
      .not.toBe(beforeHandoff ?? "");
    await expect(pages[1]!.locator("#live-status")).toHaveAttribute("data-state", "live");
  } finally {
    for (const p of pages) {
      if (!p.isClosed()) await p.close();
    }
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("survives bfcache pagehide and persisted pageshow with working Refresh and reconnect", async ({
  page,
}) => {
  await page.goto("/");
  const statusChip = page.locator("#live-status");
  await expect(statusChip).toHaveAttribute("data-state", "live");

  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
  });
  await expect(statusChip).toHaveAttribute("data-state", "connecting");

  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await expect(statusChip).toHaveAttribute("data-state", "live", { timeout: 5000 });
  await expect(statusChip).toHaveAttribute("data-last-refresh", /.+/);

  // Refresh button still works after bfcache restore.
  const before = await statusChip.getAttribute("data-last-refresh");
  await page.waitForTimeout(20);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(statusChip).not.toHaveAttribute("data-last-refresh", before ?? "");
});

test("header status chip and Refresh button wrap cleanly at 320 px with 32 px text", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/");
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "32px";
  });

  const brand = page.locator("header.topbar .brand");
  const chip = page.locator("#live-status");
  const refreshBtn = page.getByRole("button", { name: "Refresh" });

  await expect(chip).toHaveAttribute("data-state", "live");
  await expect(chip).toBeVisible();
  await expect(refreshBtn).toBeVisible();

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  const [brandBox, chipBox, btnBox] = await Promise.all([
    brand.boundingBox(),
    chip.boundingBox(),
    refreshBtn.boundingBox(),
  ]);
  expect(brandBox).not.toBeNull();
  expect(chipBox).not.toBeNull();
  expect(btnBox).not.toBeNull();
  expect(btnBox!.height).toBeGreaterThanOrEqual(44);

  const overlaps = (
    a: { x: number; y: number; width: number; height: number },
    b: { x: number; y: number; width: number; height: number },
  ): boolean =>
    a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

  expect(overlaps(brandBox!, chipBox!)).toBe(false);
  expect(overlaps(brandBox!, btnBox!)).toBe(false);
  expect(overlaps(chipBox!, btnBox!)).toBe(false);
});
