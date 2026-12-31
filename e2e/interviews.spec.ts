import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { interviewCreateSchema } from "../arsenal/src/interviews/schema.ts";
import { createInterview, formatLocalDate } from "../arsenal/src/interviews/store.ts";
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

async function startIsolatedInterviewsServer(options: { now?: () => Date } = {}) {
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
      actionQueue: { db: wsDb.db, liveHub },
      applications: { db: wsDb.db },
      interviews: { db: wsDb.db, liveHub, ...(options.now ? { now: options.now } : {}) },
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
    db: wsDb.db,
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

    await expect(page.locator(".iv-cal-day")).toHaveCount(14);
    await expect(page.locator(".iv-cal-day-today")).toHaveCount(1);

    // Open Add dialog, verify Escape closes and returns focus to opener.
    const headerAdd = page.getByRole("button", { name: "Add interview" }).first();
    await headerAdd.click();
    const dialog = page.locator('dialog.iv-dialog[aria-labelledby="iv-dialog-title"]');
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(headerAdd).toBeFocused();

    // Reopen Add dialog, pick linked demo application, and verify https validation.
    await headerAdd.click();
    await expect(dialog).toBeVisible();

    await page.getByLabel("Linked application (optional)").selectOption({ index: 1 });
    await expect(page.getByLabel("Company")).not.toHaveValue("");
    await expect(page.getByLabel("Role")).not.toHaveValue("");

    await page.getByLabel("Company").fill("Northwind Labs");
    await page.getByLabel("Role").fill("Senior Project Manager");
    await page.getByLabel("Round").fill("Hiring Manager");
    await page.getByLabel("Time (optional)").fill("23:55");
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
    await dialog
      .getByLabel("Calendar link (https only, optional)")
      .fill("https://calendar.example.com/nw");
    await dialog.getByLabel("Notes (optional)").fill("Walk through delivery metrics.");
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

    // Edit via calendar chip, change outcome to awaiting_outcome so it moves to Follow-ups & Past and closed.
    await page.locator(".iv-cal-chip-interview").first().click();
    await expect(dialog).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Edit interview" })).toBeVisible();
    await page.getByLabel("Outcome").selectOption("awaiting_outcome");
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(dialog).toBeHidden();

    await expect(page.getByRole("heading", { level: 2, name: /Follow-ups \(1\)/ })).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 2, name: /Past and closed \(1\)/ }),
    ).toBeVisible();

    // Delete with two-step confirmation (cancel restores focus to Delete, then confirm removes record).
    await page.locator(".iv-card").first().getByRole("button", { name: "Delete" }).click();
    await expect(page.getByRole("button", { name: "Confirm delete" })).toBeVisible();
    await page.locator(".iv-card").first().getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Confirm delete" })).toHaveCount(0);
    await expect(
      page.locator(".iv-card").first().getByRole("button", { name: "Delete" }),
    ).toBeFocused();

    await page.locator(".iv-card").first().getByRole("button", { name: "Delete" }).click();
    await page.getByRole("button", { name: "Confirm delete" }).click();
    await expect(page.getByText("No interviews tracked yet")).toBeVisible();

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

