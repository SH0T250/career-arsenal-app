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

      // The rename is saved to the workspace, then Undo restores the default title.
      const readLayout = async () =>
        (await (await page.request.get(`${srv.url}/api/edit/state`)).json()) as {
          layout: { panels: Record<string, { title?: string; hidden?: boolean }> };
          followups: Record<string, string>;
        };
      expect((await readLayout()).layout.panels.attention?.title).toBe("Priority queue");
      await page.getByTestId("edit-undo-button").click();
      await expect(page.locator('[data-ed-title-for="attention"]')).toHaveText("Needs attention");
      await expect
        .poll(async () => (await readLayout()).layout.panels.attention?.title)
        .toBeUndefined();

      // Tools tab: save note and verify #tools integration
      await page.getByTestId("edit-tab-tools").click();
      const nodeForm = page.locator('form[data-ed-tool="node"]');
      await expect(nodeForm).toBeVisible();
      await nodeForm.locator('textarea[name="note"]').fill("Local runtime verified");
      await nodeForm.getByRole("button", { name: "Save note" }).click();
      await expect(page.getByTestId("edit-notice")).toContainText('Updated note on tool "node"');
      const readToolNote = async () => {
        const tools = (await (await page.request.get(`${srv.url}/api/tools`)).json()) as {
          tools: Array<{ id: string; note: string }>;
        };
        return tools.tools.find((t) => t.id === "node")?.note ?? "";
      };
      await expect.poll(readToolNote).toBe("Local runtime verified");

      // Undo tool note
      await page.getByTestId("edit-undo-button").click();
      await expect(page.getByTestId("edit-notice")).toContainText("Undid:");
      await expect.poll(readToolNote).toBe("");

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
      await expect.poll(async () => (await readLayout()).followups[firstVal!]).toBe("2026-12-30");

      // Undo follow-up date
      await page.getByTestId("edit-undo-button").click();
      await expect(page.getByTestId("edit-notice")).toContainText("Undid:");
      await expect.poll(async () => (await readLayout()).followups[firstVal!]).toBeUndefined();

      // Recent edits tab shows history items
      await page.getByTestId("edit-tab-history").click();
      await expect(page.getByTestId("edit-history-list")).toBeVisible();

      // The refused XSS title is still an unsaved draft, so closing asks first.
      let discardPrompt = "";
      page.once("dialog", (dialog) => {
        discardPrompt = dialog.message();
        void dialog.accept();
      });
      // Escape closes drawer and returns focus to toggle button
      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();
      expect(discardPrompt).toBe("Discard unsaved edits in the drawer?");
      await expect(drawer).toBeHidden();
      await expect(toggle).toHaveAttribute("aria-pressed", "false");

      expect(errors).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  test("Job row draft keeps its rendered revision when another tab saves first", async ({
    page,
  }) => {
    const srv = await startDemoEditServer();
    try {
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(srv.url + "/#overview");
      await expect(page.getByTestId("overview-attention")).toBeVisible();
      await page.getByTestId("edit-mode-toggle").click();
      await page.getByTestId("edit-tab-row").click();
      const pickSelect = page.locator('form[data-ed-pick-app] select[name="appId"]');
      await expect(pickSelect.locator("option")).not.toHaveCount(1);
      const firstVal = await pickSelect.locator("option").nth(1).getAttribute("value");
      expect(firstVal).toBeTruthy();
      await pickSelect.selectOption(firstVal!);
      await page.locator('form[data-ed-pick-app] button[type="submit"]').click();
      const appForm = page.locator('form[data-ed-app-save="' + firstVal + '"]');
      await expect(appForm).toBeVisible();
      const renderedRev = await appForm.getAttribute("data-ed-base-rev");
      expect(renderedRev).toBeTruthy();

      // Focus notes without typing, so the drawer is not dirty yet.
      const notes = appForm.locator('textarea[name="notes"]');
      await notes.focus();

      // A second browser page saves notes for the same row, which triggers a live refresh.
      const detailUrl = srv.url + "/api/applications/detail?id=" + encodeURIComponent(firstVal!);
      const before = (await (await page.request.get(detailUrl)).json()) as {
        item: { revision: string };
      };
      const otherPage = await page.context().newPage();
      await otherPage.goto(srv.url + "/#applications");
      // Sent from inside the other page so the browser attaches the same-origin Origin header.
      const otherStatus = await otherPage.evaluate(
        async ({ id, expectedRevision }) => {
          const res = await fetch("/api/applications/detail", {
            method: "PATCH",
            headers: { "Content-Type": "application/json", "X-Dashboard": "1" },
            body: JSON.stringify({ id, expectedRevision, notes: "Saved in other tab" }),
          });
          return res.status;
        },
        { id: firstVal!, expectedRevision: before.item.revision },
      );
      expect(otherStatus).toBe(200);
      await otherPage.close();
      // Wait until the first page has observed the other page's save.
      await expect
        .poll(async () => {
          const d = (await (await page.request.get(detailUrl)).json()) as {
            item: { revision: string };
          };
          return d.item.revision;
        })
        .not.toBe(before.item.revision);
      await page.waitForTimeout(300);

      // The mounted form still carries the revision it was rendered with.
      await expect(appForm).toHaveAttribute("data-ed-base-rev", renderedRev!);
      await notes.fill("Stale drawer draft");
      await appForm.getByRole("button", { name: "Save status and notes" }).click();
      await expect(page.getByTestId("edit-notice")).toContainText("Not saved");
      await expect(notes).toHaveValue("Stale drawer draft");

      const after = (await (await page.request.get(detailUrl)).json()) as {
        item: { notes: string };
      };
      expect(after.item.notes).toContain("Saved in other tab");
      expect(after.item.notes).not.toContain("Stale drawer draft");

      // Saving another form redraws the row and restores the draft; the draft must
      // keep its original revision so a second save is still refused.
      const fuForm = page.locator('form[data-ed-followup="' + firstVal + '"]');
      await fuForm.locator('input[name="date"]').fill("2026-12-31");
      await fuForm.getByRole("button", { name: "Save date" }).click();
      await expect(page.getByTestId("edit-notice")).toContainText("2026-12-31");
      const restoredNotes = page.locator(
        'form[data-ed-app-save="' + firstVal + '"] textarea[name="notes"]',
      );
      await expect(restoredNotes).toHaveValue("Stale drawer draft");
      await expect(page.locator('form[data-ed-app-save="' + firstVal + '"]')).toHaveAttribute(
        "data-ed-base-rev",
        renderedRev!,
      );
      await page
        .locator('form[data-ed-app-save="' + firstVal + '"]')
        .getByRole("button", { name: "Save status and notes" })
        .click();
      await expect(page.getByTestId("edit-notice")).toContainText("Not saved");
      const afterSecond = (await (await page.request.get(detailUrl)).json()) as {
        item: { notes: string };
      };
      expect(afterSecond.item.notes).toContain("Saved in other tab");
      expect(afterSecond.item.notes).not.toContain("Stale drawer draft");

      // After a save, keyboard focus stays inside the drawer so Escape still closes it.
      await page.getByTestId("edit-tab-panels").click();
      const titleForm = page.locator('form[data-ed-ptitle="attention"]');
      await titleForm.locator('input[name="title"]').fill("Focus kept");
      await titleForm.getByRole("button", { name: "Rename" }).click();
      await expect(page.getByTestId("edit-notice")).toContainText("Focus kept");
      const focusInDrawer = await page.evaluate(() => {
        const drawer = document.querySelector("#edPanel");
        return Boolean(drawer && document.activeElement && drawer.contains(document.activeElement));
      });
      expect(focusInDrawer).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("saving one form keeps unsaved drafts in other forms", async ({ page }) => {
    const srv = await startDemoEditServer();
    try {
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(srv.url + "/#overview");
      await expect(page.getByTestId("overview-attention")).toBeVisible();
      await page.getByTestId("edit-mode-toggle").click();
      await page.getByTestId("edit-tab-tools").click();
      const nodeNote = page.locator('form[data-ed-tool="node"] textarea[name="note"]');
      await expect(nodeNote).toBeVisible();
      await nodeNote.fill("Unsaved draft note");

      const dbForm = page.locator('form[data-ed-tool="database"]');
      await dbForm.locator('textarea[name="note"]').fill("Saved database note");
      await dbForm.getByRole("button", { name: "Save note" }).click();
      await expect(page.getByTestId("edit-notice")).toContainText(
        'Updated note on tool "database"',
      );

      await expect(page.locator('form[data-ed-tool="node"] textarea[name="note"]')).toHaveValue(
        "Unsaved draft note",
      );
      await expect(page.locator('form[data-ed-tool="database"] textarea[name="note"]')).toHaveValue(
        "Saved database note",
      );
    } finally {
      await srv.close();
    }
  });

  test("choosing an application in the picker is not treated as an unsaved draft", async ({
    page,
  }) => {
    const srv = await startDemoEditServer();
    try {
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(srv.url + "/#overview");
      await expect(page.getByTestId("overview-attention")).toBeVisible();
      await page.getByTestId("edit-mode-toggle").click();
      await page.getByTestId("edit-tab-row").click();
      const pickSelect = page.locator('form[data-ed-pick-app] select[name="appId"]');
      await expect(pickSelect.locator("option")).not.toHaveCount(1);
      const firstVal = await pickSelect.locator("option").nth(1).getAttribute("value");
      await pickSelect.selectOption(firstVal!);
      await page.locator('form[data-ed-pick-app] button[type="submit"]').click();
      await expect(page.locator('form[data-ed-app-save="' + firstVal + '"]')).toBeVisible();
      let dialogSeen = false;
      page.on("dialog", (dialog) => {
        dialogSeen = true;
        void dialog.dismiss();
      });
      await page.getByTestId("edit-done-button").click();
      await expect(page.getByTestId("edit-drawer")).toBeHidden();
      expect(dialogSeen).toBe(false);
    } finally {
      await srv.close();
    }
  });

  test("a late applications list reload keeps the picker choice made before Load row", async ({
    page,
  }) => {
    const srv = await startDemoEditServer();
    let releaseReload = () => {};
    try {
      // Opening the Job row tab reloads the applications list and forces a redraw
      // when it arrives. Hold that reload until the user has picked a row, so the
      // redraw always lands after the pick, however slow the runner is.
      let listCalls = 0;
      const held = new Promise<void>((resolve) => {
        releaseReload = resolve;
      });
      await page.route(/\/api\/applications\?/, async (route) => {
        listCalls += 1;
        if (listCalls >= 2) await held;
        await route.continue();
      });
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(srv.url + "/#overview");
      await expect(page.getByTestId("overview-attention")).toBeVisible();
      await page.getByTestId("edit-mode-toggle").click();
      await page.getByTestId("edit-tab-row").click();
      const pickSelect = page.locator('form[data-ed-pick-app] select[name="appId"]');
      await expect(pickSelect.locator("option")).not.toHaveCount(1);
      const firstVal = await pickSelect.locator("option").nth(1).getAttribute("value");
      expect(firstVal).toBeTruthy();
      await pickSelect.selectOption(firstVal!);
      await expect.poll(() => listCalls).toBeGreaterThanOrEqual(2);
      const loadRow = await page
        .locator('form[data-ed-pick-app] button[type="submit"]')
        .elementHandle();
      expect(loadRow).not.toBeNull();
      const reloaded = page.waitForResponse((res) => /\/api\/applications\?/.test(res.url()));
      releaseReload();
      await reloaded;
      // The forced redraw replaces the Load row button once the reload is applied.
      await expect.poll(() => loadRow!.evaluate((node) => node.isConnected)).toBe(false);
      await expect(pickSelect).toHaveValue(firstVal!);
      await page.locator('form[data-ed-pick-app] button[type="submit"]').click();
      await expect(page.locator('form[data-ed-app-save="' + firstVal + '"]')).toBeVisible();
    } finally {
      releaseReload();
      await srv.close();
    }
  });

  test("Edit notes and follow-up on an application moves the Job row picker to that row", async ({
    page,
  }) => {
    const srv = await startDemoEditServer();
    try {
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(srv.url + "/#overview");
      await expect(page.getByTestId("overview-attention")).toBeVisible();
      await page.getByTestId("edit-mode-toggle").click();
      await page.getByTestId("edit-tab-row").click();
      const pickSelect = page.locator('form[data-ed-pick-app] select[name="appId"]');
      await expect(pickSelect.locator("option")).not.toHaveCount(1);
      const values = await pickSelect
        .locator("option")
        .evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value).filter(Boolean));
      expect(values.length).toBeGreaterThanOrEqual(2);
      const rowA = values[0]!;
      const rowB = values[1]!;
      await pickSelect.selectOption(rowA);
      await page.locator('form[data-ed-pick-app] button[type="submit"]').click();
      await expect(page.locator('form[data-ed-app-save="' + rowA + '"]')).toBeVisible();
      await expect(pickSelect).toHaveValue(rowA);

      // Open row B in Applications and jump to it from the detail view while the
      // Job row tab stays open with row A loaded.
      await page.goto(srv.url + "/#applications/" + rowB);
      const editRow = page.getByTestId("apps-edit-row-btn");
      await expect(editRow).toBeVisible();
      await editRow.click();
      await expect(page.locator('form[data-ed-app-save="' + rowB + '"]')).toBeVisible();
      await expect(pickSelect).toHaveValue(rowB);
    } finally {
      await srv.close();
    }
  });

  test("a row opened from Applications shows in the picker once a delayed list arrives", async ({
    page,
  }) => {
    const srv = await startDemoEditServer();
    let releaseList = () => {};
    try {
      // Hold every applications list response so the Job row picker is built
      // before its options exist.
      const held = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      let listCalls = 0;
      await page.route(/\/api\/applications\?/, async (route) => {
        listCalls += 1;
        await held;
        await route.continue();
      });
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(srv.url + "/#applications/4");
      await page.getByTestId("edit-mode-toggle").click();
      const editRow = page.getByTestId("apps-edit-row-btn");
      await expect(editRow).toBeVisible();
      const pickSelect = page.locator('form[data-ed-pick-app] select[name="appId"]');
      await page.getByTestId("edit-tab-row").click();
      await expect(pickSelect).toBeVisible();
      const detailLoaded = page.waitForResponse((res) =>
        res.url().includes("/api/applications/detail?"),
      );
      await editRow.click();
      await detailLoaded;
      await expect.poll(() => listCalls).toBeGreaterThanOrEqual(2);

      // Leave the Job row tab and come back while the list is still held, so the
      // picker is rebuilt empty for the loaded row.
      await page.getByTestId("edit-tab-panels").click();
      await page.getByTestId("edit-tab-row").click();
      await expect(pickSelect).toBeVisible();
      const listed = page.waitForResponse((res) => /\/api\/applications\?/.test(res.url()));
      releaseList();
      await listed;
      await expect(pickSelect.locator("option")).not.toHaveCount(1);
      await expect(page.locator('form[data-ed-app-save="4"]')).toBeVisible();
      await expect(pickSelect).toHaveValue("4");
    } finally {
      releaseList();
      await srv.close();
    }
  });

  test("Edit notes and follow-up on the loaded row resets a changed picker to that row", async ({
    page,
  }) => {
    const srv = await startDemoEditServer();
    try {
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(srv.url + "/#overview");
      await expect(page.getByTestId("overview-attention")).toBeVisible();
      await page.getByTestId("edit-mode-toggle").click();
      await page.getByTestId("edit-tab-row").click();
      const pickSelect = page.locator('form[data-ed-pick-app] select[name="appId"]');
      await expect(pickSelect.locator("option")).not.toHaveCount(1);
      const values = await pickSelect
        .locator("option")
        .evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value).filter(Boolean));
      expect(values.length).toBeGreaterThanOrEqual(2);
      const rowA = values[0]!;
      const rowB = values[1]!;
      await pickSelect.selectOption(rowA);
      await page.locator('form[data-ed-pick-app] button[type="submit"]').click();
      await expect(page.locator('form[data-ed-app-save="' + rowA + '"]')).toBeVisible();

      // Choose another row in the picker without loading it, then ask Applications
      // to edit the row that is already loaded.
      await pickSelect.selectOption(rowB);
      await page.goto(srv.url + "/#applications/" + rowA);
      const editRow = page.getByTestId("apps-edit-row-btn");
      await expect(editRow).toBeVisible();
      await editRow.click();
      await expect(page.locator('form[data-ed-app-save="' + rowA + '"]')).toBeVisible();
      await expect(pickSelect).toHaveValue(rowA);
    } finally {
      await srv.close();
    }
  });

  test("clearing the Job row picker stays cleared across a forced redraw", async ({ page }) => {
    const srv = await startDemoEditServer();
    let releaseReload = () => {};
    try {
      let listCalls = 0;
      const held = new Promise<void>((resolve) => {
        releaseReload = resolve;
      });
      await page.route(/\/api\/applications\?/, async (route) => {
        listCalls += 1;
        if (listCalls >= 3) await held;
        await route.continue();
      });
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(srv.url + "/#overview");
      await expect(page.getByTestId("overview-attention")).toBeVisible();
      await page.getByTestId("edit-mode-toggle").click();
      await page.getByTestId("edit-tab-row").click();
      const pickSelect = page.locator('form[data-ed-pick-app] select[name="appId"]');
      await expect(pickSelect.locator("option")).not.toHaveCount(1);
      const rowA = await pickSelect.locator("option").nth(1).getAttribute("value");
      expect(rowA).toBeTruthy();
      await pickSelect.selectOption(rowA!);
      await page.locator('form[data-ed-pick-app] button[type="submit"]').click();
      const rowForm = page.locator('form[data-ed-app-save="' + rowA + '"]');
      await expect(rowForm).toBeVisible();

      // Clear the picker, then let a forced redraw from the Job row tab reload land.
      await pickSelect.selectOption("");
      await page.getByTestId("edit-tab-panels").click();
      await page.getByTestId("edit-tab-row").click();
      await expect(pickSelect).toBeVisible();
      // Switching tabs drops the unloaded choice, so clear it again while the
      // tab's list reload is held, then release that reload.
      await expect.poll(() => listCalls).toBeGreaterThanOrEqual(3);
      await pickSelect.selectOption("");
      const loadRow = await page
        .locator('form[data-ed-pick-app] button[type="submit"]')
        .elementHandle();
      const reloaded = page.waitForResponse((res) => /\/api\/applications\?/.test(res.url()));
      releaseReload();
      await reloaded;
      await expect.poll(() => loadRow!.evaluate((node) => node.isConnected)).toBe(false);
      await expect(pickSelect).toHaveValue("");
      await expect(rowForm).toBeVisible();
    } finally {
      releaseReload();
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
      // The sheet covers the page, so covered controls leave the tab order.
      await expect(page.locator("main.content")).toHaveAttribute("inert", "");

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow).toBe(false);

      await page.getByTestId("edit-done-button").click();
      await expect(page.getByTestId("edit-drawer")).toBeHidden();
      await expect(page.locator("main.content")).not.toHaveAttribute("inert", "");
    } finally {
      await srv.close();
    }
  });

  test("a drawer rebuild while a panel title is selected keeps the selection so typed text replaces it", async ({
    page,
  }) => {
    const srv = await startDemoEditServer();
    let releaseLoads = () => {};
    try {
      let opened = false;
      const loadsHeld = new Promise<void>((resolve) => {
        releaseLoads = resolve;
      });
      // Hold the drawer's opening loads so their forced rebuild can land while the title is selected.
      await page.route(/\/api\/(edit\/state|tools|applications)/, async (route) => {
        if (opened) await loadsHeld;
        await route.continue().catch(() => undefined);
      });
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(`${srv.url}/#overview`);
      await expect(page.getByTestId("overview-attention")).toBeVisible();
      await page.waitForTimeout(300);
      opened = true;
      await page.getByTestId("edit-mode-toggle").click();

      const input = page.locator('form[data-ed-ptitle="attention"] input[name="title"]');
      await input.focus();
      await input.selectText();
      await page.evaluate(() => {
        (window as unknown as { __titleInput: Element | null }).__titleInput =
          document.querySelector('[data-ed-ptitle="attention"] input[name="title"]');
      });
      releaseLoads();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { __titleInput: Element | null }).__titleInput !==
              document.querySelector('[data-ed-ptitle="attention"] input[name="title"]'),
          ),
        )
        .toBe(true);
      await page.keyboard.type("Priority queue");
      await expect(input).toHaveValue("Priority queue");
      await input.press("Enter");
      await expect(page.locator('[data-ed-title-for="attention"]')).toHaveText("Priority queue");
    } finally {
      releaseLoads();
      await srv.close();
    }
  });
});

