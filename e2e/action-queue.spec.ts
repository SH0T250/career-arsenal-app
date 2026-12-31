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
  test("keeps + Add reachable on a fresh empty database and creates the first item from the UI", async ({
    page,
  }) => {
    const harness = await startIsolatedActionQueueServer();
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${harness.baseUrl}/#overview`, { waitUntil: "networkidle" });

      await expect(page.locator("#action-queue")).toBeVisible();
      await expect(page.locator("#aq-count")).toHaveText("0");
      await expect(page.locator("#aq-rows")).toContainText("Nothing open. Nice.");

      await page.locator("#aq-add-toggle").click();
      await page.locator("#aq-in-title").fill("First unblocked item");
      await page.locator("#aq-in-detail").fill("Created straight from an empty database.");
      await page.locator('#aq-add-form button[type="submit"]').click();

      await expect(page.locator("#aq-count")).toHaveText("1");
      await expect(page.locator("#aq-rows")).toContainText("First unblocked item");
      // Focus returns to + Add after form submission
      await expect(page.locator("#aq-add-toggle")).toBeFocused();
    } finally {
      await harness.close();
    }
  });

  test("renders expanded on War Room desktop, preserves keyboard focus, collapses on other pages, and supports Show more, Check off, Restore, and mail-sweep auto-close with zero CSP violations", async ({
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
          "Review the public demo portfolio URL and confirm the summary text matches the latest build before sharing it with any external recruiter or hiring manager during active outreach this week.",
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

      // Long detail (> 160 chars) toggles in place and preserves keyboard focus
      const moreBtn = page.locator(".aq-more-btn").first();
      await expect(moreBtn).toHaveText("Show more");
      await moreBtn.focus();
      await page.keyboard.press("Enter");
      await expect(moreBtn).toHaveText("Show less");
      await expect(moreBtn).toBeFocused();

      // Focus on Check off survives a live refresh
      const firstCheck = page.locator("[data-aq-done]").first();
      await firstCheck.focus();
      await page.locator("#refresh-button").dispatchEvent("click");
      await expect(firstCheck).toBeFocused();

      // Navigating to another page collapses the strip to one-line peek by default
      await page.locator('a[data-page="mail"]').click();
      await expect(page.locator("#aq-toggle")).toHaveText("Show all");
      await expect(page.locator("#aq-peek")).toBeVisible();
      await expect(page.locator("#aq-peek")).toContainText("Confirm demo portfolio link");

      // Clicking Show all expands it on the secondary page
      await page.locator("#aq-toggle").click();
      await expect(page.locator("#aq-rows")).toBeVisible();

      // Check off moves item to Completed (never deletes) and moves focus to the next remaining item
      await page.locator("[data-aq-done]").first().focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("#aq-count")).toHaveText("1");
      await expect(page.locator("#aq-done")).toBeVisible();
      await expect(page.locator("#aq-done summary")).toHaveText("Completed (1)");
      await expect(page.locator("[data-aq-done]").first()).toBeFocused();

      // Open Completed and Restore via keyboard, keeping focus inside the strip
      await page.locator("#aq-done summary").click();
      await page.locator("[data-aq-restore]").first().focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("#aq-count")).toHaveText("2");
      await expect(page.locator("#aq-toggle")).toBeFocused();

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
      await expect(page.locator("#aq-count")).toHaveText("1");

      expect(externalRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
      const csp = await page.evaluate(() => window.__cspViolations ?? []);
      expect(csp).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test("collapses by default on mobile 390x844 and never clips Check off with a long Added by label", async ({
    page,
  }) => {
    const harness = await startIsolatedActionQueueServer();
    createActionQueueItem(
      harness.wsDb.db,
      actionQueueCreateSchema.parse({
        title: "Review demo job leads filters and verify remote-only defaults across profiles",
        detail: "Confirm remote-only filter defaults.",
        addedDate: "2026-12-18",
        by: "Operations Automation Coordinator Team 4",
        link: "#leads",
      }),
    );

    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${harness.baseUrl}/#overview`, { waitUntil: "networkidle" });

      await expect(page.locator("#action-queue")).toBeVisible();
      await expect(page.locator("#aq-toggle")).toHaveText("Show all");
      await expect(page.locator("#aq-peek")).toBeVisible();
      await expect(page.locator("#aq-rows")).toBeHidden();

      // Expand on mobile and verify zero horizontal overflow AND Check off button fits inside card
      await page.locator("#aq-toggle").click();
      await expect(page.locator("#aq-rows")).toBeVisible();

      const layout = await page.evaluate(() => {
        const card = document.querySelector(".aq-card");
        const btn = document.querySelector("[data-aq-done]");
        if (!card || !btn) return null;
        const cardRect = card.getBoundingClientRect();
        const btnRect = btn.getBoundingClientRect();
        return {
          docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          btnInsideCard: btnRect.right <= cardRect.right + 1 && btnRect.left >= cardRect.left - 1,
          btnInsideViewport: btnRect.right <= window.innerWidth,
        };
      });
      expect(layout).toEqual({
        docOverflow: false,
        btnInsideCard: true,
        btnInsideViewport: true,
      });
    } finally {
      await harness.close();
    }
  });

  test("keeps focus on the list control the user moved to while a save or its reload finishes", async ({
    page,
  }) => {
    const harness = await startIsolatedActionQueueServer();
    const longDetail =
      "Review the public demo portfolio URL and confirm the summary text matches the latest build before sharing it with any external recruiter or hiring manager during active outreach this week.";
    for (const title of ["Confirm demo portfolio link", "Review demo portfolio summary"]) {
      createActionQueueItem(
        harness.wsDb.db,
        actionQueueCreateSchema.parse({
          title,
          detail: longDetail,
          addedDate: "2026-12-18",
          by: "Ops",
        }),
      );
    }

    type Gate = { promise: Promise<void>; release: () => void };
    const gate = (): Gate => {
      let release = (): void => {};
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    };
    let holdWrite: Gate | null = null;
    let holdReload: Gate | null = null;
    let failWrite = false;
    let writeSeen = false;
    let reloadSeen = false;

    await page.route("**/api/action-queue**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (
        request.method() === "POST" &&
        (path === "/api/action-queue/check" || path === "/api/action-queue")
      ) {
        writeSeen = true;
        if (holdWrite) await holdWrite.promise;
        if (failWrite) {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ ok: false, message: "Test failure." }),
          });
          return;
        }
      } else if (request.method() === "GET" && path === "/api/action-queue" && holdReload) {
        reloadSeen = true;
        await holdReload.promise;
      }
      await route.continue();
    });

    const focusedMore = () =>
      page.evaluate(() => document.activeElement?.getAttribute("data-aq-more") ?? null);

    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${harness.baseUrl}/#overview`, { waitUntil: "networkidle" });
      await expect(page.locator("#aq-count")).toHaveText("2");
      const moreButtons = page.locator("[data-aq-more]");
      await expect(moreButtons).toHaveCount(2);

      const moveToOtherMore = async () => {
        const target = moreButtons.last();
        const id = await target.getAttribute("data-aq-more");
        await target.focus();
        return id;
      };

      // Check off succeeds, then the user moves to Show more while the reload is still loading.
      holdWrite = gate();
      holdReload = gate();
      writeSeen = false;
      reloadSeen = false;
      await page.locator("[data-aq-done]").first().focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => writeSeen).toBe(true);
      holdWrite.release();
      await expect.poll(() => reloadSeen).toBe(true);
      let expected = await moveToOtherMore();
      holdReload.release();
      holdReload = null;
      await expect(page.locator("#aq-count")).toHaveText("1");
      await expect.poll(focusedMore).toBe(expected);

      // Restore fails after the user moved to Show more while the save was pending.
      await page.locator("#aq-done summary").click();
      holdWrite = gate();
      failWrite = true;
      writeSeen = false;
      await page.locator("[data-aq-restore]").first().focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => writeSeen).toBe(true);
      expected = await moveToOtherMore();
      holdWrite.release();
      await expect(page.locator("#aq-feedback")).toContainText("Not saved");
      await expect.poll(focusedMore).toBe(expected);
      failWrite = false;

      // Add succeeds, then the user moves to Show more while the reload is still loading.
      holdWrite = gate();
      holdReload = gate();
      writeSeen = false;
      reloadSeen = false;
      await page.locator("#aq-add-toggle").click();
      await page.locator("#aq-in-title").fill("Added while focus moves");
      await page.locator('#aq-add-form button[type="submit"]').click();
      await expect.poll(() => writeSeen).toBe(true);
      holdWrite.release();
      await expect.poll(() => reloadSeen).toBe(true);
      expected = await moveToOtherMore();
      holdReload.release();
      holdReload = null;
      await expect(page.locator("#aq-count")).toHaveText("2");
      await expect.poll(focusedMore).toBe(expected);
    } finally {
      holdWrite?.release();
      holdReload?.release();
      await harness.close();
    }
  });

  test("keeps focus steady through a live refresh during a save, a click on blank space, and focus inside a saving Add form", async ({
    page,
  }) => {
    const harness = await startIsolatedActionQueueServer();
    const longDetail =
      "Review the public demo portfolio URL and confirm the summary text matches the latest build before sharing it with any external recruiter or hiring manager during active outreach this week.";
    for (const title of ["Confirm demo portfolio link", "Review demo portfolio summary"]) {
      createActionQueueItem(
        harness.wsDb.db,
        actionQueueCreateSchema.parse({
          title,
          detail: longDetail,
          addedDate: "2026-12-18",
          by: "Ops",
        }),
      );
    }

    const writeGate: { release: (() => void) | null } = { release: null };
    let holdWrites = false;
    let writeSeen = false;
    await page.route("**/api/action-queue**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (
        holdWrites &&
        request.method() === "POST" &&
        (path === "/api/action-queue/check" || path === "/api/action-queue")
      ) {
        writeSeen = true;
        await new Promise<void>((resolve) => {
          writeGate.release = resolve;
        });
      }
      await route.continue();
    });

    const activeInfo = () =>
      page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return "body";
        return (
          el.getAttribute("data-aq-more") ??
          el.id ??
          el.getAttribute("data-aq-done") ??
          el.tagName.toLowerCase()
        );
      });
    const startHeldCheck = async () => {
      holdWrites = true;
      writeSeen = false;
      await page.locator("[data-aq-done]").first().focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => writeSeen).toBe(true);
    };
    const finishWrite = async () => {
      writeGate.release?.();
      writeGate.release = null;
      holdWrites = false;
      await expect(page.locator("[data-aq-done]").first()).toBeEnabled();
    };

    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${harness.baseUrl}/#overview`, { waitUntil: "networkidle" });
      await expect(page.locator("#aq-count")).toHaveText("2");
      const moreButtons = page.locator("[data-aq-more]");
      await expect(moreButtons).toHaveCount(2);

      // A live refresh while the save is still pending keeps focus on Show more.
      await startHeldCheck();
      const moreId = await moreButtons.last().getAttribute("data-aq-more");
      await moreButtons.last().focus();
      const refreshed = page.waitForResponse(
        (res) =>
          res.request().method() === "GET" && new URL(res.url()).pathname === "/api/action-queue",
      );
      await page.locator("#refresh-button").dispatchEvent("click");
      await refreshed;
      await page.waitForTimeout(150);
      expect(await activeInfo()).toBe(moreId);
      await finishWrite();
      await expect(page.locator("#aq-count")).toHaveText("1");
      expect(await activeInfo()).toBe(moreId);

      // Moving to a shell control and then clicking blank space leaves focus on the page.
      await page.locator("[data-aq-restore]").first().waitFor({ state: "attached" });
      await page.locator("#aq-done summary").click();
      holdWrites = true;
      writeSeen = false;
      await page.locator("[data-aq-restore]").first().focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => writeSeen).toBe(true);
      await page.locator("#refresh-button").focus();
      await page.mouse.click(1200, 880);
      expect(await activeInfo()).not.toMatch(/^[0-9a-f-]{8,}$/);
      const beforeFinish = await activeInfo();
      await finishWrite();
      await page.waitForTimeout(150);
      expect(await activeInfo()).toBe(beforeFinish);

      // Focus inside the Add form while it saves returns to + Add after the form closes.
      holdWrites = true;
      writeSeen = false;
      await page.locator("#aq-add-toggle").click();
      await page.locator("#aq-in-title").fill("Added with focus in the form");
      await page.locator('#aq-add-form button[type="submit"]').click();
      await expect.poll(() => writeSeen).toBe(true);
      await page.locator("#aq-in-title").focus();
      await finishWrite();
      await expect(page.locator("#aq-add-toggle")).toBeFocused();

      // After the user clears focus during a pending save, a later live refresh
      // must not pull focus back to the list control.
      await startHeldCheck();
      await moreButtons.last().focus();
      const refreshWhileFocused = () =>
        page.waitForResponse(
          (res) =>
            res.request().method() === "GET" && new URL(res.url()).pathname === "/api/action-queue",
        );
      let refreshDone = refreshWhileFocused();
      await page.locator("#refresh-button").dispatchEvent("click");
      await refreshDone;
      await page.waitForTimeout(150);
      await moreButtons.last().focus();
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      });
      expect(await activeInfo()).toBe("body");
      refreshDone = refreshWhileFocused();
      await page.locator("#refresh-button").dispatchEvent("click");
      await refreshDone;
      await page.waitForTimeout(150);
      expect(await activeInfo()).toBe("body");
      await finishWrite();
      await page.waitForTimeout(150);
      expect(await activeInfo()).toBe("body");

      // Leaving the Add form and coming back to it while it saves still returns focus to + Add.
      holdWrites = true;
      writeSeen = false;
      await page.locator("#aq-add-toggle").click();
      await page.locator("#aq-in-title").fill("Added after returning to the form");
      await page.locator('#aq-add-form button[type="submit"]').click();
      await expect.poll(() => writeSeen).toBe(true);
      await page.locator("#refresh-button").focus();
      await page.locator("#aq-in-title").focus();
      await finishWrite();
      await expect(page.locator("#aq-add-toggle")).toBeFocused();
    } finally {
      writeGate.release?.();
      await harness.close();
    }
  });

  test("keeps a failed Add error after Hide, leaves cleared focus alone, and moves focus to Show all when the strip collapses", async ({
    page,
  }) => {
    const harness = await startIsolatedActionQueueServer();
    const longDetail =
      "Review the public demo portfolio URL and confirm the summary text matches the latest build before sharing it with any external recruiter or hiring manager during active outreach this week.";
    for (const title of ["Confirm demo portfolio link", "Review demo portfolio summary"]) {
      createActionQueueItem(
        harness.wsDb.db,
        actionQueueCreateSchema.parse({
          title,
          detail: longDetail,
          addedDate: "2026-12-18",
          by: "Ops",
        }),
      );
    }

    const gate: { release: (() => void) | null } = { release: null };
    let holdWrites = false;
    let failWrites = false;
    let writeSeen = false;
    await page.route("**/api/action-queue**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (
        request.method() === "POST" &&
        (path === "/api/action-queue/check" || path === "/api/action-queue")
      ) {
        writeSeen = true;
        if (holdWrites) {
          await new Promise<void>((resolve) => {
            gate.release = resolve;
          });
        }
        if (failWrites) {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ ok: false, message: "Test failure." }),
          });
          return;
        }
      }
      await route.continue();
    });
    const release = async () => {
      gate.release?.();
      gate.release = null;
      holdWrites = false;
    };
    const activeInfo = () =>
      page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return "body";
        return el.id || el.getAttribute("data-aq-more") || el.tagName.toLowerCase();
      });
    const blurActive = () =>
      page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      });

    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(harness.baseUrl + "/#overview", { waitUntil: "networkidle" });
      await expect(page.locator("#aq-count")).toHaveText("2");

      // Narrowing below desktop width collapses the strip and moves list focus to Show all.
      await page.locator("[data-aq-done]").first().focus();
      await page.setViewportSize({ width: 800, height: 900 });
      await expect(page.locator("#aq-toggle")).toHaveText("Show all");
      await expect(page.locator("#aq-toggle")).toBeFocused();

      // Add, Refresh, read-only Title, blank space: a successful Add leaves focus cleared.
      holdWrites = true;
      writeSeen = false;
      await page.locator("#aq-add-toggle").click();
      await page.locator("#aq-in-title").fill("Added after clearing focus");
      await page.locator('#aq-add-form button[type="submit"]').click();
      await expect.poll(() => writeSeen).toBe(true);
      await page.locator("#refresh-button").focus();
      await page.locator("#aq-in-title").focus();
      await blurActive();
      expect(await activeInfo()).toBe("body");
      await release();
      await expect(page.locator("#aq-count")).toHaveText("3");
      await page.waitForTimeout(150);
      expect(await activeInfo()).toBe("body");

      // Blank space straight from the saving Add form also leaves focus cleared.
      holdWrites = true;
      writeSeen = false;
      await page.locator("#aq-add-toggle").click();
      await page.locator("#aq-in-title").fill("Added after blank space");
      await page.locator('#aq-add-form button[type="submit"]').click();
      await expect.poll(() => writeSeen).toBe(true);
      await page.locator("#aq-in-title").focus();
      await blurActive();
      await release();
      await expect(page.locator("#aq-count")).toHaveText("4");
      await page.waitForTimeout(150);
      expect(await activeInfo()).toBe("body");

      // Blank space after Restore fails leaves focus cleared too.
      await page.locator("[data-aq-done]").first().click();
      await expect(page.locator("#aq-done")).toBeVisible();
      await page.locator("#aq-done summary").click();
      holdWrites = true;
      failWrites = true;
      writeSeen = false;
      await page.locator("[data-aq-restore]").first().focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => writeSeen).toBe(true);
      await page.locator("#refresh-button").focus();
      await blurActive();
      await release();
      await expect(page.locator("#aq-feedback")).toContainText("Not saved");
      await page.waitForTimeout(150);
      expect(await activeInfo()).toBe("body");
      failWrites = false;

      // Check off with the Add form open: moving into the form and then to blank space
      // does not let a later refresh pull focus back to the old Show more anchor.
      const moreButtons = page.locator("[data-aq-more]");
      await moreButtons.first().click();
      await page.locator("#aq-add-toggle").click();
      await expect(page.locator("#aq-add-form")).toBeVisible();
      holdWrites = true;
      writeSeen = false;
      await page.locator("[data-aq-done]").first().focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => writeSeen).toBe(true);
      await moreButtons.last().focus();
      await expect(page.locator("#aq-add-form")).toBeVisible();
      await page.locator("#aq-in-title").focus();
      await blurActive();
      await release();
      await page.waitForTimeout(150);
      expect(await activeInfo()).toBe("body");
      const refreshed = page.waitForResponse(
        (res) =>
          res.request().method() === "GET" && new URL(res.url()).pathname === "/api/action-queue",
      );
      await page.locator("#refresh-button").dispatchEvent("click");
      await refreshed;
      await page.waitForTimeout(150);
      expect(await activeInfo()).toBe("body");
      await page.locator("#aq-add-toggle").click();

      // Add fails after Hide: the strip shows the error, and reopening + Add shows it with the draft.
      holdWrites = true;
      failWrites = true;
      writeSeen = false;
      await page.locator("#aq-add-toggle").click();
      await page.locator("#aq-in-title").fill("Draft kept after hidden failure");
      await page.locator('#aq-add-form button[type="submit"]').click();
      await expect.poll(() => writeSeen).toBe(true);
      await page.locator("#aq-toggle").click();
      await expect(page.locator("#aq-add-form")).toBeHidden();
      await release();
      await expect(page.locator("#aq-feedback")).toContainText("Not added: Test failure.");
      await expect(page.locator("#aq-feedback")).toBeVisible();
      failWrites = false;
      await page.locator("#aq-add-toggle").click();
      await expect(page.locator(".aq-form-error")).toBeVisible();
      await expect(page.locator(".aq-form-error")).toHaveText("Test failure.");
      await expect(page.locator("#aq-in-title")).toHaveValue("Draft kept after hidden failure");
      await expect(page.locator("#aq-feedback")).toBeHidden();
      await page.locator('#aq-add-form button[type="button"]', { hasText: "Cancel" }).click();

      // Collapsing below desktop width while the Completed summary has focus moves focus to Show all.
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.reload({ waitUntil: "networkidle" });
      await expect(page.locator("#aq-toggle")).toHaveText("Hide");
      await page.locator("[data-aq-done]").first().click();
      await expect(page.locator("#aq-done summary")).toBeVisible();
      await page.locator("#aq-done summary").focus();
      await page.setViewportSize({ width: 800, height: 900 });
      await expect(page.locator("#aq-toggle")).toHaveText("Show all");
      await expect(page.locator("#aq-toggle")).toBeFocused();
      await page.setViewportSize({ width: 1440, height: 900 });

      // Desktop long Added by label keeps Check off inside the card.
      await page.setViewportSize({ width: 1440, height: 900 });
      createActionQueueItem(
        harness.wsDb.db,
        actionQueueCreateSchema.parse({
          title: "Review demo filters",
          addedDate: "2026-12-18",
          by: "OperationsAutomationCoordinatorTeamFour",
        }),
      );
      await page.reload({ waitUntil: "networkidle" });
      await expect(page.locator("#aq-rows")).toBeVisible();
      const layout = await page.evaluate(() => {
        const chips = [...document.querySelectorAll(".aq-side")];
        return chips.every((side) => {
          const card = side.closest(".aq-card");
          const btn = side.querySelector("[data-aq-done]");
          if (!card || !btn) return true;
          const cardRect = card.getBoundingClientRect();
          const btnRect = btn.getBoundingClientRect();
          return btnRect.right <= cardRect.right + 1 && btnRect.left >= cardRect.left - 1;
        });
      });
      expect(layout).toBe(true);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow).toBe(false);
    } finally {
      gate.release?.();
      await harness.close();
    }
  });

  test("moves focus to Show all when the strip collapses while the Completed summary is focused and a save is pending", async ({
    page,
  }) => {
    const harness = await startIsolatedActionQueueServer();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      for (const title of ["First completed item", "Second completed item"]) {
        createActionQueueItem(
          harness.wsDb.db,
          actionQueueCreateSchema.parse({ title, addedDate: "2026-12-18", by: "Ops" }),
        );
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(harness.baseUrl + "/#overview", { waitUntil: "networkidle" });
      await expect(page.locator("#aq-count")).toHaveText("2");

      await page.locator("[data-aq-done]").first().click();
      await expect(page.locator("#aq-done summary")).toBeVisible();
      await expect(page.locator("#aq-count")).toHaveText("1");
      await page.reload({ waitUntil: "networkidle" });
      await expect(page.locator("#aq-count")).toHaveText("1");

      let seen: () => void = () => {};
      const started = new Promise<void>((resolve) => {
        seen = resolve;
      });
      await page.route("**/api/action-queue/check", async (route) => {
        seen();
        await held;
        await route.continue();
      });
      await page.locator("[data-aq-done]").first().click();
      await started;

      const summary = page.locator("#aq-done summary");
      await summary.focus();
      await expect(summary).toBeFocused();
      await page.setViewportSize({ width: 800, height: 900 });
      const toggle = page.locator("#aq-toggle");
      await expect(toggle).toHaveText("Show all");
      await expect(toggle).toBeFocused();

      const saved = page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/api/action-queue/check",
      );
      release();
      await saved;
      await expect(page.locator("#aq-count")).toHaveText("0");
      await expect(toggle).toBeFocused();

      // A later refresh keeps focus on Show all.
      const refreshed = page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/api/action-queue" && r.request().method() === "GET",
      );
      await page.locator("#refresh-button").dispatchEvent("click");
      await (await refreshed).finished();
      await expect(toggle).toBeFocused();
    } finally {
      release();
      await harness.close();
    }
  });
});
