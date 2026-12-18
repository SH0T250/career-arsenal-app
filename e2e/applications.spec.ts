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

async function startWorkspaceServer(options: {
  withDemo?: boolean;
  customTracker?: string;
  customReports?: Record<string, string>;
}): Promise<TestWorkspaceServer> {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-apps-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });

  if (options.withDemo) {
    cpSync(join(demoDir, "data"), join(dataRoot, "data"), { recursive: true });
    cpSync(join(demoDir, "reports"), join(dataRoot, "reports"), { recursive: true });
  }
  if (options.customTracker !== undefined) {
    writeFileSync(join(dataRoot, "data", "applications.md"), options.customTracker, "utf8");
  }
  if (options.customReports) {
    for (const [name, body] of Object.entries(options.customReports)) {
      writeFileSync(join(dataRoot, "reports", name), body, "utf8");
    }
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

test("navigates to Applications, filters, sorts via headers with aria-sort, manages focus, Escape, and back/forward on desktop", async ({
  page,
}) => {
  const env = await startWorkspaceServer({ withDemo: true });
  const errors = watchErrors(page);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(env.url);

    const navLink = page.locator('.rail-link[data-page="applications"]');
    await expect(navLink).toBeVisible();
    await navLink.click();
    await expect(page).toHaveURL(/#applications$/);
    await expect(page).toHaveTitle("Applications | Career Arsenal");
    await expect(navLink).toHaveAttribute("aria-current", "page");

    const rows = page.locator("tr.apps-row");
    await expect(rows).toHaveCount(5);
    await expect(page.getByTestId("apps-count")).toContainText("5 applications");

    // Status filter chip keeps keyboard focus after click & list reload.
    const appliedChip = page.locator('[data-status-chip="applied"]');
    await appliedChip.click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("Northwind Labs");
    await expect(appliedChip).toBeFocused();

    await page.getByTestId("apps-clear-filters").click();
    await expect(rows).toHaveCount(5);

    // Age filter works cleanly.
    await page.getByTestId("apps-age").selectOption("7d");
    await expect(page.getByTestId("apps-no-matches")).toBeVisible();
    await page.getByTestId("apps-clear-filters").click();
    await expect(rows).toHaveCount(5);

    // Sort column header click updates aria-sort and preserves focus on the header button.
    const scoreHeaderBtn = page.locator('button[data-sort-col="score"]');
    await scoreHeaderBtn.click();
    await expect(page.locator("th", { has: scoreHeaderBtn })).toHaveAttribute(
      "aria-sort",
      "descending",
    );
    await expect(rows.first()).toContainText("Northwind Labs");
    await expect(scoreHeaderBtn).toBeFocused();
    await scoreHeaderBtn.click();
    await expect(page.locator("th", { has: scoreHeaderBtn })).toHaveAttribute(
      "aria-sort",
      "ascending",
    );
    await expect(rows.first()).toContainText("Harborlight Mutual");
    await page.getByTestId("apps-clear-filters").click();

    // Open #1 detail panel: focus moves into panel title, report headings nest at h4.
    await page.locator('a[data-app-link="1"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    const panel = page.getByTestId("apps-detail-panel");
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("apps-detail-title")).toBeFocused();
    await expect(page.getByTestId("apps-detail-report").locator("h4")).toContainText(
      "001 Northwind Labs, Platform Engineer",
    );

    // Navigate to #2, then test browser Back and Forward between two detail ids.
    await page.locator('a[data-app-link="2"]').click();
    await expect(page).toHaveURL(/#applications\/2$/);
    await expect(panel).toContainText("Paper Lantern Studio");
    await expect(page.getByTestId("apps-detail-history")).toContainText("Applied -> Interview");

    await page.goBack();
    await expect(page).toHaveURL(/#applications\/1$/);
    await expect(panel).toContainText("Northwind Labs");

    await page.goForward();
    await expect(page).toHaveURL(/#applications\/2$/);
    await expect(panel).toContainText("Paper Lantern Studio");

    // Escape closes the detail panel even when focus is on a row link outside the panel.
    await page.locator('a[data-app-link="3"]').focus();
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL(/#applications$/);
    await expect(panel).toBeHidden();
    await expect(page.locator('a[data-app-link="2"]')).toBeFocused();

    // Zero console, page, or CSP errors on normal navigation.
    expect(errors.consoleErrors).toEqual([]);
    expect(errors.pageErrors).toEqual([]);

    // Invalid (non-numeric) application id renders not-found without hitting the API.
    await page.goto(`${env.url}/#applications/not-valid`);
    await expect(page.getByTestId("apps-detail-not-found")).toBeVisible();
    expect(errors.consoleErrors).toEqual([]);
    await page.getByTestId("apps-detail-close").click();
    await expect(page).toHaveURL(/#applications$/);

    // Missing numeric id receives 404 and renders clean not-found state without crashing.
    await page.goto(`${env.url}/#applications/999`);
    await expect(page.getByTestId("apps-detail-not-found")).toBeVisible();

    const violations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    );
    expect(violations).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
  } finally {
    await env.close();
  }
});

test("renders mobile full-width detail panel with long unbroken strings and zero horizontal overflow at 390 px", async ({
  page,
}) => {
  const customTracker = [
    "# Applications",
    "",
    "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
    "|---|------|---------|-----|------|-------|--------|-----|--------|-------|",
    "| 1 | 2026-11-03 | SupercalifragilisticexpialidociousGlobalLogisticsIncorporated | Direct | PrincipalStaffInfrastructureReliabilityEngineer | 4.4/5 | CustomVeryLongUnbrokenStatusLabelHere | no | [1](../reports/001-empty.md) | Long unbroken test row. |",
  ].join("\n");
  const env = await startWorkspaceServer({
    customTracker,
    customReports: { "001-empty.md": "" },
  });
  const errors = watchErrors(page);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${env.url}/#applications`);
    await expect(page.locator("tr.apps-row")).toHaveCount(1);

    const listOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(listOverflow).toBe(false);

    // Open detail panel: full width, focus moves into detail title, empty report shown distinctly.
    await page.locator('a[data-app-link="1"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    await expect(page.getByTestId("apps-detail-panel")).toBeVisible();
    await expect(page.getByTestId("apps-list-pane")).toBeHidden();
    await expect(page.getByTestId("apps-detail-title")).toBeFocused();
    await expect(page.getByTestId("apps-detail-report-empty")).toContainText(
      "Linked report file is empty.",
    );

    const detailOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(detailOverflow).toBe(false);

    await page.getByTestId("apps-detail-close").click();
    await expect(page.getByTestId("apps-list-pane")).toBeVisible();
    await expect(page.locator('a[data-app-link="1"]')).toBeFocused();

    expect(errors.consoleErrors).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
  } finally {
    await env.close();
  }
});

test("preserves search focus and detail panel focus across live SSE updates", async ({ page }) => {
  const env = await startWorkspaceServer({ withDemo: true });
  const errors = watchErrors(page);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${env.url}/#applications/1`);
    await expect(page.locator("#live-status")).toHaveAttribute("data-state", "live");
    await expect(page.getByTestId("apps-detail-panel")).toBeVisible();

    // Focus the Back to list button inside the detail panel, then update the tracker on disk.
    const closeBtn = page.getByTestId("apps-detail-close");
    await closeBtn.focus();
    await expect(closeBtn).toBeFocused();

    const trackerPath = join(env.dataRoot, "data", "applications.md");
    const current = readFileSync(trackerPath, "utf8");
    const updatedRow1 = current.replace(
      "Fictional application. A demo recruiter sent a scheduling note.",
      "Updated live note during SSE panel focus test.",
    );
    writeFileSync(trackerPath, updatedRow1, "utf8");

    await expect(page.getByTestId("apps-detail-panel")).toContainText(
      "Updated live note during SSE panel focus test.",
      { timeout: 10_000 },
    );
    await expect(closeBtn).toBeFocused();

    // Now test search input focus preservation on live SSE add.
    const search = page.getByTestId("apps-search");
    await search.click();
    await search.fill("Copperhead");
    await expect(page.getByTestId("apps-no-matches")).toBeVisible();
    await expect(search).toBeFocused();

    const nextRow =
      "| 6 | 2026-12-18 | Copperhead Systems | Direct | Staff Systems Engineer | 4.7/5 | Applied | no | - | Added live during test. |\n";
    writeFileSync(trackerPath, `${updatedRow1.trimEnd()}\n${nextRow}`, "utf8");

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

test("handles Show more pagination, filter/refresh races, and failed background refresh without stranding state", async ({
  page,
}) => {
  const header = [
    "# Applications",
    "",
    "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
    "|---|------|---------|-----|------|-------|--------|-----|--------|-------|",
  ];
  for (let i = 1; i <= 60; i += 1) {
    const day = String((i % 28) + 1).padStart(2, "0");
    header.push(
      `| ${i} | 2026-11-${day} | Company ${String(i).padStart(2, "0")} | Direct | Role ${i} | 4.0/5 | Applied | no | - | Row ${i} |`,
    );
  }
  const env = await startWorkspaceServer({ customTracker: header.join("\n") });
  const errors = watchErrors(page);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });

    // Delay offset=50 Show more response so we can race it with Refresh.
    let releaseShowMore: (() => void) | null = null;
    await page.route("**/api/applications?*", async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("offset") === "50") {
        await new Promise<void>((resolve) => {
          releaseShowMore = resolve;
          setTimeout(resolve, 400);
        });
      }
      await route.continue();
    });

    await page.goto(`${env.url}/#applications`);
    await expect(page.locator("tr.apps-row")).toHaveCount(50);
    const showMoreBtn = page.getByTestId("apps-show-more");
    await expect(showMoreBtn).toBeVisible();
    await expect(showMoreBtn).toContainText("Show more (50 of 60)");

    // Click Show more, then immediately click Refresh to supersede it.
    await showMoreBtn.click();
    await page.getByRole("button", { name: "Refresh" }).click();
    if (releaseShowMore) (releaseShowMore as () => void)();

    // Show more must NOT stay stuck disabled as "Loading more...".
    // A refresh that follows Show more no longer cancels it, so all 60 rows load.
    await expect(page.locator("tr.apps-row")).toHaveCount(60);
    await expect(showMoreBtn).toBeHidden();

    await page.unroute("**/api/applications?*");

    // Verify a failed background refresh does not strand the UI in a loading state.
    await page.route("**/api/applications?*", async (route) => {
      await route.fulfill({ status: 500, contentType: "application/json", body: '{"ok":false}' });
    });
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.locator("tr.apps-row")).toHaveCount(60);
    await expect(page.getByTestId("apps-loading")).toBeHidden();

    expect(errors.pageErrors).toEqual([]);
  } finally {
    await env.close();
  }
});

test("resolves canonical row selection and focus when opening a duplicate-number alias link", async ({
  page,
}) => {
  const env = await startWorkspaceServer({ withDemo: true });
  const errors = watchErrors(page);
  try {
    // Intercept detail for an alias id "1~abcdef012345" and return canonical item id "1" (matching backend alias lookup).
    await page.route("**/api/applications/detail?*", async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("id") === "1~abcdef012345") {
        const real = await page.request.get(`${env.url}/api/applications/detail?id=1`);
        await route.fulfill({
          status: real.status(),
          contentType: "application/json",
          body: await real.text(),
        });
        return;
      }
      await route.continue();
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${env.url}/#applications/1~abcdef012345`);
    await expect(page.getByTestId("apps-detail-panel")).toContainText("Northwind Labs");
    await expect(page.locator('tr[data-app-id="1"]')).toHaveAttribute("data-selected", "true");

    await page.getByTestId("apps-detail-close").click();
    await expect(page).toHaveURL(/#applications$/);
    await expect(page.locator('a[data-app-link="1"]')).toBeFocused();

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

function trackerWithRows(count: number, note = "Row"): string {
  const lines = [
    "# Applications",
    "",
    "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
    "|---|------|---------|-----|------|-------|--------|-----|--------|-------|",
  ];
  for (let i = 1; i <= count; i += 1) {
    const day = String((i % 28) + 1).padStart(2, "0");
    lines.push(
      `| ${i} | 2026-11-${day} | Company ${String(i).padStart(3, "0")} | Direct | Role ${i} | 4.0/5 | Applied | no | - | ${note} ${i} |`,
    );
  }
  return lines.join("\n");
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("keeps Show more rows when an older background refresh lands afterwards", async ({ page }) => {
  const env = await startWorkspaceServer({ customTracker: trackerWithRows(60) });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    const gate = deferred();
    let heldRefresh = false;
    let holdNext = false;
    await page.route("**/api/applications?*", async (route) => {
      const url = new URL(route.request().url());
      if (holdNext && !url.searchParams.has("offset")) {
        holdNext = false;
        heldRefresh = true;
        await gate.promise;
      }
      await route.continue().catch(() => {});
    });

    await page.goto(`${env.url}/#applications`);
    await expect(page.locator("tr.apps-row")).toHaveCount(50);
    const showMoreBtn = page.getByTestId("apps-show-more");

    // Start a refresh and hold its response.
    holdNext = true;
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect.poll(() => heldRefresh).toBe(true);

    // Show more while that refresh is still in flight, then release the refresh.
    await showMoreBtn.click();
    await expect(page.locator("tr.apps-row")).toHaveCount(60);
    gate.resolve();
    await page.waitForTimeout(500);
    await expect(page.locator("tr.apps-row")).toHaveCount(60);
  } finally {
    await env.close();
  }
});

test("a failed refresh after Show more never strands the list or the Show more button", async ({
  page,
}) => {
  const env = await startWorkspaceServer({ customTracker: trackerWithRows(110) });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    const gate = deferred();
    let heldMore = false;
    let failRefresh = false;
    await page.route("**/api/applications?*", async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("offset") === "50") {
        heldMore = true;
        await gate.promise;
        await route.continue().catch(() => {});
        return;
      }
      if (failRefresh) {
        await route.fulfill({ status: 500, contentType: "application/json", body: '{"ok":false}' });
        return;
      }
      await route.continue();
    });

    await page.goto(`${env.url}/#applications`);
    await expect(page.locator("tr.apps-row")).toHaveCount(50);
    const showMoreBtn = page.getByTestId("apps-show-more");
    await showMoreBtn.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => heldMore).toBe(true);
    await expect(showMoreBtn).toHaveAttribute("aria-disabled", "true");
    await expect(showMoreBtn).toBeFocused();

    // Refresh while Show more is pending is deferred, not allowed to cancel it.
    failRefresh = true;
    await page.getByRole("button", { name: "Refresh" }).click();
    gate.resolve();
    await expect(page.locator("tr.apps-row")).toHaveCount(100);
    await expect(showMoreBtn).toHaveAttribute("aria-disabled", "false");
    await expect(showMoreBtn).toContainText("Show more (100 of 110)");
    await expect(showMoreBtn).toBeFocused();
    await expect(page.getByTestId("apps-loading")).toBeHidden();

    // A Show more failure is surfaced instead of failing silently.
    await page.route("**/api/applications?*", async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("offset") === "100") {
        await route.fulfill({ status: 500, contentType: "application/json", body: '{"ok":false}' });
        return;
      }
      await route.continue();
    });
    await showMoreBtn.click();
    await expect(page.getByTestId("apps-show-more-error")).toContainText(
      "Could not load more applications.",
    );
    await expect(showMoreBtn).toHaveAttribute("aria-disabled", "false");
    await expect(page.locator("tr.apps-row")).toHaveCount(100);
  } finally {
    await env.close();
  }
});

