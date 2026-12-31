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

/**
 * Local calendar date a few days from now, as YYYY-MM-DD. The seeded interview
 * must stay upcoming: once a fixed date passes, the interview shows in both the
 * Follow-ups and Past and closed lists, and the Build prep pack button appears twice.
 */
function upcomingLocalDate(daysAhead: number): string {
  const date = new Date();
  date.setDate(date.getDate() + daysAhead);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
const staticDir = join(repoRoot, "arsenal", "public");
const engineDir = join(repoRoot, "engine");
const demoDir = join(repoRoot, "demo");

async function startDemoPrepServer(scenario: "upcoming" | "repeated" = "upcoming") {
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
      upcomingLocalDate(5),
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

  if (scenario === "repeated") {
    // The first interview is upcoming and also has a follow-up reminder.
    wsDb.db
      .prepare("UPDATE interviews SET follow_up_date = ? WHERE id = ?")
      .run(upcomingLocalDate(1), "iv-prep-1");
    // A second upcoming interview and a past interview share the same application.
    for (const [id, offset] of [
      ["iv-prep-2", 6],
      ["iv-prep-3", -2],
    ] as const) {
      wsDb.db
        .prepare(
          `INSERT INTO interviews (
             id, version, application_id, company, role, round, interview_date,
             interview_time, duration_minutes, location, calendar_url, meeting_url,
             outcome, follow_up_date, notes, created_at, updated_at
           )
           SELECT ?, version, application_id, company, role, round, ?,
                  NULL, duration_minutes, location, calendar_url, meeting_url,
                  outcome, NULL, notes, created_at, updated_at
           FROM interviews WHERE id = 'iv-prep-1'`,
        )
        .run(id, upcomingLocalDate(offset));
    }
  }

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

function prepTestId(
  kind: "build" | "open" | "rebuild" | "progress",
  appId: string,
  card: string,
): string {
  const prefix = kind === "progress" ? "iv-prep-progress" : `iv-${kind}-prep`;
  return `${prefix}-${appId}-${card}`;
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
      const card = "upcoming-iv-prep-1";
      const upcoming = page.getByRole("region", { name: "Upcoming (1)", exact: true });
      const buildBtn = upcoming.getByTestId(prepTestId("build", srv.appId, card));
      await expect(buildBtn).toBeVisible();
      await buildBtn.click();

      await expect(upcoming.getByTestId(prepTestId("open", srv.appId, card))).toBeVisible();
      await expect(upcoming.getByTestId(prepTestId("progress", srv.appId, card))).toHaveText(
        "0/6 prep checks",
      );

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
  test("gives every repeated prep control a unique test id across interview lists", async ({
    page,
  }) => {
    const srv = await startDemoPrepServer("repeated");
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error" && /content security policy/i.test(msg.text())) {
        pageErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));
    try {
      await page.goto(`${srv.url}/#interviews`);
      const cards = [
        { region: "Upcoming (2)", card: "upcoming-iv-prep-1" },
        { region: "Upcoming (2)", card: "upcoming-iv-prep-2" },
        { region: "Follow-ups (2)", card: "followups-iv-prep-1" },
        { region: "Follow-ups (2)", card: "followups-iv-prep-3" },
        { region: "Past and closed (1)", card: "past-iv-prep-3" },
      ];
      const expectUniqueTestIds = async (): Promise<void> => {
        const duplicates = await page.evaluate(() => {
          const seen = new Set<string>();
          const repeated = new Set<string>();
          for (const element of document.querySelectorAll("[data-testid]")) {
            const id = element.getAttribute("data-testid") ?? "";
            if (seen.has(id)) repeated.add(id);
            seen.add(id);
          }
          return [...repeated];
        });
        expect(duplicates).toEqual([]);
      };

      await expect(
        page.getByRole("region", { name: "Past and closed (1)", exact: true }),
      ).toBeVisible();
      await expectUniqueTestIds();

      for (const { region, card } of cards) {
        const control = page
          .getByRole("region", { name: region, exact: true })
          .getByTestId(prepTestId("build", srv.appId, card));
        await expect(control).toBeVisible();
        await expect(control).toHaveText("Build prep pack");
      }
      await expectUniqueTestIds();

      const expectBuiltControls = async (): Promise<void> => {
        for (const { region, card } of cards) {
          const section = page.getByRole("region", { name: region, exact: true });
          const open = section.getByTestId(prepTestId("open", srv.appId, card));
          await expect(open).toBeVisible();
          await expect(open).toHaveAttribute("href", `/prep?id=${encodeURIComponent(srv.appId)}`);
          await expect(section.getByTestId(prepTestId("rebuild", srv.appId, card))).toHaveText(
            "Rebuild pack",
          );
          await expect(section.getByTestId(prepTestId("progress", srv.appId, card))).toHaveText(
            "0/6 prep checks",
          );
          await expect(section.getByTestId(prepTestId("build", srv.appId, card))).toHaveCount(0);
        }
        await expectUniqueTestIds();
      };

      await page.getByTestId(prepTestId("build", srv.appId, "followups-iv-prep-3")).click();
      await expectBuiltControls();

      const rebuilt = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/prep/build" &&
          response.request().method() === "POST",
      );
      await page.getByTestId(prepTestId("rebuild", srv.appId, "past-iv-prep-3")).click();
      expect((await rebuilt).ok()).toBe(true);
      await expectBuiltControls();

      expect(pageErrors).toEqual([]);
    } finally {
      await srv.close();
    }
  });
});
