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

async function startDemoPrepServer() {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-prep-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });
  cpSync(join(demoDir, "data"), join(dataRoot, "data"), { recursive: true });
  cpSync(join(demoDir, "reports"), join(dataRoot, "reports"), { recursive: true });

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  const liveHub = createLiveHub();
  syncApplications(wsDb.db, { dataRoot, engineDir });

  // Seed one upcoming interview linked to application #1
  const firstApp = wsDb.db
    .prepare("SELECT id, company, role FROM applications ORDER BY num ASC LIMIT 1")
    .get() as { id: string; company: string; role: string };

  wsDb.db
    .prepare(
      `INSERT INTO interviews (
         id, version, application_id, company, role, round, interview_date,
         interview_time, duration_minutes, location, calendar_url, meeting_url,
         outcome, follow_up_date, notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "iv-prep-1",
      1,
      firstApp.id,
      firstApp.company,
      firstApp.role,
      "Hiring manager screen",
      "2026-12-29",
      "11:00",
      45,
      "Video call",
      null,
      "https://example.com/meet/prep-1",
      "scheduled",
      null,
      "Review system design trade-offs.",
      "2026-12-24T08:00:00.000Z",
      "2026-12-24T08:00:00.000Z",
    );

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
      interviews: {
        db: wsDb.db,
        liveHub,
      },
      prep: {
        db: wsDb.db,
        dataRoot,
        repoRoot,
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
    appId: firstApp.id,
    company: firstApp.company,
    close: async () => {
      liveHub.close();
      await server.close();
      wsDb.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test.describe("Interview prep pack", () => {
  test("builds from Interviews, appears in Applications, and works end-to-end in /prep reader with zero CSP violations", async ({
    page,
  }) => {
    const srv = await startDemoPrepServer();
    const cspErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error" && /content security policy/i.test(msg.text())) {
        cspErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    try {
      // 1. Interviews page: build prep pack
      await page.goto(`${srv.url}/#interviews`);
      const buildBtn = page.getByTestId(`iv-build-prep-${srv.appId}`);
      await expect(buildBtn).toBeVisible();
      await buildBtn.click();

      await expect(page.getByTestId(`iv-open-prep-${srv.appId}`)).toBeVisible();
      await expect(page.getByTestId(`iv-prep-progress-${srv.appId}`)).toHaveText("0/6 prep checks");

      // 2. Applications detail panel shows the built prep pack
      await page.goto(`${srv.url}/#applications/${encodeURIComponent(srv.appId)}`);
      await expect(page.getByTestId("apps-prep-section")).toBeVisible();
      await expect(page.getByTestId("apps-open-prep-pack")).toBeVisible();
      await expect(page.getByTestId("apps-download-prep-pack")).toBeVisible();

      // 3. Standalone /prep reader
      await page.goto(`${srv.url}/prep?id=${encodeURIComponent(srv.appId)}`);
      await expect(page.getByTestId("prep-pack")).toContainText(srv.company);
      await expect(page.getByTestId("prep-toc")).toContainText("Role and logistics cheat sheet");
      await expect(page.getByTestId("prep-checklist-progress")).toHaveText("0/6 prep checks");

      // Typing unsaved notes then toggling a checklist item must preserve the unsaved draft
      const xssNote = "<script>window.__prepXss=1</script>Ask about team roadmap.";
      await page.getByTestId("prep-notes-input").fill(xssNote);
      await page.locator('[data-prep-check="review-jd"]').check();
      await expect(page.getByTestId("prep-checklist-progress")).toHaveText("1/6 prep checks");
      await expect(page.getByTestId("prep-notes-input")).toHaveValue(xssNote);

      // Save personal notes with XSS payload and verify literal text rendering
      await page.getByTestId("prep-save-notes").click();
      await expect(page.getByTestId("prep-banner")).toContainText("Personal prep notes saved.");

      // Rebuild pack preserves notes and creates backup
      await page.getByTestId("prep-rebuild-btn").click();
      await expect(page.getByTestId("prep-banner")).toContainText("Prep pack rebuilt");
      await expect(page.getByTestId("prep-pack")).toContainText("Ask about team roadmap.");
      await expect(page.getByTestId("prep-workbench")).toContainText("1 backup");

      const xssTriggered = await page.evaluate(() =>
        Boolean((window as { __prepXss?: number }).__prepXss),
      );
      expect(xssTriggered).toBe(false);

      // Reload confirms checklist + notes persisted
      await page.reload();
      await expect(page.getByTestId("prep-checklist-progress")).toHaveText("1/6 prep checks");
      await expect(page.getByTestId("prep-notes-input")).toHaveValue(xssNote);

      // Mobile 390px zero horizontal overflow
      await page.setViewportSize({ width: 390, height: 844 });
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow).toBe(false);

      expect(cspErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await srv.close();
    }
  });
});