test("Show more during the search debounce pages the query that produced the visible rows", async ({
  page,
}) => {
  const env = await startWorkspaceServer({ customTracker: trackerWithRows(120) });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    const moreRequests: string[] = [];
    page.on("request", (req) => {
      const url = new URL(req.url());
      if (url.pathname === "/api/applications" && url.searchParams.get("offset") === "50") {
        moreRequests.push(url.searchParams.get("q") ?? "");
      }
    });

    await page.goto(`${env.url}/#applications`);
    await expect(page.locator("tr.apps-row")).toHaveCount(50);

    // Type a search and click Show more before the 180 ms debounce fires.
    await page.getByTestId("apps-search").fill("Company 0");
    await page.getByTestId("apps-show-more").click();
    await expect.poll(() => moreRequests.length).toBeGreaterThan(0);
    expect(moreRequests[0]).toBe("");

    // The debounced search then replaces the list with its own results.
    await expect(page.getByTestId("apps-search")).toHaveValue("Company 0");
    await expect
      .poll(async () => page.locator("tr.apps-row").count(), { timeout: 5000 })
      .toBeLessThanOrEqual(50);
  } finally {
    await env.close();
  }
});

test("keeps more than 200 loaded rows across a live refresh and keeps Show more focus on the last page", async ({
  page,
}) => {
  const env = await startWorkspaceServer({ customTracker: trackerWithRows(230) });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${env.url}/#applications`);
    await expect(page.locator("#live-status")).toHaveAttribute("data-state", "live");
    await expect(page.locator("tr.apps-row")).toHaveCount(50);

    const showMoreBtn = page.getByTestId("apps-show-more");
    for (const expected of [100, 150, 200]) {
      await showMoreBtn.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("tr.apps-row")).toHaveCount(expected);
      await expect(showMoreBtn).toBeFocused();
    }
    await showMoreBtn.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("tr.apps-row")).toHaveCount(230);
    await expect(showMoreBtn).toBeHidden();
    // Last page removes the button, so focus moves to the first newly added row.
    const focusedLink = await page.evaluate(
      () => document.activeElement?.getAttribute("data-app-link") ?? null,
    );
    expect(focusedLink).not.toBeNull();

    const trackerPath = join(env.dataRoot, "data", "applications.md");
    const current = readFileSync(trackerPath, "utf8");
    writeFileSync(trackerPath, `${current.trimEnd()}\n`, "utf8");
    const changed = current.replace("| Company 001 |", "| Company 001 updated live |");
    writeFileSync(trackerPath, changed, "utf8");
    await expect(
      page.locator("tr.apps-row").filter({ hasText: "Company 001 updated live" }),
    ).toHaveCount(1, { timeout: 10_000 });
    await expect(page.locator("tr.apps-row")).toHaveCount(230);
  } finally {
    await env.close();
  }
});