test("a drawer rebuild after another load changes the title length does not reuse stale selection offsets", async ({
  page,
}) => {
  const srv = await startDemoEditServer();
  let releaseLoads = () => {};
  try {
    let opened = false;
    const loadsHeld = new Promise<void>((resolve) => {
      releaseLoads = resolve;
    });
    await page.route(/\/api\/(edit\/state|tools|applications)/, async (route) => {
      if (opened) await loadsHeld;
      await route.continue().catch(() => undefined);
    });
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(`${srv.url}/#overview`);
    await expect(page.getByTestId("overview-attention")).toBeVisible();
    await page.waitForTimeout(300);
    opened = true;
    await page.getByTestId("edit-mode-toggle").click();

    const selector = 'form[data-ed-ptitle="attention"] input[name="title"]';
    const input = page.locator(selector);
    await input.focus();
    // Select "Needs" only, a partial range inside the default title.
    await input.evaluate((el) => {
      if (el instanceof HTMLInputElement) el.setSelectionRange(0, 5);
    });

    // Another tab renames the panel while the opening loads are still held.
    const renamed = await page.evaluate(async () => {
      const res = await fetch("/api/edit/layout", {
        method: "POST",
        headers: { "content-type": "application/json", "x-dashboard": "1" },
        body: JSON.stringify({ op: "panel-title", id: "attention", title: "Queue" }),
      });
      return res.status;
    });
    expect(renamed).toBe(200);
    await page.evaluate((sel) => {
      (window as unknown as { __titleInput: Element | null }).__titleInput =
        document.querySelector(sel);
    }, selector);
    releaseLoads();
    await expect
      .poll(() =>
        page.evaluate(
          (sel) =>
            (window as unknown as { __titleInput: Element | null }).__titleInput !==
            document.querySelector(sel),
          selector,
        ),
      )
      .toBe(true);
    await expect(input).toHaveValue("Queue");
    const selection = await input.evaluate((el) => {
      if (!(el instanceof HTMLInputElement)) throw new Error("title input missing");
      return [el.selectionStart, el.selectionEnd];
    });
    // The old range 0..5 belonged to "Needs attention" and must not select all of "Queue".
    expect(selection[0]).toBe(selection[1]);
  } finally {
    releaseLoads();
    await srv.close();
  }
});
