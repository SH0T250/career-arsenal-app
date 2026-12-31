import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { createInterview } from "../arsenal/src/interviews/store.ts";
import { createLead } from "../arsenal/src/leads/store.ts";
import { createReadyPacket } from "../arsenal/src/ready/store.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer } from "../arsenal/src/server/app.ts";
import { createLiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";

declare global {
  interface Window {
    __topbarCspViolations?: string[];
  }
}

const repoRoot = repoRootFromImport(import.meta.url);
const staticDir = join(repoRoot, "arsenal", "public");
const engineDir = join(repoRoot, "engine");
const demoDir = join(repoRoot, "demo");

async function startIsolatedTopbarServer() {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-topbar-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "config"), { recursive: true });
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });
  writeFileSync(
    join(dataRoot, "config", "search-profiles.yml"),
    [
      "profiles:",
      "  engineering:",
      "    label: Engineering",
      "    description: Technical roles",
      "    title_keywords:",
      "      - Engineer",
      "      - Analyst",
      "  operations:",
      "    label: Operations",
      "    description: Coordinator roles",
      "    title_keywords:",
      "      - Coordinator",
    ].join("\n"),
    "utf8",
  );
  cpSync(join(demoDir, "data"), join(dataRoot, "data"), { recursive: true });
  cpSync(join(demoDir, "reports"), join(dataRoot, "reports"), { recursive: true });

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
  const now = new Date("2026-12-24T15:00:00.000Z");

  createReadyPacket(
    wsDb.db,
    {
      company: "Northwind Labs",
      role: "Platform Engineer",
      location: "Remote",
      pay: "$145k",
      fit: 4.4,
      reason: "Strong platform match",
      applyUrl: "https://example.com/northwind",
      applyLabel: "Apply",
      resume: "",
      cover: "",
      noCoverNote: "",
      notes: [],
      defaultDecision: "",
    },
    { now: () => now },
  );

  createInterview(
    wsDb.db,
    {
      applicationId: null,
      company: "Paper Lantern Studio",
      role: "Product Analyst",
      round: "Hiring Manager",
      interviewDate: "2027-01-15",
      interviewTime: "10:00",
      durationMinutes: 45,
      location: "Video",
      calendarUrl: null,
      meetingUrl: null,
      outcome: "scheduled",
      followUpDate: null,
      notes: "Architecture and analytics walkthrough",
    },
    { now: () => now },
  );

  createLead(
    wsDb.db,
    {
      kind: "posting",
      company: "Northwind Field Ops",
      role: "Project Coordinator",
      location: "Dallas, TX",
      region: "DFW",
      source: "Direct",
      url: null,
      status: "new",
      lane: "career_track",
      remoteOk: false,
      unread: true,
      inmail: false,
      senderName: "",
      messagePreview: "",
      postedDate: "2026-12-22",
      notes: "Coordinator role for Northwind field team",
    },
    { now: () => now },
  );

  const liveHub = createLiveHub();
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      actionQueue: { db: wsDb.db, liveHub },
      applications: { db: wsDb.db },
      interviews: { db: wsDb.db, liveHub },
      leads: { db: wsDb.db, liveHub },
      ready: { db: wsDb.db, dataRoot, liveHub },
      scans: { db: wsDb.db, dataRoot },
      edit: { dataRoot, engineDir, liveHub },
      topbar: { db: wsDb.db, dataRoot, now: () => now },
    }),
  });

  return {
    url: server.url,
    close: async () => {
      await server.close();
      liveHub.close();
      wsDb.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.__topbarCspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.__topbarCspViolations?.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
});

