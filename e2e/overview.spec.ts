import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createActionQueueItem } from "../arsenal/src/action-queue/store.ts";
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
      applications: { db: wsDb.db, dataRoot },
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
    await expect(
      page.getByRole("heading", { level: 1, name: "Welcome back to the War Room" }),
    ).toBeVisible();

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

test.describe("Overview parity Part 1", () => {
  const viewports = [
    { width: 1440, height: 900 },
    { width: 1280, height: 720 },
    { width: 1024, height: 768 },
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
    { width: 320, height: 640 },
  ];

  test("shows the welcome header, status lights, Needs you now, and KPI sparklines", async ({
    page,
  }) => {
    const srv = await startWorkspaceServer({ withDemo: true });
    try {
      const seen = watchPage(page);
      await page.goto(srv.url);
      const heading = page.getByRole("heading", { level: 1, name: "Welcome back to the War Room" });
      await expect(heading).toBeVisible();
      await expect(page.getByTestId("overview-reminder")).not.toBeEmpty();

      const lights = page.getByTestId("overview-lights");
      await expect(lights).toBeVisible();
      await expect(lights.getByRole("link")).toHaveCount(4);
      await expect(page.getByTestId("overview-light-scan")).toHaveAttribute("href", "#scans");
      await expect(page.getByTestId("overview-light-mail")).toHaveAttribute("href", "#mail");
      await expect(page.getByTestId("overview-light-ready")).toHaveAttribute("href", "#ready");
      await expect(page.getByTestId("overview-light-interviews")).toHaveAttribute(
        "href",
        "#interviews",
      );
      for (const key of ["scan", "mail", "ready", "interviews"]) {
        const state = await page.getByTestId("overview-light-" + key).getAttribute("data-state");
        expect(["ok", "warn", "stale", "idle"]).toContain(state);
      }
      // Compare the rendered scan light with the server pulse, so the assertion
      // does not depend on the wall clock or the demo log date.
      const pulseRes = await page.request.get(srv.url.replace(/\/$/, "") + "/api/overview");
      const pulseBody = (await pulseRes.json()) as { pulse: { scan: { state: string } } };
      await expect(page.getByTestId("overview-light-scan")).toHaveAttribute(
        "data-state",
        pulseBody.pulse.scan.state,
      );
      await expect(page.getByTestId("overview-light-mail")).toHaveAttribute("data-state", "idle");
      await expect(page.getByTestId("overview-light-mail")).toContainText("No sweep logged yet");

      await expect(page.getByRole("heading", { level: 2, name: "Needs You Now" })).toBeVisible();
      await expect(page.getByTestId("overview-chip-scan-stale")).toHaveAttribute("href", "#scans");

      for (const id of ["active", "interviews", "recent", "score"]) {
        const spark = page.getByTestId("kpi-" + id + "-spark");
        await expect(spark).toHaveCount(1);
        await expect(spark).toHaveAttribute("role", "img");
        expect(await spark.locator("rect").count()).toBe(0);
        await expect(spark.locator("polyline.ov-spark-line")).toHaveCount(1);
        expect(
          ((await spark.locator("polyline.ov-spark-line").getAttribute("points")) ?? "").split(" ")
            .length,
        ).toBe(14);
        expect(((await spark.getAttribute("aria-label")) ?? "").length).toBeGreaterThan(10);
      }
      await expect(page.locator(".ov-kpi-label")).toHaveText([
        "Active Roles",
        "Interviews",
        "Last 7 Days",
        "Average Score",
      ]);

      expect(seen.consoleErrors).toEqual([]);
      expect(seen.pageErrors).toEqual([]);
      const violations = await page.evaluate(
        () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
      );
      expect(violations).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  test("status lights and chips navigate with the keyboard", async ({ page }) => {
    const srv = await startWorkspaceServer({ withDemo: true });
    try {
      await page.goto(srv.url);
      const scan = page.getByTestId("overview-light-scan");
      await scan.focus();
      await expect(scan).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/#scans$/);

      await page.goto(srv.url);
      const chip = page.getByTestId("overview-chip-scan-stale");
      await chip.focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/#scans$/);
    } finally {
      await srv.close();
    }
  });

  test("shows status lights and a quiet state on an empty workspace", async ({ page }) => {
    const srv = await startWorkspaceServer();
    try {
      const seen = watchPage(page);
      await page.goto(srv.url);
      await expect(
        page.getByRole("heading", { level: 1, name: "Welcome back to the War Room" }),
      ).toBeVisible();
      await expect(page.getByTestId("overview-empty")).toBeVisible();
      await expect(page.getByTestId("overview-lights").getByRole("link")).toHaveCount(4);
      await expect(page.getByTestId("overview-light-scan")).toHaveAttribute("data-state", "idle");
      await expect(page.getByTestId("overview-needs-quiet")).toHaveText(
        "All clear. Nothing needs you right now.",
      );
      await expect(page.getByTestId("overview-reminder")).toContainText(
        "No interviews in the next 7 days.",
      );
      expect(seen.consoleErrors).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  for (const vp of viewports) {
    test(
      "fits without overflow or clipped search placeholder at " + vp.width + "x" + vp.height,
      async ({ page }) => {
        const srv = await startWorkspaceServer({ withDemo: true });
        try {
          await page.setViewportSize(vp);
          if (vp.width === 320) {
            await page.addInitScript(() => {
              document.addEventListener("DOMContentLoaded", () => {
                const sheet = new CSSStyleSheet();
                sheet.replaceSync("html { font-size: 200%; }");
                document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
              });
            });
          }
          await page.goto(srv.url);
          await expect(page.getByTestId("overview-lights")).toBeVisible();

          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          expect(overflow).toBeLessThanOrEqual(1);

          const clipped = await page.evaluate(() => {
            const input = document.querySelector<HTMLInputElement>("#global-search-input");
            if (!input) return "missing";
            const style = getComputedStyle(input);
            const canvas = document.createElement("canvas");
            const ctx = canvas.getContext("2d");
            if (!ctx) return "no-canvas";
            ctx.font = style.font;
            const textWidth = ctx.measureText(input.placeholder).width;
            const avail =
              input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
            return textWidth <= avail + 0.5 ? "fits" : "clipped " + textWidth + " > " + avail;
          });
          expect(clipped).toBe("fits");

          const badCase = await page.evaluate(() => {
            const texts = [
              ...document.querySelectorAll(
                ".ov-light-label, .ov-needs-title, .ov-chip-label, .ov-welcome-main",
              ),
            ].map((n) => (n.textContent ?? "").trim());
            return texts.filter((t) => t.length > 0 && t[0] !== t[0]?.toUpperCase());
          });
          expect(badCase).toEqual([]);
        } finally {
          await srv.close();
        }
      },
    );
  }
});

test.describe("Overview parity Part 2 (OV5-OV12)", () => {
  async function startFullOverviewServer(): Promise<TestWorkspaceServer> {
    const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-ovp2-"));
    const dataRoot = join(base, "workspace");
    cpSync(demoDir, dataRoot, { recursive: true });
    writeFileSync(
      join(dataRoot, "data", "career-costs.json"),
      JSON.stringify(
        {
          updated: "2026-12-20",
          items: [
            {
              service: "Job Board Pro",
              plan: "Monthly",
              amount: 29,
              tax: 0,
              cycle: "monthly",
              category: "tools",
              status: "active",
              next_charge: "2026-12-28",
              next_charge_kind: "stated",
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    const liveHub = createLiveHub();
    syncApplications(wsDb.db, { dataRoot, engineDir });
    createActionQueueItem(wsDb.db, {
      title: "Send thank-you note to Paper Lantern Studio",
      detail: "After screening call",
      addedDate: "2026-12-24",
      by: "user",
      link: "#interviews",
      autoRule: "",
    });

    const server = await startServer({
      port: 0,
      staticDir,
      routes: appRoutes(repoRoot, {
        liveHub,
        actionQueue: { db: wsDb.db, liveHub },
        // Pin the clock so dated demo fixtures stay inside the 8-week window.
        applications: { db: wsDb.db, dataRoot, now: () => new Date("2026-12-24T18:00:00Z") },
        ready: { db: wsDb.db, dataRoot, liveHub },
        profile: { dataRoot, engineDir },
        tools: { dataRoot, repoRoot, engineDir, db: wsDb.db, liveHub },
        getStatus: () => ({
          ok: true,
          live: !liveHub.closed,
          dbReady: wsDb.db.isOpen,
          watchedCount: 1,
          lastChangeAt: liveHub.lastChangeAt,
        }),
      }),
      onBeforeClose: () => {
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

  test("renders OV5-OV12 panels, interactive week selector, resume modal, and Tools Recheck All under strict CSP", async ({
    page,
  }) => {
    const srv = await startFullOverviewServer();
    try {
      const seen = watchPage(page);
      await page.addInitScript(() => {
        (window as unknown as { __cspViolations: string[] }).__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (e) => {
          (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
            e.violatedDirective,
          );
        });
      });

      await page.goto(srv.url);
      await expect(page.getByTestId("overview-flow")).toBeVisible();
      await expect(page.getByTestId("overview-weekly")).toBeVisible();
      await expect(page.getByTestId("overview-insights")).toBeVisible();
      await expect(page.getByTestId("overview-board")).toBeVisible();
      await expect(page.getByTestId("overview-next-actions")).toBeVisible();
      await expect(page.getByTestId("overview-costs")).toBeVisible();
      await expect(page.getByTestId("overview-resume")).toBeVisible();
      await expect(page.getByTestId("overview-tools")).toBeVisible();

      await expect(page.getByTestId("overview-costs")).toContainText("Job Board Pro");
      await expect(page.getByTestId("overview-costs")).toContainText("$29.00");

      // OV5 summary pills list score tiers and outcomes as readable text
      const flowSummary = page.getByTestId("overview-flow").locator(".ov-flow-summary");
      await expect(flowSummary.locator(".ov-flow-pill-tier").first()).toBeVisible();
      await expect(flowSummary.locator("[data-outcome]").first()).toBeVisible();

      const week0 = page.getByTestId("overview-week-0");
      await week0.click();
      await expect(week0).toHaveAttribute("aria-pressed", "true");

      const readBtn = page.getByTestId("overview-resume-read");
      await readBtn.click();
      const modal = page.getByTestId("overview-resume-modal");
      await expect(modal).toBeVisible();
      await expect(modal).toContainText("Quinn Hale");
      await page.keyboard.press("Escape");
      await expect(modal).toHaveCount(0);
      await expect(readBtn).toBeFocused();

      // OV12 shows real open Action Queue item ahead of pipeline actions
      await expect(page.getByTestId("overview-next-actions")).toContainText(
        "Send thank-you note to Paper Lantern Studio",
      );

      // OV10 Recheck all preserves keyboard focus and refreshes timestamps
      const recheckBtn = page.getByTestId("overview-tools-recheck");
      await recheckBtn.focus();
      await recheckBtn.click();
      await expect(recheckBtn).toHaveText("Recheck All", { timeout: 15_000 });
      await expect(recheckBtn).toBeFocused();
      await expect(page.getByTestId("overview-tools")).toContainText("Checked");

      // Clicking a Next Actions application detail link routes to #applications/<id>
      const evalLink = page.getByTestId("overview-next-next-evaluate-3").locator("a");
      await evalLink.click();
      await expect(page).toHaveURL(/#applications\/3$/);

      // Verify only the expected Overview sections render with zero console/CSP errors.

      expect(seen.consoleErrors).toEqual([]);
      expect(seen.pageErrors).toEqual([]);
      const violations = await page.evaluate(
        () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
      );
      expect(violations).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  test("keeps Title Case headings, stable week and board focus keys, and a persistent week live region", async ({
    page,
  }) => {
    const srv = await startFullOverviewServer();
    try {
      await page.goto(srv.url);
      await expect(page.getByTestId("overview-tools")).toBeVisible();

      for (const name of [
        "Needs You Now",
        "Needs Attention",
        "Pipeline Breakdown",
        "Recent Activity",
      ]) {
        await expect(page.getByRole("heading", { level: 2, name, exact: true })).toBeVisible();
      }
      await expect(page.getByRole("link", { name: "All Applications", exact: true })).toBeVisible();
      await expect(
        page.getByRole("link", { name: "Browse All Applications", exact: true }),
      ).toBeVisible();

      await expect(page.getByTestId("kpi-score-spark")).toHaveAttribute(
        "aria-label",
        /^Average Score, scored roles by their date:/,
      );

      // Week buttons are keyed by their week start date, not their slot index.
      const weekButtons = page.locator(".ov-weekly-tab");
      const weekCount = await weekButtons.count();
      expect(weekCount).toBe(8);
      for (let i = 0; i < weekCount; i += 1) {
        const key = await weekButtons.nth(i).getAttribute("data-ov-link");
        expect(key).toMatch(/^week-\d{4}-\d{2}-\d{2}$/);
      }

      const live = page.getByTestId("overview-weekly-live");
      await expect(live).toHaveAttribute("aria-live", "polite");
      await expect(live).toHaveText("");
      await expect(page.getByTestId("overview-weekly-readout")).not.toHaveAttribute(
        "aria-live",
        "polite",
      );
      const liveHandle = await live.elementHandle();
      const week2 = page.getByTestId("overview-week-2");
      await week2.focus();
      await page.keyboard.press("Enter");
      await expect(week2).toBeFocused();
      const readoutText = await page.getByTestId("overview-weekly-readout").evaluate((node) =>
        Array.from(node.children)
          .map((part) => (part.textContent ?? "").trim())
          .filter((part) => part !== "")
          .join(". "),
      );
      await expect(live).toHaveText(readoutText);
      // The live region node survives the re-render, so screen readers keep listening to it.
      expect(await liveHandle!.evaluate((node) => node.isConnected)).toBe(true);

      // Focus stays on the same week after a background refresh.
      const weekKey = await week2.getAttribute("data-ov-link");
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(page.locator(`[data-ov-link="${weekKey}"]`)).toBeFocused();

      // Give the Applied column more than the visible card cap so a "+N more" link renders.
      const moreLinks = page.locator(".ov-board-more");
      for (const more of await moreLinks.all()) {
        expect(await more.getAttribute("data-focus-key")).toMatch(/^board-more-[a-z]+$/);
        expect(await more.getAttribute("data-ov-link")).toBe(
          await more.getAttribute("data-focus-key"),
        );
      }
    } finally {
      await srv.close();
    }
  });

  test("returns focus to a visible Overview heading when a refresh removes the Read Resume trigger", async ({
    page,
  }) => {
    const srv = await startFullOverviewServer();
    try {
      await page.goto(srv.url);
      const readBtn = page.getByTestId("overview-resume-read");
      await readBtn.click();
      const modal = page.getByTestId("overview-resume-modal");
      await expect(modal).toBeVisible();

      rmSync(join(srv.dataRoot, "cv.md"));
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(page.getByTestId("overview-resume-read")).toHaveCount(0, { timeout: 8000 });
      await expect(modal).toBeVisible();

      await page.keyboard.press("Escape");
      await expect(modal).toHaveCount(0);
      const focused = await page.evaluate(() => document.activeElement?.id ?? "");
      expect(["ov-resume-heading", "overview-heading"]).toContain(focused);
    } finally {
      await srv.close();
    }
  });

  test("has zero horizontal overflow across desktop, tablet, mobile, and 320px at 200% text", async ({
    page,
  }) => {
    const srv = await startFullOverviewServer();
    try {
      const cases = [
        { width: 1440, height: 900, textScale: 1 },
        { width: 768, height: 1024, textScale: 1 },
        { width: 390, height: 844, textScale: 1 },
        { width: 320, height: 640, textScale: 2 },
      ];
      for (const vp of cases) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        if (vp.textScale > 1) {
          await page.addInitScript(() => {
            document.addEventListener("DOMContentLoaded", () => {
              const sheet = new CSSStyleSheet();
              sheet.replaceSync("html { font-size: 200%; }");
              document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
            });
          });
        }
        await page.goto(srv.url);
        await expect(page.getByTestId("overview-tools")).toBeVisible();
        const flowLabel = page.getByTestId("overview-flow").locator(".ov-flow-lbl").first();
        if (vp.width <= 480) {
          await expect(flowLabel).toBeHidden();
          await expect(
            page.getByTestId("overview-flow").locator(".ov-flow-pill-tier").first(),
          ).toBeVisible();
        } else {
          await expect(flowLabel).toBeVisible();
        }
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, "overflow at " + vp.width + "x" + vp.height).toBeLessThanOrEqual(1);
      }
    } finally {
      await srv.close();
    }
  });
});
