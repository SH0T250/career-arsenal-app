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

async function startWorkspaceServer(options: { withDemo: boolean }): Promise<TestWorkspaceServer> {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-apps-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(dataRoot, { recursive: true });
  if (options.withDemo) {
    cpSync(join(demoDir, "data"), join(dataRoot, "data"), { recursive: true });
    cpSync(join(demoDir, "reports"), join(dataRoot, "reports"), { recursive: true });
  } else {
    mkdirSync(join(dataRoot, "data"), { recursive: true });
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
  });

  runSync();

  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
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

function watchErrors(page: Page): { consoleErrors: string[]; pageErrors: string[] } {
  const seen = { consoleErrors: [] as string[], pageErrors: [] as string[] };
  page.on("console", (msg) => {
    if (msg.type() === "error") seen.consoleErrors.push(msg.text());
  });
  page.on("pageerror", (error) => seen.pageErrors.push(error.message));
  return seen;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __cspViolations?: string[] }).__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      (window as unknown as { __cspViolations?: string[] }).__cspViolations?.push(
        `${event.violatedDirective} ${event.blockedURI}`,
      );
    });
  });
});

test("navigates to Applications, filters, sorts, opens/closes detail panel, and deep links on desktop", async ({
  page,
}) => {
  const env = await startWorkspaceServer({ withDemo: true });
  const errors = watchErrors(page);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(env.url);

    // Click Applications in left navigation rail.
    const navLink = page.locator('.rail-link[data-page="applications"]');
    await expect(navLink).toBeVisible();
    await navLink.click();
    await expect(page).toHaveURL(/#applications$/);
    await expect(page).toHaveTitle("Applications | Career Arsenal");
    await expect(navLink).toHaveAttribute("aria-current", "page");

    // Demo data renders 5 applications.
    const rows = page.locator("tr.apps-row");
    await expect(rows).toHaveCount(5);
    await expect(page.getByTestId("apps-count")).toContainText("5 applications");

    // Status filter chips work.
    await page.locator('[data-status-chip="applied"]').click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("Northwind Labs");
    await expect(page.getByTestId("apps-count")).toContainText("1 of 5 applications");

    // Clear filters restores all 5 rows.
    await page.getByTestId("apps-clear-filters").click();
    await expect(rows).toHaveCount(5);

    // Search filters rows.
    const search = page.getByTestId("apps-search");
    await search.fill("Paper Lantern");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("Paper Lantern Studio");
    await page.getByTestId("apps-clear-filters").click();
    await expect(rows).toHaveCount(5);

    // Sort by score ascending puts lowest score (Harborlight Mutual, 2.4/5) first.
    await page.getByTestId("apps-sort").selectOption("score");
    await page.getByTestId("apps-sort-dir").click();
    await expect(rows.first()).toContainText("Harborlight Mutual");
    await page.getByTestId("apps-clear-filters").click();

    // Open detail panel for #1 (Northwind Labs) which has a report and history.
    await page.locator('a[data-app-link="1"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    const panel = page.getByTestId("apps-detail-panel");
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("Northwind Labs");
    await expect(panel).toContainText("Platform Engineer");
    await expect(page.getByTestId("apps-detail-history")).toContainText("Applied");
    await expect(page.getByTestId("apps-detail-report")).toContainText(
      "001 Northwind Labs, Platform Engineer",
    );

    // Close detail panel returns cleanly to #applications.
    await page.getByTestId("apps-detail-close").click();
    await expect(page).toHaveURL(/#applications$/);
    await expect(panel).toBeHidden();

    // Direct deep link to #applications/2 opens Paper Lantern Studio with status history.
    await page.goto(`${env.url}/#applications/2`);
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("Paper Lantern Studio");
    await expect(page.getByTestId("apps-detail-history")).toContainText("Applied -> Interview");

    // Browser back navigates back cleanly.
    await page.goBack();
    await expect(page).toHaveURL(/#applications$/);
    await expect(panel).toBeHidden();

    // Zero console, page, or CSP errors on normal navigation.
    expect(errors.consoleErrors).toEqual([]);
    expect(errors.pageErrors).toEqual([]);

    // Invalid (non-numeric) application id renders not-found without even hitting the API.
    await page.goto(`${env.url}/#applications/not-valid`);
    await expect(page.getByTestId("apps-detail-not-found")).toBeVisible();
    await expect(page.getByTestId("apps-detail-not-found")).toContainText("Application not found");
    expect(errors.consoleErrors).toEqual([]);
    await page.getByTestId("apps-detail-close").click();
    await expect(page).toHaveURL(/#applications$/);

    // Missing numeric id receives 404 from API and renders clean not-found state without crashing.
    await page.goto(`${env.url}/#applications/999`);
    await expect(page.getByTestId("apps-detail-not-found")).toBeVisible();
    await expect(page.getByTestId("apps-detail-not-found")).toContainText("Application not found");

    const violations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    );
    expect(violations).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
  } finally {
    await env.close();
  }
});

test("renders mobile full-width detail panel with zero horizontal overflow at 390 px", async ({
  page,
}) => {
  const env = await startWorkspaceServer({ withDemo: true });
  const errors = watchErrors(page);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${env.url}/#applications`);
    await expect(page.locator("tr.apps-row")).toHaveCount(5);

    // No horizontal scroll on list view.
    const listOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(listOverflow).toBe(false);

    // Open detail panel: full width, list hidden on mobile.
    await page.locator('a[data-app-link="1"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    await expect(page.getByTestId("apps-detail-panel")).toBeVisible();
    await expect(page.getByTestId("apps-list-pane")).toBeHidden();

    const detailOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(detailOverflow).toBe(false);

    await page.getByTestId("apps-detail-close").click();
    await expect(page.getByTestId("apps-list-pane")).toBeVisible();

    expect(errors.consoleErrors).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
  } finally {
    await env.close();
  }
});

test("refreshes Applications in place on live SSE update without losing search text or focus", async ({
  page,
}) => {
  const env = await startWorkspaceServer({ withDemo: true });
  const errors = watchErrors(page);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${env.url}/#applications`);
    await expect(page.locator("#live-status")).toHaveAttribute("data-state", "live");
    await expect(page.locator("tr.apps-row")).toHaveCount(5);

    // Focus search input and type a query matching a row we are about to add.
    const search = page.getByTestId("apps-search");
    await search.click();
    await search.fill("Copperhead");
    await expect(page.getByTestId("apps-no-matches")).toBeVisible();
    await expect(search).toBeFocused();

    // Append a new matching row to data/applications.md on disk.
    const trackerPath = join(env.dataRoot, "data", "applications.md");
    const current = readFileSync(trackerPath, "utf8");
    const nextRow =
      "| 6 | 2026-12-18 | Copperhead Systems | Direct | Staff Systems Engineer | 4.7/5 | Applied | no | - | Added live during test. |\n";
    writeFileSync(trackerPath, `${current.trimEnd()}\n${nextRow}`, "utf8");

    // Live SSE refresh brings in the new row while preserving the search value and focus.
    await expect(page.locator("tr.apps-row")).toHaveCount(1, { timeout: 10_000 });
    await expect(page.locator("tr.apps-row").first()).toContainText("Copperhead Systems");
    await expect(search).toHaveValue("Copperhead");
    await expect(search).toBeFocused();

    expect(errors.consoleErrors).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
  } finally {
    await env.close();
  }
});

test("shows clean empty state when no tracker file exists", async ({ page }) => {
  const env = await startWorkspaceServer({ withDemo: false });
  const errors = watchErrors(page);
  try {
    await page.goto(`${env.url}/#applications`);
    await expect(page.getByTestId("apps-no-tracker")).toBeVisible();
    await expect(page.getByTestId("apps-no-tracker")).toContainText(
      "No applications file found in your data folder",
    );
    expect(errors.consoleErrors).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
  } finally {
    await env.close();
  }
});
