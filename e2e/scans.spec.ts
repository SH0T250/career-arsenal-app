import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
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

async function startIsolatedScansServer(seeded = true) {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-scans-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  if (seeded) {
    writeFileSync(
      join(dataRoot, "data", "handoff.json"),
      JSON.stringify({ scanSchedule: "6:00 AM" }),
      "utf8",
    );
    writeFileSync(
      join(dataRoot, "data", "scan-runs.tsv"),
      [
        "timestamp\tstatus\tcompanies\tboards\tfound\tfiltered_title\tfiltered_location\tdupes\tnew_added\terrors",
        "2026-12-22T12:00:00.000Z\tcompleted\t14\t4\t112\t38\t14\t44\t16\t1",
        "2026-12-23T12:00:00.000Z\tcompleted\t14\t4\t128\t42\t19\t51\t16\t2",
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(dataRoot, "data", "portal-health.tsv"),
      [
        "2026-12-22T12:00:00.000Z\tNorthwind Labs\treachable",
        "2026-12-23T12:00:00.000Z\tNorthwind Labs\treachable",
        "2026-12-22T12:00:00.000Z\tBeacon Systems\tauth",
        "2026-12-23T12:00:00.000Z\tBeacon Systems\tauth",
        "2026-12-23T12:00:00.000Z\tCascade Robotics\tpartial",
        "2026-12-23T12:00:00.000Z\t<img src=x onerror=alert(1)>\tslug_gone",
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(dataRoot, "data", "scheduled-scan.log"),
      [
        "===== Wed 12/23/2026  6:00:01.00 =====",
        "Scanning 14 companies and 4 boards...",
        "  ✗ Beacon Systems: HTTP 403 Forbidden",
        "  • Cascade Robotics (rate limited at page 2)",
        "Added 16 new postings.",
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(dataRoot, "data", "source-health-notes.json"),
      JSON.stringify({
        updated: "2026-12-23",
        notes: [
          { text: "Beacon Systems switched to SSO login for its careers API.", source: "Ops log" },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      join(dataRoot, "portals.yml"),
      [
        "companies:",
        "  - name: Northwind Labs",
        "    careers_url: https://jobs.example.com/northwind",
        "    provider: greenhouse",
        "    enabled: true",
        "  - name: Beacon Systems",
        "    careers_url: https://jobs.example.com/beacon",
        "    provider: lever",
        "    enabled: true",
        "  - name: Paper Lantern Studio",
        "    careers_url: https://jobs.example.com/paper-lantern",
        "    enabled: false",
        "boards:",
        "  - name: Regional Search Feed",
        "    method: websearch",
        "    enabled: true",
      ].join("\n") + "\n",
      "utf8",
    );

    const insert = wsDb.db.prepare(
      `INSERT INTO job_leads
        (id, version, kind, company, role, location, region, source, url, status, lane, remote_ok, unread, inmail, sender_name, message_preview, posted_date, notes, created_at, updated_at)
       VALUES (?, 1, 'posting', 'Co', 'Role', 'Remote', '', 'scan', NULL, 'new', ?, 1, 0, 0, '', '', '2026-12-23', '', '2026-12-23T00:00:00Z', '2026-12-23T00:00:00Z')`,
    );
    insert.run("00000000-0000-0000-0000-000000000101", "career_track");
    insert.run("00000000-0000-0000-0000-000000000102", "career_track");
    insert.run("00000000-0000-0000-0000-000000000103", "off_target");
    insert.run("00000000-0000-0000-0000-000000000104", "unsorted");
  }

  const liveHub = createLiveHub();
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      scans: {
        db: wsDb.db,
        dataRoot,
        now: () => Date.parse("2026-12-23T18:00:00.000Z"),
      },
    }),
  });

  return {
    url: server.url,
    async close() {
      liveHub.close();
      await server.close();
      wsDb.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test.describe("Scans and source health page", () => {
  test("renders seeded KPIs, runs, source health filters, job boards, scan log, AI sort, XSS safety, and zero CSP violations", async ({
    page,
  }) => {
    const srv = await startIsolatedScansServer(true);
    try {
      await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (event) => {
          window.__cspViolations?.push(event.violatedDirective);
        });
      });

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${srv.url}/#scans`);

      await expect(page.getByRole("heading", { level: 1, name: "Scans" })).toBeVisible();
      await expect(page.getByText("Runs daily at 6:00 AM:")).toBeVisible();
      await expect(page.getByRole("heading", { level: 2, name: "Recent Runs" })).toBeVisible();
      await expect(page.getByText("Beacon Systems").first()).toBeVisible();
      await expect(page.getByText("HTTP 403 Forbidden").first()).toBeVisible();
      await expect(page.getByText("<img src=x onerror=alert(1)>")).toBeVisible();

      // Filter Source Health to All and search
      await page.getByRole("button", { name: /^All / }).first().click();
      await expect(page.getByText("Northwind Labs").first()).toBeVisible();
      await page.getByLabel("Filter sources").fill("Cascade");
      await expect(page.getByRole("cell", { name: "Cascade Robotics" })).toBeVisible();

      // Filter Job Boards to Turned Off
      await page.getByRole("button", { name: /^Turned Off / }).click();
      await expect(page.getByText("Paper Lantern Studio")).toBeVisible();

      // AI Sort summary shows only the 3 allowed lanes
      await expect(page.getByText("Career Track")).toBeVisible();
      await expect(page.getByText("Off-Target")).toBeVisible();
      await expect(page.getByText("Not Sorted")).toBeVisible();
      await expect(page.locator(".sc-kv-row")).toHaveCount(3);

      // Equal height for the two bottom cards on desktop
      const bottomBoxes = await page
        .locator(".sc-two-col > .sc-panel")
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
      expect(bottomBoxes).toHaveLength(2);
      expect(Math.abs((bottomBoxes[0] ?? 0) - (bottomBoxes[1] ?? 0))).toBeLessThanOrEqual(1);

      const cspViolations = await page.evaluate(() => window.__cspViolations ?? []);
      expect(cspViolations).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  test("renders clean empty state when no scan data exists", async ({ page }) => {
    const srv = await startIsolatedScansServer(false);
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${srv.url}/#scans`);
      await expect(page.getByText("No scan runs logged yet.")).toBeVisible();
      await expect(
        page.getByText(
          "No source health data yet. The daily scan writes the portal health ledger.",
        ),
      ).toBeVisible();
      await expect(
        page.getByText("No job boards configured in your Portals file yet."),
      ).toBeVisible();
      await expect(page.getByText("No log lines yet.")).toBeVisible();
    } finally {
      await srv.close();
    }
  });

  test("has zero horizontal overflow on 390x844 mobile viewport", async ({ page }) => {
    const srv = await startIsolatedScansServer(true);
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${srv.url}/#scans`);
      await expect(page.getByRole("heading", { level: 1, name: "Scans" })).toBeVisible();
      await expect(page.getByText("Beacon Systems").first()).toBeVisible();
      await expect(page.getByText("Career Track")).toBeVisible();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(1);
    } finally {
      await srv.close();
    }
  });
});
