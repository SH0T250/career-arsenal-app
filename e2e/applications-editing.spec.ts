import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer } from "../arsenal/src/server/app.ts";
import { createLiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { createWorkspaceWatcher } from "../arsenal/src/server/watcher.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const staticDir = join(repoRoot, "arsenal", "public");
const engineDir = join(repoRoot, "engine");
const demoDir = join(repoRoot, "demo");

interface EditableTestServer {
  url: string;
  dataRoot: string;
  close: () => Promise<void>;
}

async function startEditableWorkspaceServer(): Promise<EditableTestServer> {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-edit-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });
  cpSync(join(demoDir, "data"), join(dataRoot, "data"), { recursive: true });
  cpSync(join(demoDir, "reports"), join(dataRoot, "reports"), { recursive: true });

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  const liveHub = createLiveHub();
  const runSync = (): void => {
    if (!wsDb.db.isOpen) return;
    syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
  };

  const watcher = createWorkspaceWatcher({
    dataRoot,
    debounceMs: 60,
    onChange: () => {
      runSync();
      liveHub.broadcastRefresh();
    },
    // A dropped startup burst is reconciled quietly: clients refresh only if the index changed.
    onStartupWindowEnd: () => {
      if (!wsDb.db.isOpen) return;
      const result = syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
      if (result.synced) liveHub.broadcastRefresh();
    },
  });

  runSync();

  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      actionQueue: { db: wsDb.db, liveHub },
      applications: {
        db: wsDb.db,
        workspace: {
          dataRoot,
          engineDir,
          env: {},
          liveHub,
        },
      },
      getStatus: () => ({
        ok: true,
        live: !liveHub.closed && watcher.watchedCount > 0,
        dbReady: wsDb.db.isOpen,
        watchedCount: watcher.watchedCount,
        lastChangeAt: liveHub.lastChangeAt,
      }),
    }),
    onBeforeClose: () => {
      watcher.close();
      liveHub.close();
    },
    onAfterClose: () => {
      wsDb.close();
    },
  });

  return {
    url: server.url,
    dataRoot,
    close: async () => {
      await server.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

function watchErrors(page: Page): { consoleErrors: string[]; pageErrors: string[] } {
  const seen = { consoleErrors: [] as string[], pageErrors: [] as string[] };
  page.on("console", (msg) => {
    if (msg.type() === "error") seen.consoleErrors.push(msg.text());
  });
  page.on("pageerror", (error) => seen.pageErrors.push(error.message));
  return seen;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __cspViolations?: string[] }).__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      (window as unknown as { __cspViolations?: string[] }).__cspViolations?.push(
        `${event.violatedDirective} ${event.blockedURI}`,
      );
    });
  });
});