test("preserves table horizontal scroll across refresh, including while the list is hidden behind the detail panel", async ({
  page,
}) => {
  const env = await startWorkspaceServer({
    customTracker: trackerWithRows(20).replaceAll(
      "| Applied |",
      "| " + "VeryLongStatus".repeat(8) + " |",
    ),
  });
  try {
    await page.setViewportSize({ width: 1000, height: 800 });
    await page.goto(`${env.url}/#applications`);
    await expect(page.locator("tr.apps-row")).toHaveCount(20);
    const wrap = page.locator(".apps-table-wrap");
    const scrollable = await wrap.evaluate((node) => node.scrollWidth > node.clientWidth);
    expect(scrollable).toBe(true);
    await wrap.evaluate((node) => {
      node.scrollLeft = 120;
    });

    const trackerPath = join(env.dataRoot, "data", "applications.md");
    const current = readFileSync(trackerPath, "utf8");
    writeFileSync(trackerPath, current.replaceAll("| Company 0", "| Live Company 0"), "utf8");
    await expect(page.locator("tr.apps-row").first()).toContainText("Live Company", {
      timeout: 10_000,
    });
    expect(await wrap.evaluate((node) => node.scrollLeft)).toBe(120);

    // Narrow viewport: opening detail hides the list; refresh while hidden; close restores scroll.
    await page.setViewportSize({ width: 860, height: 800 });
    await wrap.evaluate((node) => {
      node.scrollLeft = 90;
    });
    const scrollBeforeOpen = await wrap.evaluate((node) => node.scrollLeft);
    expect(scrollBeforeOpen).toBeGreaterThan(0);
    // Programmatic click does not scroll the row into view.
    await page.locator('a[data-app-link="2"]').evaluate((node) => (node as HTMLElement).click());
    await expect(page.getByTestId("apps-detail-panel")).toBeVisible();
    await expect(page.getByTestId("apps-list-pane")).toBeHidden();
    writeFileSync(
      trackerPath,
      current.replaceAll("| Company 0", "| Second Live Company 0"),
      "utf8",
    );
    await expect(page.locator("tr.apps-row").first()).toContainText("Second Live Company", {
      timeout: 10_000,
    });
    await page.getByTestId("apps-detail-close").click();
    await expect(page.getByTestId("apps-list-pane")).toBeVisible();
    // Opening the detail by clicking may scroll the row into view, so compare
    // against the position captured when the panel opened.
    expect(await wrap.evaluate((node) => node.scrollLeft)).toBe(scrollBeforeOpen);
  } finally {
    await env.close();
  }
});

