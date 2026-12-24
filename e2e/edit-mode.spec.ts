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

const repoRoot = repoRootFromImport(import.meta.url);
const staticDir = join(repoRoot, "arsenal", "public");
const engineDir = join(repoRoot, "engine");
const demoDir = join(repoRoot, "demo");

async function startDemoEditServer() {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-edit-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });
  cpSync(join(demoDir, "data"), join(dataRoot, "data"), { recursive: true });
  cpSync(join(demoDir, "reports"), join(dataRoot, "reports"), { recursive: true });

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  const liveHub = createLiveHub();
  syncApplications(wsDb.db, { dataRoot, engineDir });

  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      actionQueue: { db: wsDb.db, liveHub },
      applications: {
        db: wsDb.db,
        workspace: { dataRoot, engineDir, liveHub },
      },
      tools: {
        db: wsDb.db,
        dataRoot,
        repoRoot,
        engineDir,
        liveHub,
      },
      edit: {
        dataRoot,
        engineDir,
        liveHub,
      },
      getStatus: () => ({
        ok: true,
        live: !liveHub.closed,
        dbReady: wsDb.db.isOpen,
        watchedCount: 1,
        lastChangeAt: liveHub.lastChangeAt,
      }),
    }),
  });

  return {
    url: server.url,
    close: async () => {
      liveHub.close();
      await server.close();
      wsDb.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test.describe("Edit mode drawer (PR 20)", () => {
  test("desktop drawer open/close, keyboard resize, Panels/Tools/Job row/Undo, XSS safety, and zero CSP violations", async ({
    page,
  }) => {
    const srv = await startDemoEditServer();
    try {
      const errors: string[] = [];
      page.on("pageerror", (err) => errors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") errors.push(msg.text());
      });

      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(`${srv.url}/#overview`);
      await expect(page.getByTestId("overview-attention")).toBeVisible();

      // Open drawer via topbar Edit button
      const toggle = page.getByTestId("edit-mode-toggle");
      await expect(toggle).toBeVisible();
      await expect(toggle).toHaveAttribute("aria-pressed", "false");
      await toggle.click();

      const drawer = page.getByTestId("edit-drawer");
      await expect(drawer).toBeVisible();
      await expect(toggle).toHaveAttribute("aria-pressed", "true");
      await expect(toggle).toContainText("Done");

      // Keyboard resize handle changes data-ed-w without inline style attributes
      const handle = page.getByTestId("edit-resize-handle");
      await handle.focus();
      await page.keyboard.press("ArrowRight");
      await expect(page.locator("html")).toHaveAttribute("data-ed-w", "460");
      await page.keyboard.press("Home");
      await expect(page.locator("html")).toHaveAttribute("data-ed-w", "440");
      const htmlStyle = await page.locator("html").getAttribute("style");
      expect(htmlStyle).toBeNull();

      // Panels tab: rename Needs attention and verify live Overview reflects it
      const titleForm = page.locator('form[data-ed-ptitle="attention"]');
      await titleForm.locator('input[name="title"]').fill("Priority queue");
      await titleForm.getByRole("button", { name: "Rename" }).click();
      await expect(page.getByTestId("edit-notice")).toContainText("Priority queue");
      await expect(page.locator('[data-ed-title-for="attention"]')).toHaveText("Priority queue");

      // XSS payload with < > is refused cleanly
      await titleForm.locator('input[name="title"]').fill("<img src=x onerror=alert(1)>");
      await titleForm.getByRole("button", { name: "Rename" }).click();
      await expect(page.getByTestId("edit-notice")).toContainText("cannot contain");

      // Undo restores default title
      await page.getByTestId("edit-undo-button").click();
      await expect(page.locator('[data-ed-title-for="attention"]')).toHaveText("Needs attention");

      // Tools tab: save note and verify #tools integration
      await page.getByTestId("edit-tab-tools").click();
      const nodeForm = page.locator('form[data-ed-tool="node"]');
      await expect(nodeForm).toBeVisible();
      await nodeForm.locator('textarea[name="note"]').fill("Local runtime verified");
      await nodeForm.getByRole("button", { name: "Save note" }).click();
      await expect(page.getByTestId("edit-notice")).toContainText('Updated note on tool "node"');

      // Undo tool note
      await page.getByTestId("edit-undo-button").click();
      await expect(page.getByTestId("edit-notice")).toContainText("Undid:");

      // Job row tab: pick first application and save + undo follow-up date
      await page.getByTestId("edit-tab-row").click();
      const pickSelect = page.locator('form[data-ed-pick-app] select[name="appId"]');
      await expect(pickSelect.locator("option")).not.toHaveCount(1);
      const firstVal = await pickSelect.locator("option").nth(1).getAttribute("value");
      expect(firstVal).toBeTruthy();
      await pickSelect.selectOption(firstVal!);
      await page.locator('form[data-ed-pick-app] button[type="submit"]').click();
      // Save notes through Job row form (PATCH /api/applications/detail with expectedRevision)
      const appForm = page.locator(`form[data-ed-app-save="${firstVal}"]`);
      await expect(appForm).toBeVisible();
      await appForm.locator('textarea[name="notes"]').fill("Drawer notes verified");
      await appForm.getByRole("button", { name: "Save status and notes" }).click();
      await expect(page.getByTestId("edit-notice")).toContainText("Saved.");

      // Verify notes persisted on disk via detail API
      const detailCheck = await page.request.get(
        `${srv.url}/api/applications/detail?id=${encodeURIComponent(firstVal!)}`,
      );
      expect(detailCheck.status()).toBe(200);
      const detailJson = (await detailCheck.json()) as { item: { notes: string } };
      expect(detailJson.item.notes).toContain("Drawer notes verified");

      const fuForm = page.locator(`form[data-ed-followup="${firstVal}"]`);
      await expect(fuForm).toBeVisible();
      await fuForm.locator('input[name="date"]').fill("2026-12-30");
      await fuForm.getByRole("button", { name: "Save date" }).click();
      await expect(page.getByTestId("edit-notice")).toContainText("2026-12-30");

      // Undo follow-up date
      await page.getByTestId("edit-undo-button").click();
      await expect(page.getByTestId("edit-notice")).toContainText("Undid:");

      // Recent edits tab shows history items
      await page.getByTestId("edit-tab-history").click();
      await expect(page.getByTestId("edit-history-list")).toBeVisible();

      // Escape closes drawer and returns focus to toggle button
      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();
      await expect(toggle).toHaveAttribute("aria-pressed", "false");

      expect(errors).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  test("mobile 390px viewport opens drawer cleanly with zero horizontal overflow", async ({
    page,
  }) => {
    const srv = await startDemoEditServer();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${srv.url}/#overview`);
      await page.getByTestId("edit-mode-toggle").click();
      await expect(page.getByTestId("edit-drawer")).toBeVisible();

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow).toBe(false);

      await page.getByTestId("edit-done-button").click();
      await expect(page.getByTestId("edit-drawer")).toBeHidden();
    } finally {
      await srv.close();
    }
  });
});
