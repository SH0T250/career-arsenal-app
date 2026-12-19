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

    await expect(page.getByTestId("kpi-active")).toContainText("3");
    await expect(page.getByTestId("kpi-active")).toContainText("of 5 total");
    await expect(page.getByTestId("kpi-interviews")).toContainText("1");
    await expect(page.getByTestId("kpi-score")).toContainText("3.6/5");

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

test("supports accent switching and renders cleanly on mobile without horizontal overflow", async ({
  page,
}) => {
  const srv = await startWorkspaceServer({ withDemo: true });
  try {
    const seen = watchPage(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${srv.url}/#settings`);
    await page.getByTestId("accent-option-amber").click();
    await page.locator('a[data-page="overview"]').click();
    await expect(page).toHaveURL(/\/#overview$/);
    await expect(page.locator("html")).toHaveAttribute("data-accent", "amber");
    await expect(page.getByTestId("overview-kpis")).toBeVisible();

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

test("renders error state on API failure and recovers on Retry", async ({ page }) => {
  const srv = await startWorkspaceServer({ withDemo: true });
  try {
    let calls = 0;
    await page.route("**/api/overview", async (route) => {
      calls += 1;
      if (calls === 1) {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ ok: false, error: "index_unavailable" }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(srv.url);
    await expect(page.getByTestId("overview-error")).toBeVisible();
    await page.getByTestId("overview-retry").click();
    await expect(page.getByTestId("overview-kpis")).toBeVisible();
    await expect(page.getByTestId("kpi-active")).toContainText("3");
  } finally {
    await srv.close();
  }
});

test("refreshes Overview live over SSE when data/applications.md changes on disk", async ({
  page,
}) => {
  const srv = await startWorkspaceServer({ withDemo: true });
  try {
    await page.goto(srv.url);
    await expect(page.getByTestId("kpi-active")).toContainText("3");
    await expect(page.locator("#live-status")).toHaveAttribute("data-state", "live");

    const trackerPath = join(srv.dataRoot, "data", "applications.md");
    const existing = readFileSync(trackerPath, "utf8");
    const addedRow =
      "| 6 | 2026-12-19 | Cedar Point Systems | Direct | Systems Architect | 4.7/5 | Interview | no | - | Live SSE test row |\n";
    writeFileSync(trackerPath, `${existing.trimEnd()}\n${addedRow}`, "utf8");

    await expect(page.getByTestId("kpi-active")).toContainText("4", { timeout: 8000 });
    await expect(page.getByTestId("kpi-interviews")).toContainText("2", { timeout: 8000 });
    await expect(page.getByTestId("overview-attention-6")).toContainText("Cedar Point Systems");
  } finally {
    await srv.close();
  }
});
