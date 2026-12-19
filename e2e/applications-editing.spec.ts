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
  });

  runSync();

  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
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

test("guards leaving Applications on unsaved draft, blocks discard during in-flight PATCH, and preserves Status select options on live refresh", async ({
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

    // 1. Live list refresh with identical states must NOT replace Status <option> nodes.
    await page.evaluate(() => {
      const select = document.querySelector('[data-testid="apps-edit-status"]');
      const firstOpt = select?.querySelector("option");
      if (firstOpt) (firstOpt as unknown as { __marker?: string }).__marker = "kept";
    });
    const trackerPath = join(srv.dataRoot, "data", "applications.md");
    const disk = readFileSync(trackerPath, "utf8").replace(
      "Waiting on a decision in this demo.",
      "Updated another row.",
    );
    writeFileSync(trackerPath, disk, "utf8");
    await expect(page.locator("#live-status")).toHaveAttribute("data-state", "live");
    await page.waitForTimeout(300);
    const optionKept = await page.evaluate(() => {
      const select = document.querySelector('[data-testid="apps-edit-status"]');
      const firstOpt = select?.querySelector("option");
      return (firstOpt as unknown as { __marker?: string } | null)?.__marker ?? null;
    });
    expect(optionKept).toBe("kept");

    // 2. Unsaved draft prompts when leaving Applications for Overview; cancelling stays on Applications.
    await notesTextarea.fill("Unsaved draft before leaving");
    await expect(saveBtn).toBeEnabled();
    page.once("dialog", (dialog) => void dialog.dismiss());
    await page.locator('a[data-page="overview"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    await expect(notesTextarea).toHaveValue("Unsaved draft before leaving");

    // 3. While a PATCH save is in flight, leaving Applications or switching rows must NOT show a discard dialog or clear state.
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

    // Attempt to leave Applications and attempt to open another row while PATCH is in flight.
    await page.locator('a[data-page="overview"]').click();
    await expect(page).toHaveURL(/#applications\/1$/);
    await page.evaluate(() => {
      window.location.hash = "#applications/2";
    });
    await expect(page).toHaveURL(/#applications\/1$/);
    expect(unexpectedDialog).toBe(false);

    page.off("dialog", onDialog);
    if (releasePatch) (releasePatch as () => void)();

    await expect(page.getByTestId("apps-edit-status-msg")).toContainText("Saved");
    await expect(notesTextarea).toHaveValue("Unsaved draft before leaving");
    await expect(statusSelect).toBeEnabled();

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
