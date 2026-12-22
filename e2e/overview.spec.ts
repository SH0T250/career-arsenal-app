import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer } from "../arsenal/src/server/app.ts";
import { createLiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { createWorkspaceWatcher } from "../arsenal/src/server/watcher.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const staticDir = join(repoRoot, "arsenal", "public");
const engineDir = join(repoRoot, "engine");
const demoDir = join(repoRoot, "demo");

interface TestWorkspaceServer {
  url: string;
  dataRoot: string;
  close: () => Promise<void>;
}

async function startWorkspaceServer(
  options: { withDemo?: boolean } = {},
): Promise<TestWorkspaceServer> {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-ov-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });

  if (options.withDemo) {
    cpSync(join(demoDir, "data"), join(dataRoot, "data"), { recursive: true });
    cpSync(join(demoDir, "reports"), join(dataRoot, "reports"), { recursive: true });
  }

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  const liveHub = createLiveHub();
  const runSync = (): void => {
    if (!wsDb.db.isOpen) return;
    syncApplications(wsDb.db, { dataRoot, engineDir });
  };
  const watcher = createWorkspaceWatcher({
    dataRoot,
    debounceMs: 60,
    onChange: () => {
      runSync();
      liveHub.broadcastRefresh();
    },
    // A dropped startup burst is reconciled quietly: clients refresh only if the index changed.
    onStartupWindowEnd: () => {
      if (!wsDb.db.isOpen) return;
      const result = syncApplications(wsDb.db, { dataRoot, engineDir });
      if (result.synced) liveHub.broadcastRefresh();
    },
  });
  runSync();

  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      actionQueue: { db: wsDb.db, liveHub },
      applications: { db: wsDb.db },
      getStatus: () => ({
        ok: true,
        live: !liveHub.closed && watcher.watchedCount > 0,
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

  return {
    url: server.url,
    dataRoot,
    close: async () => {
      await server.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

function watchPage(page: Page): { consoleErrors: string[]; pageErrors: string[] } {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));
  return { consoleErrors, pageErrors };
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as { __cspViolations?: string[] }).__cspViolations = violations;
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(`${event.effectiveDirective}:${event.violatedDirective}`);
    });
  });
});

