import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { mailItemCreateSchema, mailMetaUpdateSchema } from "../arsenal/src/mail/schema.ts";
import { createMailItem, updateMailMeta } from "../arsenal/src/mail/store.ts";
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

async function startIsolatedMailServer() {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-mail-"));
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
    dataRoot,
    baseUrl: `http://127.0.0.1:${server.port}`,
    close: async () => {
      await server.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test.describe("War Room Email sweep page", () => {
  test("renders KPIs, 5 tabs, CRUD, quick triage, confirmation joins, and zero CSP violations", async ({
    page,
  }) => {
    const harness = await startIsolatedMailServer();
    const externalRequests: string[] = [];
    const pageErrors: string[] = [];

    page.on("request", (req) => {
      const url = req.url();
      if (!LOCAL_URL.test(url) && !url.startsWith("data:")) {
        externalRequests.push(url);
      }
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener("securitypolicyviolation", (event) => {
        window.__cspViolations?.push(`${event.violatedDirective}:${event.blockedURI}`);
      });
    });

    try {
      // Seed fictional demo email sweep entries
      updateMailMeta(
        harness.wsDb.db,
        mailMetaUpdateSchema.parse({
          expectedVersion: 1,
          scannedAt: "2026-12-21",
          labels: { Action: 2, Replies: 1, Confirmations: 1, Recruiters: 1 },
          notes: "Morning inbox sweep",
        }),
      );

      createMailItem(
        harness.wsDb.db,
        mailItemCreateSchema.parse({
          kind: "action",
          who: "Northwind Grid",
          appNum: 1,
          eventDate: "2026-12-22",
          title: "Send two panel interview times",
          detail:
            "Recruiting coordinator asked for two 45-minute windows in Central time before Wednesday afternoon so the engineering panel can lock in the invite and share the architecture prompt ahead of the session.",
        }),
      );

      createMailItem(
        harness.wsDb.db,
        mailItemCreateSchema.parse({
          kind: "reply",
          who: "Redwood Field Tech",
          appNum: 2,
          eventDate: "2026-12-20",
          replyKind: "interview",
          title: "Hiring manager wants a 30-minute technical screen",
          detail: "Reply with availability.",
        }),
      );

      createMailItem(
        harness.wsDb.db,
        mailItemCreateSchema.parse({
          kind: "outreach",
          who: "Jordan Lee",
          firm: "Beacon Talent",
          role: "Senior Platform Engineer",
          channel: "Email",
          eventDate: "2026-12-19",
          outreachState: "awaiting_you",
        }),
      );

      createMailItem(
        harness.wsDb.db,
        mailItemCreateSchema.parse({
          kind: "gig",
          who: "Mercor",
          title: "Weekly evaluation batch ready for review.",
          eventDate: "2026-12-21",
        }),
      );

      await page.goto(`${harness.baseUrl}/#mail`);
      await expect(page.getByRole("heading", { level: 1, name: "Email Sweep" })).toBeVisible();
      // Live parity checks: Outfit numerals, sentence-case headers, flat inactive tabs, neutral KPI borders.
      const kpiFont = await page
        .locator(".mail-kpi-value")
        .first()
        .evaluate((el) => getComputedStyle(el).fontFamily);
      expect(kpiFont).toContain("Outfit");
      await expect(page.locator(".mail-table thead th").first()).toHaveCSS(
        "text-transform",
        "none",
      );
      await expect(page.locator('.mail-tab[aria-pressed="false"]').first()).toHaveCSS(
        "border-top-color",
        "rgba(0, 0, 0, 0)",
      );
      await expect(page.locator(".mail-kpi")).toHaveCount(4);
      await expect(page.locator(".mail-tab")).toHaveCount(5);

      // Action item visible with expandable Show more toggle
      await expect(page.locator(".mail-table")).toContainText("Northwind Grid");
      const showMore = page.getByRole("button", { name: "Show more" });
      await expect(showMore).toBeVisible();
      await showMore.click();
      await expect(page.getByRole("button", { name: "Show less" })).toHaveAttribute(
        "aria-expanded",
        "true",
      );

      // Quick triage: mark action Done, verify focus moves cleanly to search input (not lost to body), then reveal with Show done
      const doneBtn = page.getByRole("button", { name: "Done", exact: true });
      await doneBtn.focus();
      await doneBtn.click();
      await expect(page.locator(".mail-empty")).toContainText("Nothing is waiting on you");
      await expect(page.locator(".mail-search")).toBeFocused();
      await page.getByLabel("Show done").check();
      await expect(page.getByRole("button", { name: "Reopen" })).toBeVisible();

      // Replies tab
      await page.locator('.mail-tab[data-mail-tab="replies"]').click();
      await expect(page).toHaveURL(/\/#mail\/replies$/);
      await expect(page.locator(".mail-table")).toContainText("Redwood Field Tech");

      // Confirmations tab joined against live demo applications + focus preserved after Mark found
      await page.locator('.mail-tab[data-mail-tab="confirm"]').click();
      await expect(page).toHaveURL(/\/#mail\/confirm$/);
      const markFound = page.getByRole("button", { name: "Mark found" }).first();
      await expect(markFound).toBeVisible();
      const focusKey = await markFound.getAttribute("data-focus-key");
      const appNum = focusKey?.split(":")[1] ?? "";
      await markFound.focus();
      await markFound.click();
      await expect(page.locator(".mail-chip", { hasText: "Found" }).first()).toBeVisible();
      await expect(page.locator(`[data-focus-key="confirm-gap:${appNum}"]`)).toBeFocused();

      // Recruiters tab + quick triage
      await page.locator('.mail-tab[data-mail-tab="outreach"]').click();
      await expect(page).toHaveURL(/\/#mail\/outreach$/);
      await expect(page.locator(".mail-table")).toContainText("Jordan Lee");
      await page.getByRole("button", { name: "Mark replied" }).click();
      await expect(page.locator(".mail-chip", { hasText: "You replied" })).toBeVisible();

      // Gig platforms tab
      await page.locator('.mail-tab[data-mail-tab="gig"]').click();
      await expect(page).toHaveURL(/\/#mail\/gig$/);
      await expect(page.locator(".mail-table")).toContainText("Mercor");

      // Add new action item via modal
      await page.getByRole("button", { name: "+ Add item" }).click();
      await page.locator("#mail-f-kind").selectOption("action");
      await page.locator("#mail-f-who").fill("Harborline Logistics");
      await page.locator("#mail-f-title").fill("Send portfolio link");
      await page.getByRole("button", { name: "Add item", exact: true }).click();
      await expect(page.locator(".mail-table")).toContainText("Harborline Logistics");

      // Edit the newly added action item
      await page.locator(".mail-table").getByRole("button", { name: "Edit" }).first().click();
      await page.locator("#mail-f-title").fill("Send updated portfolio link");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page.locator(".mail-table")).toContainText("Send updated portfolio link");

      // Delete the newly added action item
      await page.getByRole("button", { name: "Delete" }).first().click();
      await page.locator("dialog[open]").getByRole("button", { name: "Delete" }).click();
      await expect(page.locator(".mail-table")).not.toContainText("Send updated portfolio link");
      const activeAfterDelete = await page.evaluate(() => document.activeElement?.tagName ?? "");
      expect(activeAfterDelete).not.toBe("BODY");

      // Confirmations tab renders Delete next to Edit for logged confirmation items
      await page.locator('.mail-tab[data-mail-tab="confirm"]').click();
      const confirmDeleteBtn = page
        .locator(".mail-table tbody tr.mail-row")
        .getByRole("button", { name: "Delete" })
        .first();
      await expect(confirmDeleteBtn).toBeVisible();
      await confirmDeleteBtn.click();
      await page.locator("dialog[open]").getByRole("button", { name: "Delete" }).click();
      await expect(confirmDeleteBtn).toHaveCount(0);
      const activeAfterConfirmDelete = await page.evaluate(
        () => document.activeElement?.tagName ?? "",
      );
      expect(activeAfterConfirmDelete).not.toBe("BODY");
      await page.locator('.mail-tab[data-mail-tab="action"]').click();

      // Log sweep modal updates footer labels
      await page.getByRole("button", { name: "Log sweep" }).click();
      await page.locator("#mail-m-labels").fill("Action: 1, Replies: 1, Confirmations: 2");
      await page.getByRole("button", { name: "Save sweep" }).click();
      await expect(page.locator(".mail-foot")).toContainText(
        "Mailbox labels as of the last sweep: Action 1 · Replies 1 · Confirmations 2.",
      );

      // Search filters rows cleanly
      await page.locator(".mail-search").fill("Northwind");
      await expect(page.locator(".mail-table tbody tr.mail-row")).toHaveCount(1);

      expect(externalRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
      const csp = await page.evaluate(() => window.__cspViolations ?? []);
      expect(csp).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test("stacks table rows cleanly at mobile 390x844 with zero horizontal overflow", async ({
    page,
  }) => {
    const harness = await startIsolatedMailServer();
    try {
      createMailItem(
        harness.wsDb.db,
        mailItemCreateSchema.parse({
          kind: "action",
          who: "Northwind Grid",
          eventDate: "2026-12-22",
          title: "Confirm panel interview time",
          detail:
            "Two slots in Central time: https://portal.example.com/very-long-unbroken-scheduling-token-1234567890abcdef1234567890abcdef",
        }),
      );

      createMailItem(
        harness.wsDb.db,
        mailItemCreateSchema.parse({
          kind: "action",
          who: "Summit Ridge Systems",
          eventDate: null,
          title: "Review technical assessment scope",
          detail:
            "Long scope summary for the take-home exercise covering SQLite migrations, local-first HTTP boundary checks, responsive table layout, and keyboard accessibility across desktop and mobile viewports with zero external dependencies.",
        }),
      );

      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${harness.baseUrl}/#mail`);
      await expect(page.locator(".mail-table tbody tr.mail-row")).toHaveCount(2);
      const showMoreBtn = page.getByRole("button", { name: "Show more" });
      await expect(showMoreBtn).toBeVisible();
      await showMoreBtn.click();
      await expect(page.getByRole("button", { name: "Show less" })).toBeVisible();
      await page.getByRole("button", { name: "Show less" }).click();
      await expect(page.getByRole("button", { name: "Show more" })).toBeVisible();

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow).toBe(false);
    } finally {
      await harness.close();
    }
  });

  test("warns about capped mailbox labels, shows confirmations on duplicate tracker numbers, and keeps focus near a deleted row", async ({
    page,
  }) => {
    const harness = await startIsolatedMailServer();
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(harness.baseUrl + "/#mail", { waitUntil: "networkidle" });
      await expect(page.getByRole("button", { name: "Log sweep" })).toBeVisible();

      // Log sweep: 21 labels and a 61 character name are refused with a clear message.
      await page.getByRole("button", { name: "Log sweep" }).click();
      const labels = page.locator("#mail-m-labels");
      const many = Array.from({ length: 21 }, (_, i) => "Label " + String(i) + ": 1").join(", ");
      await labels.fill(many);
      await page.getByRole("button", { name: "Save sweep" }).click();
      await expect(page.locator("dialog[open] .mail-form-error")).toHaveText(
        "Use 20 mailbox labels or fewer (you entered 21).",
      );
      await expect(page.locator("dialog[open]")).toBeVisible();
      await labels.fill("x".repeat(61) + ": 2");
      await page.getByRole("button", { name: "Save sweep" }).click();
      await expect(page.locator("dialog[open] .mail-form-error")).toContainText(
        "60 characters or fewer",
      );
      // The server rejects the same input instead of silently dropping labels.
      const rejected = await page.evaluate(async () => {
        const res = await fetch("/api/mail/meta", {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-Dashboard": "1" },
          body: JSON.stringify({
            expectedVersion: 1,
            labels: Object.fromEntries(Array.from({ length: 21 }, (_, i) => ["L" + String(i), 1])),
          }),
        });
        return { status: res.status, text: await res.text() };
      });
      expect(rejected.status).toBe(400);
      expect(rejected.text).toContain("20 mailbox labels or fewer");
      await labels.fill("Action: 3, Replies: 4");
      await page.getByRole("button", { name: "Save sweep" }).click();
      await expect(page.locator(".mail-foot")).toContainText("Action 3");

      // A label literally named __proto__ is refused instead of silently dropped.
      await page.goto(harness.baseUrl + "/#mail", { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "Log sweep" }).click();
      const twentyLabels = Array.from({ length: 20 }, (_, i) => "Label " + String(i) + ": 1").join(
        ", ",
      );
      await page.locator("#mail-m-labels").fill(twentyLabels + ", __proto__: 1");
      await page.getByRole("button", { name: "Save sweep" }).click();
      await expect(page.locator("dialog[open] .mail-form-error")).toHaveText(
        "That mailbox label name is not allowed.",
      );
      await page.locator("dialog[open]").getByRole("button", { name: "Cancel" }).click();

      // A confirmation saved for a tracker number shared by two applications stays visible.
      appendFileSync(
        join(harness.dataRoot, "data", "applications.md"),
        "| 1 | 2026-11-04 | Summit Ridge Systems | Direct | Platform Engineer | 4.0/5 | Applied | no | - | Fictional duplicate tracker number. |\n",
      );
      syncApplications(harness.wsDb.db, { dataRoot: harness.dataRoot, engineDir, env: {} });
      createMailItem(
        harness.wsDb.db,
        mailItemCreateSchema.parse({
          kind: "confirmation",
          appNum: 1,
          confirmState: "ok",
          eventDate: "2026-12-20",
          who: "jobs@example.com",
          detail: "Confirmation received",
        }),
      );
      await page.goto(harness.baseUrl + "/#mail/confirm", { waitUntil: "networkidle" });
      await page.reload({ waitUntil: "networkidle" });
      const rowsForOne = page
        .locator(".mail-table tbody tr.mail-row")
        .filter({ has: page.locator("td:first-child", { hasText: /^1$/ }) });
      await expect(rowsForOne).toHaveCount(2);
      await expect(rowsForOne.filter({ hasText: "Confirmation received" })).toHaveCount(2);
      await expect(rowsForOne.getByRole("button", { name: "Edit" })).toHaveCount(2);
      await expect(rowsForOne.getByRole("button", { name: "Delete" })).toHaveCount(2);
      await expect(rowsForOne.getByRole("button", { name: "Mark gap" })).toHaveCount(0);
      // The Confirmed by email KPI counts the saved confirmation shown on both rows.
      await expect(
        page.getByText("Confirmed by email").locator("xpath=..").locator("p").first(),
      ).toHaveText("2/4");

      // Deleting a row deep in a long list keeps focus on a neighboring row.
      for (let i = 0; i < 30; i += 1) {
        createMailItem(
          harness.wsDb.db,
          mailItemCreateSchema.parse({
            kind: "action",
            who: "Northwind Grid",
            title: "Demo follow up " + String(i),
            eventDate: "2026-12-22",
          }),
        );
      }
      await page.goto(harness.baseUrl + "/#mail/action", { waitUntil: "networkidle" });
      await page.reload({ waitUntil: "networkidle" });
      const deleteButtons = page.locator('.mail-table [data-focus-key^="del:"]');
      await expect.poll(() => deleteButtons.count()).toBeGreaterThan(25);
      const deep = deleteButtons.nth(24);
      await deep.scrollIntoViewIfNeeded();
      const deepKey = await deep.getAttribute("data-focus-key");
      const scrollBefore = await page.evaluate(() => window.scrollY);
      expect(scrollBefore).toBeGreaterThan(300);
      await deep.click();
      await page.locator("dialog[open]").getByRole("button", { name: "Delete" }).click();
      await expect(page.locator('[data-focus-key="' + String(deepKey) + '"]')).toHaveCount(0);
      await expect
        .poll(() =>
          page.evaluate(() => document.activeElement?.getAttribute("data-focus-key") ?? ""),
        )
        .toMatch(/^del:/);
      const scrollAfter = await page.evaluate(() => window.scrollY);
      expect(Math.abs(scrollAfter - scrollBefore)).toBeLessThan(200);
      const focusVisible = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= window.innerHeight;
      });
      expect(focusVisible).toBe(true);
    } finally {
      await harness.close();
    }
  });
});
