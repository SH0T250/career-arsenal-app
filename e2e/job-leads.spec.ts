import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { leadCreateSchema } from "../arsenal/src/leads/schema.ts";
import { createLead } from "../arsenal/src/leads/store.ts";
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

async function startIsolatedLeadsServer() {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-leads-"));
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

test("navigates to Job leads, adds, triages, filters, configures region, and deletes leads with zero CSP violations", async ({
  page,
}) => {
  const srv = await startIsolatedLeadsServer();
  const requests: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("request", (req) => requests.push(req.url()));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  try {
    createLead(
      srv.db,
      leadCreateSchema.parse({
        kind: "linkedin_message",
        company: "Cascadia Cloud",
        role: "Implementation Lead",
        senderName: "Jordan Lee",
        messagePreview: "Hi! Would love to share a remote Implementation Lead role.",
        unread: true,
        inmail: true,
        postedDate: "2026-12-20",
      }),
    );
    createLead(
      srv.db,
      leadCreateSchema.parse({
        kind: "onsite",
        company: "Front Range Energy",
        role: "Field Operations PM",
        location: "Denver, CO",
        region: "Colorado",
        source: "Company site",
        postedDate: "2026-12-19",
      }),
    );
    createLead(
      srv.db,
      leadCreateSchema.parse({
        kind: "onsite",
        company: "Emerald Harbor",
        role: "Delivery Manager",
        location: "Seattle, WA",
        region: "Washington",
        source: "Indeed",
        postedDate: "2026-12-18",
      }),
    );

    await page.goto(srv.url);
    await page.locator('.rail-link[data-page="leads"]').click();
    await expect(page).toHaveURL(/#leads$/);
    await expect(page.getByRole("heading", { level: 1, name: "Job Leads" })).toBeVisible();

    // Add a new posting through the modal
    await page.getByRole("button", { name: "Add lead" }).click();
    const dialog = page.locator("dialog.ld-dialog");
    await expect(dialog).toBeVisible();

    // LinkedIn-only and On-site-only fields must be hidden for Posting kind.
    await expect(dialog.getByLabel("Sender name")).toBeHidden();
    await expect(dialog.getByLabel("Message preview")).toBeHidden();
    await expect(dialog.getByLabel("Region tag (for on-site)")).toBeHidden();

    // Dragging from backdrop into dialog must NOT dismiss the dialog.
    const box = await dialog.boundingBox();
    if (box) {
      await page.mouse.move(5, 5);
      await page.mouse.down();
      await page.mouse.move(box.x + 40, box.y + 40);
      await page.mouse.up();
      await expect(dialog).toBeVisible();
    }

    await dialog.getByLabel("Company *").fill("Northwind Grid");
    await dialog.getByLabel("Role *").fill("Senior Implementation Manager");
    await dialog.getByLabel("Location").fill("Remote (US)");
    await dialog.getByLabel("Source").fill("Company site");
    await dialog.getByLabel("Link (HTTPS only)").fill("https://northwind.example/jobs/101");
    await dialog.getByRole("button", { name: "Add lead" }).click();

    await expect(dialog).toBeHidden();
    const postingCard = page.locator(".ld-card", { hasText: "Northwind Grid" });
    await expect(postingCard).toBeVisible();

    // Quick triage: Save
    await postingCard.getByRole("button", { name: "Save" }).click();
    await expect(postingCard.locator(".ld-status-saved")).toBeVisible();

    // Keyboard tab navigation (ArrowRight) moves from Postings to LinkedIn messages and keeps focus on the active tab.
    const postingsTab = page.getByRole("tab", { name: /^Postings/ });
    await postingsTab.focus();
    await page.keyboard.press("ArrowRight");
    await expect(page).toHaveURL(/#leads\/messages$/);
    await expect(page.getByRole("tab", { name: /LinkedIn messages/ })).toBeFocused();
    await expect(page.getByText("Stored locally in SQLite.")).toBeVisible();
    const msgCard = page.locator(".ld-card", { hasText: "Cascadia Cloud" });
    await expect(msgCard).toBeVisible();
    await msgCard.getByRole("button", { name: "Mark read" }).click();
    await expect(msgCard.getByRole("button", { name: "Mark unread" })).toBeVisible();

    // Switch to On-site tab and configure region to Colorado
    await page.getByRole("tab", { name: /^On-site/ }).click();
    await expect(page).toHaveURL(/#leads\/onsite$/);
    await expect(page.locator(".ld-card")).toHaveCount(2);

    await page.getByRole("button", { name: "Edit region" }).click();
    const regDialog = page.locator("dialog.ld-dialog");
    await expect(regDialog).toBeVisible();
    await regDialog.getByLabel("Region label").fill("Colorado");
    await regDialog.getByLabel("Match terms (comma-separated)").fill("CO, Colorado, Denver");
    await regDialog.getByRole("button", { name: "Save region" }).click();
    await expect(regDialog).toBeHidden();

    await expect(page.getByRole("tab", { name: /On-site \(Colorado\)/ })).toBeVisible();
    await expect(page.locator(".ld-card")).toHaveCount(1);
    await expect(page.locator(".ld-card", { hasText: "Front Range Energy" })).toBeVisible();

    // Delete the Colorado on-site lead with inline two-step confirm
    const onsiteCard = page.locator(".ld-card", { hasText: "Front Range Energy" });
    await onsiteCard.getByRole("button", { name: "Delete" }).click();
    await onsiteCard.getByRole("button", { name: "Confirm delete" }).click();
    await expect(page.getByText("No on-site roles in this region")).toBeVisible();

    // Verify zero off-machine requests, console errors, page errors, and CSP violations
    expect(requests.every((u) => LOCAL_URL.test(u))).toBe(true);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("mobile 390px bottom dock and Job leads page render with zero horizontal overflow", async ({
  page,
}) => {
  const srv = await startIsolatedLeadsServer();
  try {
    createLead(
      srv.db,
      leadCreateSchema.parse({
        kind: "posting",
        company: "Northwind Grid",
        role: "Implementation Manager",
        location: "Remote (US)",
        lane: "career_track",
        remoteOk: true,
      }),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${srv.url}/#leads`);
    await expect(page.getByRole("heading", { level: 1, name: "Job Leads" })).toBeVisible();
    await expect(page.locator(".rail-link")).toHaveCount(10);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("keeps keyboard focus on lead controls and filter chips across a Refresh redraw", async ({
  page,
}) => {
  const srv = await startIsolatedLeadsServer();
  try {
    createLead(
      srv.db,
      leadCreateSchema.parse({
        kind: "posting",
        company: "Northwind Grid",
        role: "Implementation Manager",
        location: "Remote (US)",
        lane: "career_track",
        remoteOk: true,
      }),
    );
    await page.goto(`${srv.url}/#leads`);
    const card = page.locator(".ld-card", { hasText: "Northwind Grid" });
    await expect(card).toBeVisible();

    // Marks the focused control before Refresh. The redraw replaces every node, so the mark is
    // gone only after the rebuild, which proves the redraw finished before focus is checked.
    const refreshAndWait = async () => {
      await page.evaluate(() => {
        document.activeElement?.setAttribute("data-before-refresh", "1");
      });
      const done = page.waitForResponse((res) => res.url().endsWith("/api/leads"));
      await page.locator("#refresh-button").evaluate((btn) => (btn as HTMLButtonElement).click());
      await done;
      await expect(page.locator("[data-before-refresh]")).toHaveCount(0);
    };

    for (const name of ["Remote only", "Show dismissed"]) {
      const chip = page.getByRole("button", { name, exact: true });
      await chip.focus();
      await refreshAndWait();
      await expect(page.getByRole("button", { name, exact: true })).toBeFocused();
    }

    await card.getByRole("button", { name: "Delete", exact: true }).focus();
    await refreshAndWait();
    await expect(card.getByRole("button", { name: "Delete", exact: true })).toBeFocused();

    // Inline Delete moves focus to Confirm delete, and Cancel returns it to Delete.
    await page.keyboard.press("Enter");
    await expect(card.getByRole("button", { name: "Confirm delete" })).toBeFocused();
    await card.getByRole("button", { name: "Cancel" }).focus();
    await page.keyboard.press("Enter");
    await expect(card.getByRole("button", { name: "Delete", exact: true })).toBeFocused();
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
  } finally {
    await srv.close();
  }
});
