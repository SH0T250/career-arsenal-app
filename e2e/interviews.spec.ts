import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer } from "../arsenal/src/server/app.ts";
import { createLiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

const repoRoot = repoRootFromImport(import.meta.url);
const staticDir = join(repoRoot, "arsenal", "public");
const engineDir = join(repoRoot, "engine");
const demoDir = join(repoRoot, "demo");

const LOCAL_URL = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//;

async function startIsolatedInterviewsServer() {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-interviews-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });
  cpSync(join(demoDir, "data"), join(dataRoot, "data"), { recursive: true });
  cpSync(join(demoDir, "reports"), join(dataRoot, "reports"), { recursive: true });

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
  const liveHub = createLiveHub();

  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      applications: { db: wsDb.db },
      interviews: { db: wsDb.db, liveHub },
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
    close: async () => {
      await server.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.__cspViolations?.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
});

test("navigates to Interviews, adds, links, edits, and deletes an interview with strict CSP", async ({
  page,
}) => {
  const isolated = await startIsolatedInterviewsServer();
  try {
    const requests: string[] = [];
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("request", (req) => requests.push(req.url()));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${isolated.url}/#interviews`);
    await expect(page).toHaveTitle("Interviews | Career Arsenal");
    await expect(page.getByRole("heading", { level: 1, name: "Interviews" })).toBeVisible();
    await expect(page.locator('.rail-link[aria-current="page"]')).toHaveAttribute(
      "data-page",
      "interviews",
    );

    // Two-week calendar renders 14 day cells.
    await expect(page.locator(".iv-cal-day")).toHaveCount(14);
    await expect(page.locator(".iv-cal-day-today")).toHaveCount(1);

    // Open Add dialog, select a linked demo application, and verify auto-fill + https validation.
    await page.getByRole("button", { name: "Add interview" }).first().click();
    const dialog = page.locator("dialog.iv-dialog");
    await expect(dialog).toBeVisible();

    await page.getByLabel("Linked application (optional)").selectOption({ index: 1 });
    await expect(page.getByLabel("Company")).not.toHaveValue("");
    await expect(page.getByLabel("Role")).not.toHaveValue("");

    await page.getByLabel("Company").fill("Northwind Labs");
    await page.getByLabel("Role").fill("Senior Project Manager");
    await page.getByLabel("Round").fill("Hiring Manager");
    await page.getByLabel("Time (optional)").fill("14:30");
    await page.getByLabel("Duration in minutes (optional)").fill("45");
    await page.getByLabel("Location (optional)").fill("Remote (Zoom)");
    await page
      .getByLabel("Meeting link (https only, optional)")
      .fill("http://insecure.example.com/1");
    await dialog.getByRole("button", { name: "Add interview" }).click();
    await expect(dialog.getByRole("alert")).toContainText("https");

    // Fix link to https and save.
    await page
      .getByLabel("Meeting link (https only, optional)")
      .fill("https://meet.example.com/nw");
    await page
      .getByLabel("Calendar link (https only, optional)")
      .fill("https://calendar.example.com/nw");
    await page.getByLabel("Notes (optional)").fill("Walk through delivery metrics.");
    await dialog.getByRole("button", { name: "Add interview" }).click();
    await expect(dialog).toBeHidden();

    // Verify Upcoming card, linked application link, calendar chip, and safe external links.
    await expect(page.getByRole("heading", { level: 2, name: /Upcoming \(1\)/ })).toBeVisible();
    const card = page.locator(".iv-card").first();
    await expect(card).toContainText("Northwind Labs");
    await expect(card).toContainText("Senior Project Manager");
    await expect(card).toContainText("Hiring Manager");
    await expect(card).toContainText("Walk through delivery metrics.");
    await expect(card.locator(".iv-app-link")).toBeVisible();

    const joinLink = card.getByRole("link", { name: "Join meeting" });
    await expect(joinLink).toHaveAttribute("href", "https://meet.example.com/nw");
    await expect(joinLink).toHaveAttribute("target", "_blank");
    await expect(joinLink).toHaveAttribute("rel", "noopener noreferrer");

    await expect(page.locator(".iv-cal-chip-interview").first()).toContainText("Northwind Labs");

    // Edit via calendar chip, change outcome to awaiting_outcome so it moves to Follow-ups & Past.
    await page.locator(".iv-cal-chip-interview").first().click();
    await expect(dialog).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Edit interview" })).toBeVisible();
    await page.getByLabel("Outcome").selectOption("awaiting_outcome");
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(dialog).toBeHidden();

    await expect(page.getByRole("heading", { level: 2, name: /Follow-ups \(1\)/ })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: /Past \(1\)/ })).toBeVisible();

    // Delete with two-step confirmation (cancel first, then confirm).
    await page.locator(".iv-card").first().getByRole("button", { name: "Delete" }).click();
    await expect(page.getByRole("button", { name: "Confirm delete" })).toBeVisible();
    await page.locator(".iv-card").first().getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Confirm delete" })).toHaveCount(0);

    await page.locator(".iv-card").first().getByRole("button", { name: "Delete" }).click();
    await page.getByRole("button", { name: "Confirm delete" }).click();
    await expect(page.getByText("No interviews tracked yet")).toBeVisible();

    // Zero CSP violations, zero console/page errors, zero external requests.
    expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
    for (const url of requests) {
      expect(url).toMatch(LOCAL_URL);
    }
  } finally {
    await isolated.close();
  }
});

test("renders cleanly at mobile 390x844 with zero horizontal overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#interviews");
  await expect(page.getByRole("heading", { level: 1, name: "Interviews" })).toBeVisible();
  await expect(page.locator(".iv-cal-day")).toHaveCount(14);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