test("renders populated long-text cards at mobile 390x844 with zero horizontal overflow", async ({
  page,
}) => {
  const fixedNow = () => new Date(2026, 11, 21, 10, 0, 0);
  const isolated = await startIsolatedInterviewsServer({ now: fixedNow });
  try {
    createInterview(
      isolated.db,
      interviewCreateSchema.parse({
        company: "VeryLongUnbrokenCompanyNameWithoutSpacesForMobileWrappingCheckInc",
        role: "PrincipalImplementationAndOperationsProgramLeadWithoutSpaces",
        round: "TechnicalArchitectureDeepDivePanelRoundWithoutSpaces",
        interviewDate: formatLocalDate(fixedNow()),
        interviewTime: "15:00",
        location: "RemoteVideoConferenceRoomLinkWithoutSpacesAtAll",
      }),
      { now: fixedNow },
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${isolated.url}/#interviews`);
    await expect(page.getByRole("heading", { level: 1, name: "Interviews" })).toBeVisible();
    await expect(page.locator(".iv-card")).toHaveCount(1);
    await expect(page.locator(".iv-cal-day")).toHaveCount(14);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  } finally {
    await isolated.close();
  }
});

test("manages recurring study blocks on the two-week calendar with add, edit, pause, resume, and delete", async ({
  page,
}) => {
  const fixedNow = () => new Date(2026, 11, 21, 10, 0, 0); // Mon Dec 21, 2026
  const isolated = await startIsolatedInterviewsServer({ now: fixedNow });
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
    await expect(
      page.getByRole("heading", { level: 2, name: "Recurring study blocks" }),
    ).toBeVisible();
    await expect(page.getByText("No recurring study blocks scheduled yet.")).toBeVisible();

    // Add a recurring study block (default Mon/Wed/Fri, 19:00, 90 min).
    await page
      .locator(".interviews-header-actions")
      .getByRole("button", { name: "Add study block" })
      .click();
    const studyDialog = page.locator("dialog.iv-dialog[open]");
    await expect(studyDialog).toBeVisible();
    await expect(
      studyDialog.getByRole("heading", { level: 2, name: "Add study block" }),
    ).toBeVisible();

    await studyDialog.getByLabel("Title *").fill("System design practice");
    await studyDialog.getByLabel("Notes (optional)").fill("Distributed queues and caching.");
    await studyDialog.getByRole("button", { name: "Add study block" }).click();
    await expect(studyDialog).toBeHidden();

    // Study block card appears and populates 6 Mon/Wed/Fri chips across the 14-day schedule (9 hr total).
    const card = page.locator(".iv-study-card").first();
    await expect(card).toContainText("System design practice");
    await expect(card).toContainText("Active");
    await expect(card).toContainText("Mon, Wed, Fri");
    await expect(page.locator(".iv-cal-chip-study")).toHaveCount(6);
    await expect(page.locator(".iv-cal-leg-study")).toContainText("9 hr study");

    // Click a calendar study chip to edit the study block.
    await page.locator(".iv-cal-chip-study").first().click();
    await expect(studyDialog).toBeVisible();
    await expect(
      studyDialog.getByRole("heading", { level: 2, name: "Edit study block" }),
    ).toBeVisible();
    await studyDialog.getByLabel("Title *").fill("Architecture review");
    await studyDialog.getByRole("button", { name: "Save changes" }).click();
    await expect(studyDialog).toBeHidden();
    await expect(page.locator(".iv-study-card").first()).toContainText("Architecture review");

    // Pause removes chips from the two-week calendar; Resume restores them.
    await page.locator(".iv-study-card").first().getByRole("button", { name: "Pause" }).click();
    await expect(page.locator(".iv-study-card").first()).toContainText("Paused");
    await expect(page.locator(".iv-cal-chip-study")).toHaveCount(0);
    await expect(page.locator(".iv-cal-leg-study")).toContainText("0 hr study");

    await page.locator(".iv-study-card").first().getByRole("button", { name: "Resume" }).click();
    await expect(page.locator(".iv-study-card").first()).toContainText("Active");
    await expect(page.locator(".iv-cal-chip-study")).toHaveCount(6);

    // Two-step delete removes the block cleanly.
    await page.locator(".iv-study-card").first().getByRole("button", { name: "Delete" }).click();
    await expect(
      page.locator(".iv-study-card").first().getByRole("button", { name: "Confirm delete" }),
    ).toBeVisible();
    await page
      .locator(".iv-study-card")
      .first()
      .getByRole("button", { name: "Confirm delete" })
      .click();
    await expect(page.locator(".iv-study-card")).toHaveCount(0);
    await expect(page.getByText("No recurring study blocks scheduled yet.")).toBeVisible();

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
