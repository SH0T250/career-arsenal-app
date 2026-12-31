import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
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

interface TestProfileServer {
  url: string;
  dataRoot: string;
  close: () => Promise<void>;
}

async function startProfileWorkspaceServer(
  options: { withDemo?: boolean } = {},
): Promise<TestProfileServer> {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-profile-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "config"), { recursive: true });
  mkdirSync(join(dataRoot, "modes"), { recursive: true });

  if (options.withDemo) {
    cpSync(join(demoDir, "config"), join(dataRoot, "config"), { recursive: true });
    cpSync(join(demoDir, "modes"), join(dataRoot, "modes"), { recursive: true });
    cpSync(join(demoDir, "cv.md"), join(dataRoot, "cv.md"));
  }

  const liveHub = createLiveHub();
  const watcher = createWorkspaceWatcher({
    dataRoot,
    debounceMs: 60,
    onChange: () => liveHub.broadcastRefresh(),
  });
  // The shell shows the Action Queue strip on every page, so serve its API like serve.ts does.
  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });

  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      actionQueue: { db: wsDb.db, liveHub },
      profile: { dataRoot },
      getStatus: () => ({
        ok: true,
        live: !liveHub.closed && watcher.watchedCount > 0,
        dbReady: true,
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

function trackConsoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  return errors;
}

test.describe("Profile tabs page", () => {
  test("renders demo profile summary and switches across all four tabs via click and keyboard", async ({
    page,
  }) => {
    const server = await startProfileWorkspaceServer({ withDemo: true });
    const errors = trackConsoleErrors(page);
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${server.url}/#profile`);

      await expect(page).toHaveTitle("Profile | Career Arsenal");
      await expect(page.getByRole("heading", { level: 1, name: "Quinn Hale" })).toBeVisible();
      await expect(page.getByTestId("profile-files-count")).toContainText("4 of 4 files loaded");

      // Summary tab cards
      await expect(page.getByTestId("profile-identity-card")).toContainText(
        "quinn.hale@example.com",
      );
      await expect(page.getByTestId("profile-roles-card")).toContainText("Platform Engineer");
      await expect(page.getByTestId("profile-comp-card")).toContainText("90,000 - 120,000 USD");
      await expect(page.getByTestId("profile-narrative-card")).toContainText("Fictional candidate");

      // Click Master CV tab
      const cvTab = page.getByRole("tab", { name: /Master CV/ });
      await cvTab.click();
      await expect(page).toHaveURL(/\/#profile\/cv$/);
      await expect(cvTab).toHaveAttribute("aria-selected", "true");
      await expect(cvTab).toBeFocused();
      await expect(page.getByTestId("profile-panel-cv")).toContainText("Northwind Labs");

      // Keyboard ArrowRight to Narrative tab
      await cvTab.focus();
      await page.keyboard.press("ArrowRight");
      await expect(page).toHaveURL(/\/#profile\/narrative$/);
      await expect(page.getByTestId("profile-panel-narrative")).toContainText("narrative file");

      // Keyboard End to Targeting Brief tab
      await page.keyboard.press("End");
      await expect(page).toHaveURL(/\/#profile\/brief$/);
      await expect(page.getByTestId("profile-panel-brief")).toContainText("Looking for platform");

      // Keyboard Home back to Summary
      await page.keyboard.press("Home");
      await expect(page).toHaveURL(/\/#profile$/);
      await expect(page.getByTestId("profile-identity-card")).toBeVisible();

      // No horizontal overflow at desktop or mobile
      const desktopOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(desktopOverflow).toBe(false);

      await page.setViewportSize({ width: 390, height: 844 });
      const mobileOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(mobileOverflow).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      await server.close();
    }
  });

  test("refreshes in place over SSE when config/profile.yml or cv.md changes without losing active tab", async ({
    page,
  }) => {
    const server = await startProfileWorkspaceServer({ withDemo: true });
    try {
      await page.goto(`${server.url}/#profile/cv`);
      await expect(page.getByTestId("profile-panel-cv")).toContainText("Northwind Labs");
      await expect(page.locator("#live-status")).toHaveAttribute("data-state", "live");

      writeFileSync(
        join(server.dataRoot, "cv.md"),
        "# Quinn Hale\n\n## Experience\n\n### Lead Engineer, Cedar Peak (fictional)\n\nUpdated live over SSE.\n",
      );

      await expect(page.getByTestId("profile-panel-cv")).toContainText("Cedar Peak", {
        timeout: 5000,
      });
      await expect(page).toHaveURL(/\/#profile\/cv$/);
    } finally {
      await server.close();
    }
  });

  test("shows a clean empty state when no profile files exist in the workspace", async ({
    page,
  }) => {
    const server = await startProfileWorkspaceServer({ withDemo: false });
    try {
      await page.goto(`${server.url}/#profile`);
      await expect(page.getByTestId("profile-empty")).toBeVisible();
      await expect(page.getByTestId("profile-files-count")).toContainText("0 of 4 files loaded");
    } finally {
      await server.close();
    }
  });
});