test("focuses the detail panel on an initial invalid deep link and clears a stale alias highlight after a background 404", async ({
  page,
}) => {
  const env = await startWorkspaceServer({ withDemo: true });
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${env.url}/#applications/not-valid`);
    await expect(page.getByTestId("apps-detail-not-found")).toBeVisible();
    await expect(page.getByTestId("apps-detail-title")).toBeFocused();

    await page.setViewportSize({ width: 1440, height: 900 });
    let aliasGone = false;
    await page.route("**/api/applications/detail?*", async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("id") === "1~abcdef012345") {
        if (aliasGone) {
          await route.fulfill({
            status: 404,
            contentType: "application/json",
            body: '{"ok":false,"error":"not_found"}',
          });
          return;
        }
        const real = await page.request.get(`${env.url}/api/applications/detail?id=1`);
        await route.fulfill({
          status: real.status(),
          contentType: "application/json",
          body: await real.text(),
        });
        return;
      }
      await route.continue();
    });
    await page.goto(`${env.url}/#applications/1~abcdef012345`);
    await expect(page.locator('tr[data-app-id="1"]')).toHaveAttribute("data-selected", "true");

    aliasGone = true;
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByTestId("apps-detail-not-found")).toBeVisible();
    await expect(page.locator('tr[data-app-id="1"]')).toHaveAttribute("data-selected", "false");
  } finally {
    await env.close();
  }
});
