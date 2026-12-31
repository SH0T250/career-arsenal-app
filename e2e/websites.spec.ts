import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer } from "../arsenal/src/server/app.ts";
import { createLiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import {
  SAMPLE_WEBSITE_ROWS,
  buildDirectoryFromRows,
  writeWebsitesDirectory,
} from "../arsenal/src/websites/builder.ts";

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

const repoRoot = repoRootFromImport(import.meta.url);
const staticDir = join(repoRoot, "arsenal", "public");
const engineDir = join(repoRoot, "engine");

async function startIsolatedWebsitesServer(seeded = true) {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-websites-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });

  if (seeded) {
    const { directory } = buildDirectoryFromRows(SAMPLE_WEBSITE_ROWS, {
      generated: "2026-12-23",
    });
    writeWebsitesDirectory(dataRoot, directory);
  }

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  const liveHub = createLiveHub();
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      actionQueue: { db: wsDb.db, liveHub },
      websites: { dataRoot },
    }),
  });

  return {
    url: server.url,
    close: async () => {
      liveHub.close();
      await server.close();
      wsDb.db.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test.describe("Powerful Websites page", () => {
  test("filters by category, searches without losing input focus, and downloads CSV and XLSX", async ({
    page,
  }) => {
    const srv = await startIsolatedWebsitesServer(true);
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) => {
        window.__cspViolations?.push(e.violatedDirective + " " + e.blockedURI);
      });
    });

    try {
      await page.goto(srv.url + "/#websites");
      await expect(page).toHaveTitle("Websites | Career Arsenal");
      await expect(page.getByRole("heading", { name: "Powerful Websites" })).toBeVisible();
      await expect(page.locator(".wb-tbl tbody tr")).toHaveCount(SAMPLE_WEBSITE_ROWS.length);

      // Filter by category
      await page.locator('button[data-webcat="Job Boards"]').click();
      await expect(page.locator(".wb-tbl tbody tr")).toHaveCount(2);

      // Switch back to All and type in search box (verifying focus stays in #wbQ)
      await page.locator('button[data-webcat="all"]').click();
      const search = page.locator("#wbQ");
      await search.click();
      await search.type("wage");
      await expect(search).toBeFocused();
      await expect(page.locator(".wb-tbl tbody tr")).toHaveCount(1);
      await expect(page.locator(".wb-tbl tbody")).toContainText("Bureau of Labor Statistics");

      // Verify CSV and XLSX downloads
      const csvDownloadPromise = page.waitForEvent("download");
      await page.getByRole("link", { name: "Download CSV" }).click();
      const csvDownload = await csvDownloadPromise;
      expect(csvDownload.suggestedFilename()).toBe("websites-directory.csv");

      const xlsxDownloadPromise = page.waitForEvent("download");
      await page.getByRole("link", { name: "Download Spreadsheet" }).click();
      const xlsxDownload = await xlsxDownloadPromise;
      expect(xlsxDownload.suggestedFilename()).toBe("websites-directory.xlsx");

      // Mobile layout check
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.locator("#wbQ")).toBeVisible();

      const csp = await page.evaluate(() => window.__cspViolations ?? []);
      expect(csp).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  test("renders clean empty state when directory is not built", async ({ page }) => {
    const srv = await startIsolatedWebsitesServer(false);
    try {
      await page.goto(srv.url + "/#websites");
      await expect(page.locator(".wb-empty")).toContainText(
        "The websites list has not been built yet.",
      );
      await expect(page.locator(".wb-page-btns")).toBeHidden();
    } finally {
      await srv.close();
    }
  });
});