test("renders all top bar controls with real demo counts and zero CSP issues", async ({ page }) => {
  const srv = await startIsolatedTopbarServer();
  try {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(srv.url);
    await expect(page.locator("#ready-link")).toBeVisible();
    await expect(page.locator("#ready-count")).toHaveText("1");
    await expect(page.locator("#topbar-date")).toBeVisible();
    await expect(page.locator("#last-scan-link")).toContainText("Scanned");
    await expect(page.locator("#interviews-link")).toHaveText("1 Interview");
    await expect(page.locator("#global-search-input")).toBeVisible();
    await expect(page.locator("#accent-trigger")).toBeVisible();
    await expect(page.locator("#refresh-button")).toBeVisible();

    const segments = page.locator("#profile-switcher button[role='radio']");
    await expect(segments).toHaveCount(3);
    await expect(segments).toHaveText(["All", "Engineering", "Operations"]);

    expect(consoleErrors).toEqual([]);
    const csp = await page.evaluate(() => window.__topbarCspViolations ?? []);
    expect(csp).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("profile switcher persists, supports arrow keys, and scopes global search results", async ({
  page,
}) => {
  const srv = await startIsolatedTopbarServer();
  try {
    await page.goto(srv.url);
    const input = page.locator("#global-search-input");
    const popover = page.locator("#global-search-results");

    // Under "All", searching "Northwind" returns both the Engineer application and Coordinator lead.
    await input.fill("Northwind");
    await expect(popover).toBeVisible();
    await expect(popover).toContainText("Northwind Labs");
    await expect(popover).toContainText("Northwind Field Ops");

    // Switching to "Operations" filters to the Coordinator lead only.
    const opsBtn = page.locator('#profile-switcher button[data-profile="operations"]');
    await opsBtn.click();
    await expect(opsBtn).toHaveAttribute("aria-checked", "true");
    await input.focus();
    await input.fill("Northwind");
    await expect(popover).toContainText("Northwind Field Ops");
    await expect(popover).not.toContainText("Northwind Labs");

    await page.reload();
    await expect(
      page.locator('#profile-switcher button[data-profile="operations"]'),
    ).toHaveAttribute("aria-checked", "true");

    await page.locator('#profile-switcher button[data-profile="operations"]').focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.locator('#profile-switcher button[data-profile="all"]')).toHaveAttribute(
      "aria-checked",
      "true",
    );
  } finally {
    await srv.close();
  }
});

test("accent popover supports arrow-key navigation and bidirectional Settings sync", async ({
  page,
}) => {
  await page.goto("/#settings");
  await page.locator("#accent-trigger").click();
  const popover = page.locator("#accent-popover");
  await expect(popover).toBeVisible();
  await expect(popover.locator('button[role="radio"]')).toHaveCount(6);

  // ArrowDown moves from Mint to Ice and updates Settings without saying "another tab"
  await page.keyboard.press("ArrowDown");
  await expect(page.locator("html")).toHaveAttribute("data-accent", "ice");
  await expect(page.locator('input[name="accent"][value="ice"]')).toBeChecked();
  const statusText = await page.getByTestId("settings-status").innerText();
  expect(statusText.toLowerCase()).not.toContain("another tab");

  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
  await expect(page.locator("#accent-trigger")).toBeFocused();

  // Reverse sync: picking Amber on Settings updates the topbar trigger label
  await page.getByTestId("accent-option-amber").click();
  await expect(page.locator("#accent-trigger")).toHaveAttribute(
    "aria-label",
    "Accent color: Amber",
  );
});

test("global search uses prefix FTS5, cancels on Escape, supports keyboard nav, and blocks XSS", async ({
  page,
}) => {
  const srv = await startIsolatedTopbarServer();
  try {
    await page.goto(srv.url);
    await page.keyboard.press("/");
    const input = page.locator("#global-search-input");
    await expect(input).toBeFocused();

    // In-flight response must be aborted and stay hidden if dismissed with Escape
    await page.route("**/api/search*", async (route) => {
      await new Promise((r) => setTimeout(r, 300));
      await route.continue();
    });
    const reqPromise = page.waitForRequest("**/api/search*");
    await input.fill("North");
    await reqPromise;
    await page.keyboard.press("Escape");
    await page.waitForTimeout(450);
    const popover = page.locator("#global-search-results");
    await expect(popover).toBeHidden();
    await page.unroute("**/api/search*");

    // Prefix match + ArrowDown + Enter navigation
    await input.fill("North");
    await expect(popover).toBeVisible();
    const firstResult = popover.locator("a.search-result-item").first();
    await expect(firstResult).toContainText("Northwind Labs");

    await page.keyboard.press("ArrowDown");
    await expect(firstResult).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/#applications\//);
    await expect(popover).toBeHidden();

    // XSS and FTS5 operator safety
    await input.fill('<img src=x onerror="window.__xss=1"> NEAR * -bad');
    await expect(popover).toBeVisible();
    await expect(popover).toContainText("No matches for");
    const xssFlag = await page.evaluate(() => Reflect.get(window, "__xss"));
    expect(xssFlag).toBeUndefined();

    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
  } finally {
    await srv.close();
  }
});

test("Ready to Send, Last Scan, and Interviews header links navigate cleanly", async ({ page }) => {
  const srv = await startIsolatedTopbarServer();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(srv.url);

    await page.locator("#ready-link").click();
    await expect(page).toHaveURL(/#ready$/);

    await page.locator("#last-scan-link").click();
    await expect(page).toHaveURL(/#scans$/);

    await page.locator("#interviews-link").click();
    await expect(page).toHaveURL(/#interviews$/);
  } finally {
    await srv.close();
  }
});

for (const vp of [
  { name: "1440x900", width: 1440, height: 900, zoom: false },
  { name: "1280x720", width: 1280, height: 720, zoom: false },
  { name: "1024x768", width: 1024, height: 768, zoom: false },
  { name: "768x1024", width: 768, height: 1024, zoom: false },
  { name: "390x844", width: 390, height: 844, zoom: false },
  { name: "320x640-200pct", width: 320, height: 640, zoom: true },
]) {
  test(`populated header renders cleanly with zero overflow at ${vp.name}`, async ({ page }) => {
    const srv = await startIsolatedTopbarServer();
    try {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(srv.url);
      await expect(page.locator("#ready-count")).toHaveText("1");
      await expect(page.locator("#interviews-link")).toBeVisible();
      if (vp.zoom) {
        await page.evaluate(() => {
          document.documentElement.style.fontSize = "32px";
        });
      }

      const metrics = await page.evaluate(() => {
        const accent = document.getElementById("accent-trigger")?.getBoundingClientRect();
        const refresh = document.getElementById("refresh-button")?.getBoundingClientRect();
        const topbar = document.querySelector("header.topbar")?.getBoundingClientRect();
        const rail = document.querySelector("nav.rail")?.getBoundingClientRect();
        return {
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          accentTop: accent?.top ?? -1,
          refreshTop: refresh?.top ?? -1,
          topbarBottom: topbar?.bottom ?? 0,
          railTop: rail?.top ?? 0,
        };
      });
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
      expect(metrics.accentTop).toBeGreaterThanOrEqual(0);
      expect(metrics.refreshTop).toBeGreaterThanOrEqual(0);
      if (vp.width === 1024) {
        expect(metrics.railTop).toBeGreaterThanOrEqual(metrics.topbarBottom - 1);
      }
    } finally {
      await srv.close();
    }
  });
}

test("a new search typed before a queued hash change is not cancelled by that navigation", async ({
  page,
}) => {
  const srv = await startIsolatedTopbarServer();
  try {
    await page.goto(`${srv.url}/#overview`);
    await page.keyboard.press("/");
    const input = page.locator("#global-search-input");
    await expect(input).toBeFocused();
    const popover = page.locator("#global-search-results");

    // A hash change is delivered as a queued task, so typing can land before the router handles it.
    // This is what happened on a slow macOS runner after opening a search result.
    const searchRequest = page
      .waitForRequest((req) => req.url().includes("/api/search?q=Northwind"), { timeout: 3000 })
      .catch(() => null);
    await page.evaluate(() => {
      window.location.hash = "#applications/1";
      const field = document.querySelector("#global-search-input");
      if (!(field instanceof HTMLInputElement)) throw new Error("search input missing");
      field.focus();
      field.value = "Northwind";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(await searchRequest).not.toBeNull();
    await expect(page).toHaveURL(/#applications\/1/);
    await expect(popover).toBeVisible();
    await expect(popover).toContainText("Northwind");
    await expect(input).toBeFocused();
  } finally {
    await srv.close();
  }
});

test("data-search-pending is set only while a search is pending, not while results are open", async ({
  page,
}) => {
  const srv = await startIsolatedTopbarServer();
  let releaseSearch = () => {};
  try {
    const held = new Promise<void>((resolve) => {
      releaseSearch = resolve;
    });
    await page.route("**/api/search*", async (route) => {
      await held;
      await route.continue().catch(() => undefined);
    });
    await page.goto(`${srv.url}/#overview`);
    await page.keyboard.press("/");
    const input = page.locator("#global-search-input");
    await expect(input).toBeFocused();
    const popover = page.locator("#global-search-results");

    await input.fill("North");
    await expect(input).toHaveAttribute("data-search-pending", "1");
    releaseSearch();
    await expect(popover).toBeVisible();
    await expect(popover).toContainText("Northwind");
    await expect(input).toHaveAttribute("aria-expanded", "true");
    await expect(input).not.toHaveAttribute("data-search-pending", "1");

    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await expect(input).not.toHaveAttribute("data-search-pending", "1");
  } finally {
    releaseSearch();
    await srv.close();
  }
});