test("renders Overview KPIs, breakdown, attention queue, and activity from demo workspace", async ({
  page,
}) => {
  const srv = await startWorkspaceServer({ withDemo: true });
  try {
    const seen = watchPage(page);
    await page.goto(srv.url);
    await expect(page).toHaveURL(/\/#overview$/);
    await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();

    await expect(page.getByTestId("kpi-active").locator(".ov-kpi-value")).toHaveText("3");

    // Overview numerals use Outfit like the live War Room, not dotted-zero monospace.
    const kpiFonts = await page.evaluate(() =>
      [...document.querySelectorAll(".ov-kpi-value")].map((el) => {
        const style = getComputedStyle(el);
        return {
          outfit: style.fontFamily.startsWith("Outfit"),
          mono: /mono/i.test(style.fontFamily),
          numeric: style.fontVariantNumeric,
        };
      }),
    );
    expect(kpiFonts.length).toBe(4);
    for (const font of kpiFonts) {
      expect(font).toEqual({ outfit: true, mono: false, numeric: "tabular-nums" });
    }
    await expect(page.getByTestId("kpi-active")).toContainText("of 5 total");
    await expect(page.getByTestId("kpi-interviews").locator(".ov-kpi-value")).toHaveText("1");
    await expect(page.getByTestId("kpi-score").locator(".ov-kpi-value")).toHaveText("3.6/5");
    await expect(page.getByTestId("overview-live-status")).toContainText("Overview loaded");

    await expect(page.getByTestId("overview-breakdown")).toBeVisible();
    await expect(page.getByTestId("overview-bucket-interview")).toContainText("1 (20%)");
    await expect(page.getByTestId("overview-bucket-applied")).toContainText("1 (20%)");

    await expect(page.getByTestId("overview-attention")).toBeVisible();
    await expect(page.getByTestId("overview-attention-2")).toContainText("Paper Lantern Studio");
    await expect(page.getByTestId("overview-attention-3")).toContainText("Blue Heron Analytics");
    await expect(page.getByTestId("overview-attention-1")).toContainText("Northwind Labs");

    await expect(page.getByTestId("overview-activity")).toBeVisible();
    await expect(page.getByTestId("overview-activity-0")).toContainText("Paper Lantern Studio");
    await expect(page.getByTestId("overview-activity-0")).toContainText("Applied -> Interview");

    expect(seen.consoleErrors).toEqual([]);
    expect(seen.pageErrors).toEqual([]);
    expect(
      await page.evaluate(
        () => (window as unknown as { __cspViolations?: string[] }).__cspViolations,
      ),
    ).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("deep links from attention queue and activity feed open the matching role in Applications", async ({
  page,
}) => {
  const srv = await startWorkspaceServer({ withDemo: true });
  try {
    await page.goto(srv.url);
    await page.getByTestId("overview-attention-2").click();
    await expect(page).toHaveURL(/\/#applications\/2$/);
    await expect(page.getByRole("heading", { level: 1, name: "Applications" })).toBeVisible();
    await expect(page.getByTestId("apps-detail-panel")).toContainText("Paper Lantern Studio");

    await page.locator('a[data-page="overview"]').click();
    await expect(page).toHaveURL(/\/#overview$/);
    await page.getByTestId("overview-activity-0").locator("a").click();
    await expect(page).toHaveURL(/\/#applications\/2$/);
    await expect(page.getByTestId("apps-detail-panel")).toContainText("Paper Lantern Studio");
  } finally {
    await srv.close();
  }
});

test("supports all six accents and renders cleanly on mobile without horizontal overflow", async ({
  page,
}) => {
  const srv = await startWorkspaceServer({ withDemo: true });
  try {
    const seen = watchPage(page);
    await page.setViewportSize({ width: 390, height: 844 });
    for (const accent of ["mint", "ice", "amber", "silver", "red", "blue"]) {
      await page.goto(`${srv.url}/#settings`);
      await page.getByTestId(`accent-option-${accent}`).click();
      await page.locator('a[data-page="overview"]').click();
      await expect(page).toHaveURL(/\/#overview$/);
      await expect(page.locator("html")).toHaveAttribute("data-accent", accent);
      await expect(page.getByTestId("overview-kpis")).toBeVisible();
    }

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    expect(seen.consoleErrors).toEqual([]);
    expect(seen.pageErrors).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("renders empty state when workspace has no applications", async ({ page }) => {
  const srv = await startWorkspaceServer({ withDemo: false });
  try {
    await page.goto(srv.url);
    await expect(page.getByTestId("overview-empty")).toBeVisible();
    await expect(page.getByTestId("overview-empty")).toContainText("No tracker file found");
  } finally {
    await srv.close();
  }
});

test("renders initial error state, background refresh failure banner, and recovers on Retry", async ({
  page,
}) => {
  const srv = await startWorkspaceServer({ withDemo: true });
  try {
    let calls = 0;
    await page.route("**/api/overview", async (route) => {
      calls += 1;
      if (calls === 1 || calls === 3) {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ ok: false, error: "index_unavailable" }),
        });
        return;
      }
      await route.continue();
    });

    // Initial load fails -> full error card.
    await page.goto(srv.url);
    await expect(page.getByTestId("overview-error")).toBeVisible();

    // Retry succeeds -> KPIs render.
    await page.getByTestId("overview-retry").click();
    await expect(page.getByTestId("overview-kpis")).toBeVisible();
    await expect(page.getByTestId("kpi-active").locator(".ov-kpi-value")).toHaveText("3");

    // Manual Refresh fails -> keeps KPIs visible and shows refresh-error banner with Retry.
    await page.locator("#refresh-button").click();
    await expect(page.getByTestId("overview-refresh-error")).toBeVisible();
    await expect(page.getByTestId("kpi-active").locator(".ov-kpi-value")).toHaveText("3");

    // Clicking banner Retry recovers cleanly and announces update.
    await page.getByTestId("overview-refresh-retry").click();
    await expect(page.getByTestId("overview-refresh-error")).toHaveCount(0);
    await expect(page.getByTestId("overview-live-status")).toContainText("Overview updated");
  } finally {
    await srv.close();
  }
});

test("overlapping refreshes resolve safely so the latest response always wins", async ({
  page,
}) => {
  const srv = await startWorkspaceServer({ withDemo: true });
  try {
    let calls = 0;
    let markStaleEntered: (() => void) | null = null;
    const staleEntered = new Promise<void>((resolve) => {
      markStaleEntered = resolve;
    });
    let releaseStale: (() => void) | null = null;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    let markStaleFulfilled: (() => void) | null = null;
    const staleFulfilled = new Promise<void>((resolve) => {
      markStaleFulfilled = resolve;
    });

    await page.route("**/api/overview", async (route) => {
      const reqNum = ++calls;
      const response = await route.fetch();
      const json = await response.json();
      if (reqNum === 2) {
        // Stale refresh: notify test we entered, then block until after call #3 renders.
        if (markStaleEntered) (markStaleEntered as () => void)();
        await staleGate;
        json.kpis.active = 99;
        await route
          .fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(json),
          })
          .catch(() => {
            // Expected when AbortController already cancelled the stale request.
          });
        if (markStaleFulfilled) (markStaleFulfilled as () => void)();
        return;
      }
      if (reqNum === 3) {
        json.kpis.active = 7;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(json),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(json),
      });
    });

    await page.goto(srv.url);
    await expect(page.getByTestId("kpi-active").locator(".ov-kpi-value")).toHaveText("3");

    // Track Chromium aborting the stale /api/overview request via AbortController.
    const staleAborted = page.waitForEvent("requestfailed", (req) =>
      req.url().includes("/api/overview"),
    );

    // Trigger stale refresh (req #2) and wait until it is actively in flight.
    await page.locator("#refresh-button").click();
    await staleEntered;

    // Trigger newer refresh (req #3) while req #2 is blocked: req #2 must abort, req #3 wins.
    await page.locator("#refresh-button").click();
    await staleAborted;
    await expect(page.getByTestId("kpi-active").locator(".ov-kpi-value")).toHaveText("7");

    // Release the delayed stale response (99), flush a browser macrotask, and confirm 7 stays.
    if (releaseStale) (releaseStale as () => void)();
    await staleFulfilled;
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
    await expect(page.getByTestId("kpi-active").locator(".ov-kpi-value")).toHaveText("7");
  } finally {
    await srv.close();
  }
});

test("refreshes Overview live over SSE when disk files change and preserves activity link focus", async ({
  page,
}) => {
  const srv = await startWorkspaceServer({ withDemo: true });
  try {
    await page.goto(srv.url);
    await expect(page.getByTestId("kpi-active").locator(".ov-kpi-value")).toHaveText("3");
    await expect(page.locator("#live-status")).toHaveAttribute("data-state", "live");

    // Focus the existing top activity link (#2 Paper Lantern Studio) before a newer event shifts it down.
    const focusedLink = page.getByTestId("overview-activity-0").locator("a");
    await focusedLink.focus();
    await expect(focusedLink).toBeFocused();
    const focusedKey = await focusedLink.getAttribute("data-ov-link");
    expect(focusedKey).not.toBeNull();

    // Update both tracker and status log on disk so a new event prepends at index 0.
    const trackerPath = join(srv.dataRoot, "data", "applications.md");
    const existing = readFileSync(trackerPath, "utf8");
    const addedRow =
      "| 6 | 2026-12-19 | Cedar Point Systems | Direct | Systems Architect | 4.7/5 | Interview | no | - | Live SSE test row |\n";
    writeFileSync(trackerPath, `${existing.trimEnd()}\n${addedRow}`, "utf8");

    const logPath = join(srv.dataRoot, "data", "status-log.tsv");
    const existingLog = readFileSync(logPath, "utf8");
    writeFileSync(
      logPath,
      `${existingLog.trimEnd()}\n6\t2026-12-19\tApplied\tInterview\tweb\tLive SSE event\n`,
      "utf8",
    );

    await expect(page.getByTestId("kpi-active").locator(".ov-kpi-value")).toHaveText("4", {
      timeout: 8000,
    });
    await expect(page.getByTestId("kpi-interviews").locator(".ov-kpi-value")).toHaveText("2", {
      timeout: 8000,
    });
    await expect(page.getByTestId("overview-attention-6")).toContainText("Cedar Point Systems");
    await expect(page.getByTestId("overview-activity-0")).toContainText("Cedar Point Systems");

    // Keyboard focus must remain on the same Paper Lantern Studio event link (now shifted to index 1).
    await expect(page.locator(`[data-ov-link="${focusedKey}"]`)).toBeFocused();
  } finally {
    await srv.close();
  }
});
