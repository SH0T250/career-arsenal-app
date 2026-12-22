import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { actionQueueCreateSchema } from "../arsenal/src/action-queue/schema.ts";
import { createActionQueueItem } from "../arsenal/src/action-queue/store.ts";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { mailMetaUpdateSchema } from "../arsenal/src/mail/schema.ts";
import { updateMailMeta } from "../arsenal/src/mail/store.ts";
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

async function startIsolatedActionQueueServer() {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-aq-"));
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
      interviews: { db: wsDb.db, liveHub },
      mail: { db: wsDb.db, liveHub },
      leads: { db: wsDb.db, liveHub },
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
    wsDb,
    baseUrl: `http://127.0.0.1:${server.port}`,
    close: async () => {
      await server.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test.describe("War Room Action Queue strip", () => {
  test("renders expanded on War Room desktop, collapses to peek on other pages, and supports check off, restore, Show more, and Add item with zero CSP violations", async ({
    page,
  }) => {
    const harness = await startIsolatedActionQueueServer();
    const externalRequests: string[] = [];
    const pageErrors: string[] = [];

    createActionQueueItem(
      harness.wsDb.db,
      actionQueueCreateSchema.parse({
        title: "Confirm demo portfolio link",
        detail:
          "Review the public demo portfolio URL and confirm the summary text matches the latest build before sending it out to any external recruiter or hiring manager.",
        addedDate: "2026-12-18",
        by: "Ops",
        link: "#profile",
      }),
    );
    createActionQueueItem(
      harness.wsDb.db,
      actionQueueCreateSchema.parse({
        title: "Run Email Sweep",
        detail: "Check inbox labels for new recruiter replies and interview scheduling notes.",
        addedDate: "2026-12-17",
        by: "Mail",
        link: "#mail",
        autoRule: "mail-sweep",
      }),
    );

    page.on("request", (req) => {
      const url = req.url();
      if (!LOCAL_URL.test(url) && !url.startsWith("data:")) {
        externalRequests.push(url);
      }
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      window.__cspViolations = [];
      window.addEventListener("securitypolicyviolation", (event) => {
        window.__cspViolations?.push(`${event.violatedDirective}:${event.blockedURI}`);
      });
    });

    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${harness.baseUrl}/#overview`, { waitUntil: "networkidle" });

      const strip = page.locator("#action-queue");
      await expect(strip).toBeVisible();
      await expect(page.locator("#aq-count")).toHaveText("2");
      await expect(page.locator("#aq-toggle")).toHaveText("Hide");
      await expect(page.locator("#aq-rows")).toBeVisible();

      // Long detail is clamped with Show more / Show less toggle
      const moreBtn = page.locator(".aq-more-btn").first();
      await expect(moreBtn).toHaveText("Show more");
      await moreBtn.click();
      await expect(moreBtn).toHaveText("Show less");

      // Navigating to another page collapses the strip to one-line peek by default
      await page.locator('a[data-page="mail"]').click();
      await expect(page.locator("#aq-toggle")).toHaveText("Show all");
      await expect(page.locator("#aq-peek")).toBeVisible();
      await expect(page.locator("#aq-peek")).toContainText("Confirm demo portfolio link");

      // Clicking Show all expands it on the secondary page
      await page.locator("#aq-toggle").click();
      await expect(page.locator("#aq-rows")).toBeVisible();

      // Check off moves item to Completed (never deletes)
      await page.locator("[data-aq-done]").first().click();
      await expect(page.locator("#aq-count")).toHaveText("1");
      await expect(page.locator("#aq-done")).toBeVisible();
      await expect(page.locator("#aq-done summary")).toHaveText("Completed (1)");

      // Open Completed and Restore
      await page.locator("#aq-done summary").click();
      await page.locator("[data-aq-restore]").first().click();
      await expect(page.locator("#aq-count")).toHaveText("2");

      // Add item via inline form
      await page.locator("#aq-add-toggle").click();
      await page.locator("#aq-in-title").fill("Approve new interview template");
      await page.locator("#aq-in-by").fill("Prep");
      await page.locator("#aq-in-link").fill("#interviews");
      await page.locator("#aq-in-detail").fill("Quick review of the demo prep notes.");
      await page.locator('#aq-add-form button[type="submit"]').click();
      await expect(page.locator("#aq-count")).toHaveText("3");
      await expect(page.locator("#aq-rows")).toContainText("Approve new interview template");

      // Logging a fresh email sweep auto-closes the mail-sweep item
      updateMailMeta(
        harness.wsDb.db,
        mailMetaUpdateSchema.parse({
          expectedVersion: 1,
          scannedAt: new Date().toISOString(),
          labels: {},
          notes: "",
        }),
      );
      await page.locator("#refresh-button").click();
      await expect(page.locator("#aq-count")).toHaveText("2");

      expect(externalRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
      const csp = await page.evaluate(() => window.__cspViolations ?? []);
      expect(csp).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test("collapses by default on mobile 390x844 with zero horizontal overflow", async ({ page }) => {
    const harness = await startIsolatedActionQueueServer();
    createActionQueueItem(
      harness.wsDb.db,
      actionQueueCreateSchema.parse({
        title: "Review demo job leads filters",
        detail: "Confirm remote-only filter defaults.",
        addedDate: "2026-12-18",
        by: "Ops",
        link: "#leads",
      }),
    );

    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${harness.baseUrl}/#overview`, { waitUntil: "networkidle" });

      await expect(page.locator("#action-queue")).toBeVisible();
      await expect(page.locator("#aq-toggle")).toHaveText("Show all");
      await expect(page.locator("#aq-peek")).toBeVisible();

      // Expand on mobile and verify zero horizontal overflow
      await page.locator("#aq-toggle").click();
      await expect(page.locator("#aq-rows")).toBeVisible();

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow).toBe(false);
    } finally {
      await harness.close();
    }
  });
});