test("edits status and notes in Applications detail panel, persists across reload, and updates Overview KPIs", async ({
  page,
}) => {
  const srv = await startEditableWorkspaceServer();
  const errors = watchErrors(page);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${srv.url}/#applications/1`);

    await expect(page.getByTestId("apps-detail-title")).toHaveText("Northwind Labs");
    const statusSelect = page.getByTestId("apps-edit-status");
    const notesTextarea = page.getByTestId("apps-edit-notes");
    const saveBtn = page.getByTestId("apps-edit-save");
    const resetBtn = page.getByTestId("apps-edit-reset");

    await expect(statusSelect).toHaveValue("applied");
    await expect(saveBtn).toBeDisabled();
    await expect(resetBtn).toBeDisabled();

    await statusSelect.selectOption("offer");
    await notesTextarea.fill("Panel went well. Verbal offer received.");
    await expect(saveBtn).toBeEnabled();
    await expect(resetBtn).toBeEnabled();

    await saveBtn.click();
    await expect(page.getByTestId("apps-edit-status-msg")).toContainText("Saved");
    await expect(saveBtn).toBeDisabled();
    await expect(page.getByTestId("apps-detail-history")).toContainText("Applied -> Offer");

    await page.reload();
    await expect(page.getByTestId("apps-detail-title")).toHaveText("Northwind Labs");
    await expect(page.getByTestId("apps-edit-status")).toHaveValue("offer");
    await expect(page.getByTestId("apps-edit-notes")).toHaveValue(
      "Panel went well. Verbal offer received.",
    );

    await page.goto(`${srv.url}/#overview`);
    await expect(page.getByTestId("overview-bucket-offer")).toContainText("1");
    await expect(page.getByTestId("kpi-interviews")).toContainText("1 offer");

    const tracker = readFileSync(join(srv.dataRoot, "data", "applications.md"), "utf8");
    expect(tracker).toContain("| Offer |");
    expect(tracker).toContain("Panel went well. Verbal offer received.");

    const unexpectedConsole = errors.consoleErrors.filter(
      (msg) => !msg.includes("status of 409 (Conflict)"),
    );
    expect(unexpectedConsole).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
    const csp = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    );
    expect(csp).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("preserves unsaved draft during SSE refresh, handles conflict error, and fits mobile viewport", async ({
  page,
}) => {
  const srv = await startEditableWorkspaceServer();
  const errors = watchErrors(page);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${srv.url}/#applications/3`);

    await expect(page.getByTestId("apps-detail-title")).toHaveText("Blue Heron Analytics");
    const notesTextarea = page.getByTestId("apps-edit-notes");
    const saveBtn = page.getByTestId("apps-edit-save");

    await expect(page.locator("#live-status")).toHaveAttribute("data-state", "live");
    await notesTextarea.fill("My unsaved draft in progress");
    await expect(saveBtn).toBeEnabled();

    const trackerPath = join(srv.dataRoot, "data", "applications.md");
    const disk = readFileSync(trackerPath, "utf8").replace(
      "Waiting on a decision in this demo.",
      "External disk update arrived.",
    );
    writeFileSync(trackerPath, disk, "utf8");

    await expect(page.getByTestId("apps-edit-conflict")).toBeVisible();
    await expect(notesTextarea).toHaveValue("My unsaved draft in progress");

    await saveBtn.click();
    await expect(page.getByTestId("apps-edit-error")).toBeVisible();
    await expect(page.getByTestId("apps-edit-error")).toContainText("modified on disk");

    await page.getByTestId("apps-edit-reload").click();
    await expect(notesTextarea).toHaveValue("External disk update arrived.");
    await expect(page.getByTestId("apps-edit-conflict")).toBeHidden();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);

    const unexpectedConsole = errors.consoleErrors.filter(
      (msg) => !msg.includes("status of 409 (Conflict)"),
    );
    expect(unexpectedConsole).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
    const csp = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    );
    expect(csp).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("guards leaving Applications on unsaved draft, blocks discard and preserves history during in-flight PATCH, and preserves Status select options on live refresh and delayed states", async ({
  page,
}) => {
  const srv = await startEditableWorkspaceServer();
  const errors = watchErrors(page);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });

    // Delay the initial /api/applications/states response so it arrives AFTER
    // the list and detail panel have already mounted the identical options.
    let releaseStates: (() => void) | null = null;
    let statesIntercepted = false;
    let markStatesCaught: (() => void) | null = null;
    const statesCaught = new Promise<void>((resolve) => {
      markStatesCaught = resolve;
    });
    await page.route("**/api/applications/states", async (route) => {
      if (!statesIntercepted) {
        statesIntercepted = true;
        markStatesCaught?.();
        await new Promise<void>((done) => {
          releaseStates = done;
        });
      }
      await route.continue();
    });

    // Navigate Overview -> Applications list -> row 1 so Back history is real.
    await page.goto(`${srv.url}/#overview`);
    await page.locator('a[data-page="applications"]').click();
    await expect(page).toHaveURL(/#applications$/);
    await page.getByText("Northwind Labs").first().click();
    await expect(page).toHaveURL(/#applications\/1$/);

    await expect(page.getByTestId("apps-detail-title")).toHaveText("Northwind Labs");
    const statusSelect = page.getByTestId("apps-edit-status");
    const notesTextarea = page.getByTestId("apps-edit-notes");
    const saveBtn = page.getByTestId("apps-edit-save");

    // Wait for SSE to be live and the delayed /states request to be intercepted.
    await expect(page.locator("#live-status")).toHaveAttribute("data-state", "live");
    await statesCaught;

    const readOptionMarker = () =>
      page.evaluate(() => {
        const select = document.querySelector('[data-testid="apps-edit-status"]');
        const firstOpt = select?.querySelector("option");
        return (firstOpt as unknown as { __marker?: string } | null)?.__marker ?? null;
      });

    // Mark the first <option> node BEFORE releasing /states.
    await page.evaluate(() => {
      const select = document.querySelector('[data-testid="apps-edit-status"]');
      const firstOpt = select?.querySelector("option");
      if (firstOpt) (firstOpt as unknown as { __marker?: string }).__marker = "kept";
    });

    const statesResponse = page.waitForResponse("**/api/applications/states");
    (releaseStates as (() => void) | null)?.();
    await statesResponse;
    // Allow microtasks to apply the /states payload, then verify the option survived.
    await page.evaluate(() => new Promise((r) => setTimeout(r, 50)));
    expect(await readOptionMarker()).toBe("kept");

    // Now trigger a real live SSE list refresh and wait for visible DOM proof.
    const trackerPath = join(srv.dataRoot, "data", "applications.md");
    const disk = readFileSync(trackerPath, "utf8").replace(
      "Blue Heron Analytics",
      "Blue Heron Refreshed",
    );
    writeFileSync(trackerPath, disk, "utf8");
    await expect(page.getByText("Blue Heron Refreshed")).toBeVisible();
    expect(await readOptionMarker()).toBe("kept");

    // 2. While a PATCH save is in flight, pressing Back must NOT show a discard dialog, clear state, or lose the Applications list history entry.
    await notesTextarea.fill("Unsaved draft before leaving");
    await expect(saveBtn).toBeEnabled();

    let releasePatch: (() => void) | null = null;
    const patchStarted = new Promise<void>((resolve) => {
      void page.route("**/api/applications/detail", async (route) => {
        if (route.request().method() === "PATCH") {
          resolve();
          await new Promise<void>((done) => {
            releasePatch = done;
          });
        }
        await route.continue();
      });
    });

    let unexpectedDialog = false;
    const onDialog = (dialog: { dismiss: () => Promise<void> }): void => {
      unexpectedDialog = true;
      void dialog.dismiss();
    };
    page.on("dialog", onDialog);

    await saveBtn.click();
    await patchStarted;
    await expect(saveBtn).toHaveText("Saving...");

    // Press browser Back during PATCH: must stay on #applications/1 with no dialog and preserve #applications in history.
    await page.goBack();
    await expect(page).toHaveURL(/#applications\/1$/);
    expect(unexpectedDialog).toBe(false);

    page.off("dialog", onDialog);
    if (releasePatch) (releasePatch as () => void)();

    await expect(page.getByTestId("apps-edit-status-msg")).toContainText("Saved");
    await expect(notesTextarea).toHaveValue("Unsaved draft before leaving");
    await expect(statusSelect).toBeEnabled();

    // After the save finishes, pressing Back returns to the preserved Applications list entry!
    await page.goBack();
    await expect(page).toHaveURL(/#applications$/);

    // 3. Canceling a sidebar link click while dirty must NOT leave the rejected page in browser history!
    await page.getByText("Northwind Labs").first().click();
    await expect(page).toHaveURL(/#applications\/1$/);
    await page.getByTestId("apps-edit-notes").fill("Another unsaved draft");
    page.once("dialog", (dialog) => void dialog.dismiss());
    await page.locator('a[data-page="overview"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    await expect(page.getByTestId("apps-edit-notes")).toHaveValue("Another unsaved draft");
    // Also cancel clicking the same-page Applications rail link AND another row's anchor link.
    page.once("dialog", (dialog) => void dialog.dismiss());
    await page.locator('a[data-page="applications"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    page.once("dialog", (dialog) => void dialog.dismiss());
    await page.locator('a.apps-row-link[data-app-link="2"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    // Reset draft, then press Back: must return to #applications (NOT any rejected link!).
    await page.getByTestId("apps-edit-reset").click();
    await page.goBack();
    await expect(page).toHaveURL(/#applications$/);

    expect(errors.consoleErrors).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
    const csp = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    );
    expect(csp).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("asks once when accepting a leave prompt, and keeps Back and Forward intact after a canceled traversal", async ({
  page,
}) => {
  const srv = await startEditableWorkspaceServer();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${srv.url}/#overview`);
    await page.locator('a[data-page="applications"]').click();
    await expect(page).toHaveURL(/#applications$/);
    await page.locator('a[data-app-link="1"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    await page.locator('a[data-app-link="2"]').click();
    await expect(page).toHaveURL(/#applications\/2$/);
    await page.goBack();
    await expect(page).toHaveURL(/#applications\/1$/);

    const notes = page.getByTestId("apps-edit-notes");
    let dialogs = 0;
    page.on("dialog", (dialog) => {
      dialogs += 1;
      void dialog.accept();
    });

    // Cancel browser Forward while dirty: history must stay row 1, row 2 ahead.
    await notes.fill("Draft one");
    dialogs = 0;
    page.removeAllListeners("dialog");
    page.on("dialog", (dialog) => {
      dialogs += 1;
      void dialog.dismiss();
    });
    await page.goForward();
    await expect(page).toHaveURL(/#applications\/1$/);
    expect(dialogs).toBe(1);
    await expect(notes).toHaveValue("Draft one");
    // Reset, then Forward still opens row 2 and Back returns to row 1.
    await page.getByTestId("apps-edit-reset").click();
    await page.goForward();
    await expect(page).toHaveURL(/#applications\/2$/);
    await page.goBack();
    await expect(page).toHaveURL(/#applications\/1$/);
    await notes.fill("Draft two");

    // Accepting the same-page Applications rail link asks exactly once.
    page.removeAllListeners("dialog");
    page.on("dialog", (dialog) => {
      dialogs += 1;
      void dialog.accept();
    });
    dialogs = 0;
    await page.locator('a[data-page="applications"]').click();
    await expect(page).toHaveURL(/#applications$/);
    await page.waitForTimeout(100);
    expect(dialogs).toBe(1);

    // Back returns to row 1 (the entry before the accepted rail click).
    await page.goBack();
    await expect(page).toHaveURL(/#applications\/1$/);
  } finally {
    await srv.close();
  }
});

test("canceled Back after branching history or a reload keeps the editor and the address together", async ({
  page,
}) => {
  const srv = await startEditableWorkspaceServer();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${srv.url}/#overview`);
    await page.locator('a[data-page="applications"]').click();
    await expect(page).toHaveURL(/#applications$/);
    await page.locator('a[data-app-link="1"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    await page.locator('a[data-app-link="2"]').click();
    await expect(page).toHaveURL(/#applications\/2$/);
    // Back twice to the list, then open a different row: forward entries are dropped.
    await page.goBack();
    await expect(page).toHaveURL(/#applications\/1$/);
    await page.goBack();
    await expect(page).toHaveURL(/#applications$/);
    await page.locator('a[data-app-link="3"]').click();
    await expect(page).toHaveURL(/#applications\/3$/);

    const notes = page.getByTestId("apps-edit-notes");
    await notes.fill("Branch draft");
    let dialogs = 0;
    page.on("dialog", (dialog) => {
      dialogs += 1;
      void dialog.dismiss();
    });
    await page.goBack();
    await expect(page).toHaveURL(/#applications\/3$/);
    await expect(notes).toHaveValue("Branch draft");
    expect(dialogs).toBe(1);

    // Reload keeps stored positions; a canceled Back still stays on the row.
    await page.reload();
    await expect(page).toHaveURL(/#applications\/3$/);
    await page.getByTestId("apps-edit-notes").fill("Reload draft");
    await page.goBack();
    await expect(page).toHaveURL(/#applications\/3$/);
    await expect(page.getByTestId("apps-edit-notes")).toHaveValue("Reload draft");
    expect(dialogs).toBe(2);

    // After reset, Back returns to the list and the next navigation still works.
    await page.getByTestId("apps-edit-reset").click();
    await page.goBack();
    await expect(page).toHaveURL(/#applications$/);
    await page.locator('a[data-page="overview"]').click();
    await expect(page).toHaveURL(/#overview$/);
  } finally {
    await srv.close();
  }
});

test("returns from a refused address-bar change and a refused Back onto an unstamped entry without rewriting history", async ({
  page,
}) => {
  const srv = await startEditableWorkspaceServer();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${srv.url}/#overview`);
    await page.locator('a[data-page="applications"]').click();
    await expect(page).toHaveURL(/#applications$/);
    await page.locator('a[data-app-link="1"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    const notes = page.getByTestId("apps-edit-notes");
    let dialogs = 0;
    page.on("dialog", (dialog) => {
      dialogs += 1;
      void dialog.dismiss();
    });

    // Refused address-bar hash edit: one Back must reach the Applications list.
    await notes.fill("Address draft");
    await page.evaluate(() => {
      window.location.hash = "#settings";
    });
    await expect(page).toHaveURL(/#applications\/1$/);
    await expect(notes).toHaveValue("Address draft");
    expect(dialogs).toBe(1);
    await page.getByTestId("apps-edit-reset").click();
    await page.goBack();
    await expect(page).toHaveURL(/#applications$/);

    // Make the Applications list entry predate index stamping.
    await page.locator('a[data-app-link="1"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    await page.goBack();
    await expect(page).toHaveURL(/#applications$/);
    await page.evaluate(() => {
      window.history.replaceState(null, "");
    });
    await page.goForward();
    await expect(page).toHaveURL(/#applications\/1$/);
    await page.getByTestId("apps-edit-notes").fill("Unstamped draft");
    dialogs = 0;
    await page.goBack();
    await expect(page).toHaveURL(/#applications\/1$/);
    await expect(page.getByTestId("apps-edit-notes")).toHaveValue("Unstamped draft");
    expect(dialogs).toBe(1);
    await page.getByTestId("apps-edit-reset").click();
    await page.goBack();
    await expect(page).toHaveURL(/#applications$/);
    await page.goBack();
    await expect(page).toHaveURL(/#overview$/);
  } finally {
    await srv.close();
  }
});

test("keeps a follow-up draft savable after a save whose index sync failed", async ({ page }) => {
  const srv = await startEditableWorkspaceServer();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${srv.url}/#applications/1`);
    await expect(page.getByTestId("apps-edit-status")).toHaveValue("applied");
    let failNextPatch = true;
    await page.route("**/api/applications/detail", async (route) => {
      if (route.request().method() !== "PATCH" || !failNextPatch) {
        await route.continue();
        return;
      }
      failNextPatch = false;
      // Commit the status change to disk the way the writer does, then report
      // that the follow-up index sync failed.
      const trackerPath = join(srv.dataRoot, "data", "applications.md");
      const disk = readFileSync(trackerPath, "utf8");
      writeFileSync(
        trackerPath,
        disk.replace(
          "| Northwind Labs | Direct | Platform Engineer | 4.4/5 | Applied |",
          "| Northwind Labs | Direct | Platform Engineer | 4.4/5 | Offer |",
        ),
        "utf8",
      );
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "sync_failed",
            message:
              "Changes were saved to applications.md, but refreshing the local index failed.",
          },
        }),
      });
    });
    await page.getByTestId("apps-edit-status").selectOption("offer");
    await page.getByTestId("apps-edit-save").click();
    await expect(page.getByTestId("apps-edit-status-msg")).toContainText("refreshing the local");

    // Start a follow-up draft before any refresh returns the new revision.
    await page.getByTestId("apps-edit-notes").fill("Follow-up draft after sync failure");
    // Trigger a refresh that reads the committed Offer row with its new revision.
    const trackerPath = join(srv.dataRoot, "data", "applications.md");
    writeFileSync(trackerPath, readFileSync(trackerPath, "utf8"), "utf8");
    await page.waitForTimeout(800);
    await expect(page.getByTestId("apps-edit-conflict")).toBeHidden();
    await page.getByTestId("apps-edit-save").click();
    await expect(page.getByTestId("apps-edit-status-msg")).toContainText("Saved");
    expect(readFileSync(trackerPath, "utf8")).toContain("Follow-up draft after sync failure");
  } finally {
    await srv.close();
  }
});

test("disables Reset after a save or reload confirms the application is gone", async ({ page }) => {
  const srv = await startEditableWorkspaceServer();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${srv.url}/#applications/1`);
    await expect(page.getByTestId("apps-edit-notes")).toBeVisible();
    await page.route("**/api/applications/detail", async (route) => {
      if (route.request().method() !== "PATCH") {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "not_found", message: "Application not found." } }),
      });
    });
    await page.getByTestId("apps-edit-notes").fill("Draft before removal");
    await page.getByTestId("apps-edit-save").click();
    await expect(page.getByTestId("apps-edit-error")).toContainText("not found");
    await expect(page.getByTestId("apps-edit-reset")).toBeDisabled();
    await expect(page.getByTestId("apps-edit-notes")).toHaveValue("Draft before removal");
  } finally {
    await srv.close();
  }
});

test("disables Reset when Reload reports the application is gone", async ({ page }) => {
  const srv = await startEditableWorkspaceServer();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${srv.url}/#applications/1`);
    const notes = page.getByTestId("apps-edit-notes");
    await expect(notes).toBeVisible();
    await expect(page.locator("#live-status")).toHaveAttribute("data-state", "live");
    await notes.fill("Draft kept after reload 404");
    // An external edit surfaces the conflict notice with its Reload button.
    const trackerPath = join(srv.dataRoot, "data", "applications.md");
    writeFileSync(
      trackerPath,
      readFileSync(trackerPath, "utf8").replace(
        "Fictional application. A demo recruiter sent a scheduling note.",
        "External note arrived.",
      ),
      "utf8",
    );
    await expect(page.getByTestId("apps-edit-conflict")).toBeVisible();
    await page.route("**/api/applications/detail?*", async (route) => {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "not_found", message: "Application not found." } }),
      });
    });
    await page.getByTestId("apps-edit-reload").click();
    await expect(page.getByTestId("apps-edit-error")).toContainText("no longer exists");
    await expect(page.getByTestId("apps-edit-reset")).toBeDisabled();
    await expect(notes).toHaveValue("Draft kept after reload 404");
  } finally {
    await srv.close();
  }
});

test("keeps committed values when a stale refresh arrives after a sync_failed save with a clean draft", async ({
  page,
}) => {
  const srv = await startEditableWorkspaceServer();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${srv.url}` + "/#applications/1");
    await expect(page.getByTestId("apps-edit-status")).toHaveValue("applied");
    await expect(page.locator("#live-status")).toHaveAttribute("data-state", "live");
    let staleDetail: Record<string, unknown> | null = null;
    let serveStale = false;
    await page.route("**/api/applications/detail*", async (route) => {
      const request = route.request();
      if (request.method() === "GET" && staleDetail === null) {
        const response = await route.fetch();
        staleDetail = (await response.json()) as Record<string, unknown>;
        await route.fulfill({ response, json: staleDetail });
        return;
      }
      if (request.method() === "GET" && serveStale && staleDetail !== null) {
        const item = { ...(staleDetail.item as Record<string, unknown>), scoreText: "4.9/5" };
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ...staleDetail, item }),
        });
        return;
      }
      if (request.method() !== "PATCH") {
        await route.continue();
        return;
      }
      const trackerPath = join(srv.dataRoot, "data", "applications.md");
      const disk = readFileSync(trackerPath, "utf8");
      writeFileSync(
        trackerPath,
        disk.replace(
          "| Northwind Labs | Direct | Platform Engineer | 4.4/5 | Applied |",
          "| Northwind Labs | Direct | Platform Engineer | 4.4/5 | Offer |",
        ),
        "utf8",
      );
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "sync_failed",
            message:
              "Changes were saved to applications.md, but refreshing the local index failed.",
          },
        }),
      });
    });
    await page.getByTestId("apps-edit-status").selectOption("offer");
    await page.getByTestId("apps-edit-save").click();
    await expect(page.getByTestId("apps-edit-status-msg")).toContainText("refreshing the local");
    // The draft is clean again, but the committed edit still awaits reconciliation.
    serveStale = true;
    const staleResponse = page.waitForResponse(
      (r) => r.url().includes("/api/applications/detail") && r.request().method() === "GET",
    );
    await page.locator("#refresh-button").click();
    await staleResponse;
    await page.waitForTimeout(300);
    await expect(page.getByTestId("apps-edit-status")).toHaveValue("offer");
  } finally {
    await srv.close();
  }
});

test("keeps a confirmed missing application lost when a stale replacement row arrives with a clean draft", async ({
  page,
}) => {
  const srv = await startEditableWorkspaceServer();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    const notes = page.getByTestId("apps-edit-notes");
    let original: Record<string, unknown> | null = null;
    let serveReplacement = false;
    await page.route("**/api/applications/detail*", async (route) => {
      const request = route.request();
      if (request.method() === "PATCH") {
        await route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "not_found", message: "Application not found." } }),
        });
        return;
      }
      if (original === null) {
        const response = await route.fetch();
        original = (await response.json()) as Record<string, unknown>;
        await route.fulfill({ response, json: original });
        return;
      }
      if (serveReplacement && original !== null) {
        const base = original.item as Record<string, unknown>;
        const item = { ...base, id: "1~deadbeef", rowKey: "1~deadbeef", company: "Replacement Co" };
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ...original, item }),
        });
        return;
      }
      await route.continue();
    });
    await page.goto(`${srv.url}` + "/#applications/1");
    await expect(notes).toBeVisible();
    await expect(page.locator("#live-status")).toHaveAttribute("data-state", "live");
    const baselineNotes = await notes.inputValue();
    await notes.fill("Draft before removal");
    await page.getByTestId("apps-edit-save").click();
    await expect(page.getByTestId("apps-edit-error")).toContainText("not found");
    await expect(page.getByTestId("apps-edit-reset")).toBeDisabled();
    // Return the draft to its baseline so it is clean.
    await notes.fill(baselineNotes);
    serveReplacement = true;
    const replacementResponse = page.waitForResponse(
      (r) => r.url().includes("/api/applications/detail") && r.request().method() === "GET",
    );
    await page.locator("#refresh-button").click();
    await replacementResponse;
    await page.waitForTimeout(300);
    // A new edit must not re-enable Reset while the identity loss stays confirmed.
    await notes.fill("Another draft after replacement");
    await expect(page.getByTestId("apps-edit-reset")).toBeDisabled();
    // The typed draft must still count as unsaved, so leaving asks first.
    await expect(notes).toHaveValue("Another draft after replacement");
    let leaveDialogs = 0;
    page.on("dialog", (dialog) => {
      leaveDialogs += 1;
      void dialog.dismiss();
    });
    await page.locator('a[data-page="overview"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    expect(leaveDialogs).toBe(1);
  } finally {
    await srv.close();
  }
});

test("restores the accepted address after a refused Back onto an unstamped entry without the Navigation API", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "navigation", { value: undefined, configurable: true });
  });
  const srv = await startEditableWorkspaceServer();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${srv.url}` + "/#overview");
    await page.locator('a[data-page="applications"]').click();
    await expect(page).toHaveURL(/#applications$/);
    await page.locator('a[data-app-link="1"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    await page.goBack();
    await expect(page).toHaveURL(/#applications$/);
    await page.evaluate(() => {
      window.history.replaceState(null, "");
    });
    await page.goForward();
    await expect(page).toHaveURL(/#applications\/1$/);
    await page.getByTestId("apps-edit-notes").fill("Unstamped fallback draft");
    let dialogs = 0;
    page.on("dialog", (dialog) => {
      dialogs += 1;
      void dialog.dismiss();
    });
    await page.goBack();
    await expect(page).toHaveURL(/#applications\/1$/);
    await expect(page.getByTestId("apps-edit-notes")).toHaveValue("Unstamped fallback draft");
    expect(dialogs).toBe(1);
  } finally {
    await srv.close();
  }
});
