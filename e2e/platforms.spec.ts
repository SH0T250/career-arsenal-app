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

async function startIsolatedPlatformsServer(seeded = true) {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-platforms-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });

  if (seeded) {
    writeFileSync(
      join(dataRoot, "data", "gig-platforms.json"),
      JSON.stringify({
        checked: "2026-12-18",
        guide: {
          checked: "2026-12-18",
          status: "Check onboarding availability before spending hours on qualification tests.",
          method: "Scores reflect community reports on pay reliability and task availability.",
        },
        ai: [
          {
            id: "beacon-eval",
            name: "Beacon Eval",
            url: "https://beacon-eval.example.com/",
            kind: "AI response rating",
            rating: 4.3,
            evidence: "18 worker reports",
            priority: 1,
            what: "Structured rubric grading for technical and general prompts.",
            howIn: "Timed qualification assessment.",
            pay: "$25 to $45/hr depending on track.",
            steady: "Consistent weekday queues.",
            take: "Best first pick for steady flexible work.",
            redditGood: ["Clear rubrics", "Reliable weekly payouts"],
            redditBad: ["Strict quality reviews"],
            warn: "Keep your accuracy above 90 percent during onboarding.",
            sources: ["https://www.reddit.com/r/workonline/comments/demo1"],
          },
          {
            id: "harbor-tasks",
            name: "Harbor Tasks",
            url: "https://harbor-tasks.example.com/",
            kind: "Data labeling",
            rating: null,
            ratingNote: "Not rated",
            what: "Short labeling sprints for multimodal datasets.",
            take: "Worth watching for domain-specific batches.",
          },
        ],
        local: [
          {
            id: "upwork-demo",
            name: "Upwork",
            url: "https://www.upwork.com/",
            kind: "Freelance marketplace",
            what: "Fixed-price and hourly remote client contracts.",
            searches: [
              { label: "Operations consulting", url: "https://www.upwork.com/nx/search/jobs/" },
            ],
          },
        ],
      }),
    );

    const recentDate = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    writeFileSync(
      join(dataRoot, "data", "scan-history.tsv"),
      [
        "url\tfirst_seen\ttitle\tcompany\tlocation",
        "https://demo.craigslist.org/cpg/d/site-audit/1001.html\t" +
          recentDate +
          "\tWeekend commercial site photo audit\tCraigslist\tMetro Area",
      ].join("\n") + "\n",
    );
  }

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  const liveHub = createLiveHub();
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      actionQueue: { db: wsDb.db, liveHub },
      platforms: { db: wsDb.db, dataRoot, liveHub },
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

test.describe("Platforms page", () => {
  test("renders comparison table, filter chips, status persistence, and Craigslist feed with zero CSP errors", async ({
    page,
  }) => {
    const srv = await startIsolatedPlatformsServer(true);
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
      await page.goto(srv.url + "/#platforms");
      await expect(page).toHaveTitle("Platforms | Career Arsenal");
      await expect(page.getByRole("heading", { name: "Platforms", exact: true })).toBeVisible();
      await expect(page.locator(".pf-cmp tbody tr")).toHaveCount(2);
      await expect(page.locator(".pf-cl li")).toHaveCount(1);

      // Filter by Shortlist
      await page.locator('button[data-pfshow="short"]').click();
      await expect(page.locator(".pf-cmp tbody tr")).toHaveCount(1);
      await expect(page.locator(".pf-cmp tbody")).toContainText("Beacon Eval");

      // Switch back to All and update status
      await page.locator('button[data-pfshow="all"]').click();
      const select = page.locator('select[data-pf-status="beacon-eval"]');
      await select.selectOption("active");
      await expect(page.locator(".pf-toast-ok")).toContainText("Status saved.");

      // Reload and confirm persistence
      await page.reload();
      await expect(page.locator('select[data-pf-status="beacon-eval"]')).toHaveValue("active");

      // Filter by Joined
      await page.locator('button[data-pfshow="joined"]').click();
      await expect(page.locator(".pf-cmp tbody tr")).toHaveCount(1);

      // Mobile hides wide comparison table and stacks cards
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.locator(".pf-cmp-wrap")).toBeHidden();
      await expect(page.locator(".pf-card").first()).toBeVisible();

      const csp = await page.evaluate(() => window.__cspViolations ?? []);
      expect(csp).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  test("renders clean empty state when no platforms file exists", async ({ page }) => {
    const srv = await startIsolatedPlatformsServer(false);
    try {
      await page.goto(srv.url + "/#platforms");
      await expect(page.locator(".pf-empty")).toContainText("No platforms are configured");
    } finally {
      await srv.close();
    }
  });
});
