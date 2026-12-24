import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { createInterview } from "../arsenal/src/interviews/store.ts";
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
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });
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

test("renders all top bar controls with real demo counts, zero Stack text, and zero CSP issues", async ({
  page,
}) => {
  const srv = await startIsolatedTopbarServer();
  try {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(srv.url);
    await expect(page.locator("#ready-link")).toBeVisible();
    await expect(page.locator("#ready-link")).toContainText("Ready to Send");
    await expect(page.locator("#ready-count")).toHaveText("1");
    await expect(page.locator("#topbar-date")).toBeVisible();
    await expect(page.locator("#last-scan-link")).toBeVisible();
    await expect(page.locator("#last-scan-link")).toContainText("Scanned");
    await expect(page.locator("#interviews-link")).toBeVisible();
    await expect(page.locator("#interviews-link")).toHaveText("1 Interview");
    await expect(page.locator("#global-search-input")).toBeVisible();
    await expect(page.locator("#accent-trigger")).toBeVisible();
    await expect(page.locator("#refresh-button")).toBeVisible();

    const segments = page.locator("#profile-switcher button[role='radio']");
    await expect(segments).toHaveCount(4);
    await expect(segments).toHaveText(["All", "Career", "Gigs", "Coord + AI"]);

    const headerText = await page.locator("header.topbar").innerText();
    expect(headerText.toLowerCase()).not.toContain("stack");
    expect(consoleErrors).toEqual([]);
    const csp = await page.evaluate(() => window.__topbarCspViolations ?? []);
    expect(csp).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("persists profile switcher selection and supports keyboard arrow navigation", async ({
  page,
}) => {
  await page.goto("/");
  const coordBtn = page.locator('#profile-switcher button[data-profile="coord"]');
  await coordBtn.click();
  await expect(coordBtn).toHaveAttribute("aria-checked", "true");

  await page.reload();
  await expect(page.locator('#profile-switcher button[data-profile="coord"]')).toHaveAttribute(
    "aria-checked",
    "true",
  );

  await page.locator('#profile-switcher button[data-profile="coord"]').focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator('#profile-switcher button[data-profile="all"]')).toHaveAttribute(
    "aria-checked",
    "true",
  );
});

test("accent popover switches all 6 accents, persists, and syncs with Settings", async ({
  page,
}) => {
  await page.goto("/");
  await page.locator("#accent-trigger").click();
  const popover = page.locator("#accent-popover");
  await expect(popover).toBeVisible();
  await expect(popover.locator('button[role="radio"]')).toHaveCount(6);

  await popover.locator('button[data-accent-option="ice"]').click();
  await expect(popover).toBeHidden();
  await expect(page.locator("html")).toHaveAttribute("data-accent", "ice");

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-accent", "ice");

  await page.goto("/#settings");
  await expect(page.locator('input[name="accent"][value="ice"]')).toBeChecked();
});

test("global search uses SQLite FTS5, supports '/' shortcut, keyboard navigation, and XSS safety", async ({
  page,
}) => {
  const srv = await startIsolatedTopbarServer();
  try {
    await page.goto(srv.url);
    await page.keyboard.press("/");
    const input = page.locator("#global-search-input");
    await expect(input).toBeFocused();

    await input.fill("Northwind");
    const popover = page.locator("#global-search-results");
    await expect(popover).toBeVisible();
    const firstResult = popover.locator("a.search-result-item").first();
    await expect(firstResult).toContainText("Northwind Labs");
    await expect(firstResult).toContainText("Application");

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
  { name: "1440x900", width: 1440, height: 900 },
  { name: "1280x720", width: 1280, height: 720 },
  { name: "1024x768", width: 1024, height: 768 },
  { name: "768x1024", width: 768, height: 1024 },
  { name: "390x844", width: 390, height: 844 },
]) {
  test(`has zero horizontal overflow at ${vp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto("/");
    await expect(page.locator("#profile-switcher")).toBeVisible();
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
  });
}
