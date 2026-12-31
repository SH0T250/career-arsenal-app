import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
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
const LOCAL_URL = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//;

function writeRel(root: string, rel: string, content: string): void {
  const full = join(root, ...rel.split("/"));
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

async function startDocumentsServer(
  opts: {
    configured?: boolean;
    extraCount?: number;
    platform?: NodeJS.Platform;
  } = {},
) {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-docs-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });
  mkdirSync(join(dataRoot, "jds"), { recursive: true });
  mkdirSync(join(dataRoot, "interview-prep"), { recursive: true });
  mkdirSync(join(dataRoot, "output"), { recursive: true });

  const rows: string[] = [
    "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
    "|---|------|---------|-----|------|-------|--------|-----|--------|-------|",
    "| 1 | 2026-11-03 | Northwind Labs | Direct | Platform Engineer | 4.4/5 | Applied | yes | [1](../reports/001-northwind-labs-2026-11-03.md) | Applied directly |",
    "| 2 | 2026-11-08 | Paper Lantern Studio | Direct | Product Analyst | 4.2/5 | Interview | yes | [2](../reports/002-paper-lantern-studio-2026-11-08.md) | Screening scheduled |",
    "| 3 | 2026-11-12 | Blue Heron Analytics | Board | Data Engineer | 3.9/5 | Evaluated | yes | [3](../reports/003-blue-heron-analytics-2026-11-12.md) | Ready to submit |",
  ];

  const extra = opts.extraCount ?? 0;
  for (let i = 4; i < 4 + extra; i += 1) {
    const pad = String(i).padStart(3, "0");
    const slug = `fictional-co-${pad}`;
    rows.push(
      `| ${i} | 2026-10-15 | Fictional Co ${pad} | Board | Operations Lead | 3.8/5 | Evaluated | yes | [${i}](../reports/${pad}-${slug}-2026-10-15.md) | Staged |`,
    );
    writeRel(dataRoot, `reports/${pad}-${slug}-2026-10-15.md`, `# Report ${pad}\n`);
    if (opts.configured !== false) {
      writeRel(
        dataRoot,
        `packets/Not Yet Applied/Fictional Co ${pad}/${pad}-${slug}-2026-10-15.md`,
        `# Report ${pad}\n`,
      );
    }
  }

  writeRel(dataRoot, "data/applications.md", rows.join("\n") + "\n");
  writeRel(
    dataRoot,
    "reports/001-northwind-labs-2026-11-03.md",
    "# Northwind Labs Evaluation\nURL: https://example.com/northwind\n",
  );
  writeRel(
    dataRoot,
    "reports/002-paper-lantern-studio-2026-11-08.md",
    "# Paper Lantern Evaluation\n",
  );
  writeRel(dataRoot, "reports/003-blue-heron-analytics-2026-11-12.md", "# Blue Heron Evaluation\n");
  writeRel(dataRoot, "jds/001-northwind-labs.md", "# Platform Engineer JD\n");
  writeRel(dataRoot, "interview-prep/paper-lantern-studio.md", "# Interview Prep\n");
  writeRel(dataRoot, "output/cv-001-northwind.pdf", "%PDF-1.4 resume");
  writeRel(dataRoot, "output/northwind-cover.pdf", "%PDF-1.4 cover");
  writeRel(dataRoot, "output/cv-002-paper-lantern.pdf", "%PDF-1.4 resume");
  writeRel(dataRoot, "output/cv-003-blue-heron.pdf", "%PDF-1.4 resume");

  writeRel(
    dataRoot,
    "data/pdf-index.tsv",
    [
      "report\tcv\tcover",
      "1\tcv-001-northwind.pdf\tnorthwind-cover.pdf",
      "2\tcv-002-paper-lantern.pdf\t-",
      "3\tcv-003-blue-heron.pdf\t-",
    ].join("\n"),
  );

  if (opts.configured !== false) {
    writeRel(
      dataRoot,
      "config/profile.yml",
      "packet_mirror:\n  dir: packets\n  staging: Not Yet Applied\n",
    );
    writeRel(dataRoot, "packets/Northwind Labs/cv-001-northwind.pdf", "%PDF-1.4 resume");
    writeRel(dataRoot, "packets/Northwind Labs/northwind-cover.pdf", "%PDF-1.4 cover");
    writeRel(dataRoot, "packets/Northwind Labs/001-northwind-labs.md", "# JD\n");
    writeRel(dataRoot, "packets/Northwind Labs/001-northwind-labs-2026-11-03.md", "# Report\n");
    writeRel(dataRoot, "packets/Paper Lantern Studio/cv-002-paper-lantern.pdf", "%PDF-1.4 resume");
    writeRel(
      dataRoot,
      "packets/Paper Lantern Studio/interview-prep-paper-lantern-studio.md",
      "# Interview Prep\n",
    );
    writeRel(
      dataRoot,
      "packets/Paper Lantern Studio/002-paper-lantern-studio-2026-11-08.md",
      "# Report\n",
    );
    writeRel(
      dataRoot,
      "packets/Not Yet Applied/Blue Heron Analytics/cv-003-blue-heron.pdf",
      "%PDF-1.4 resume",
    );
    writeRel(
      dataRoot,
      "packets/Not Yet Applied/Blue Heron Analytics/003-blue-heron-analytics-2026-11-12.md",
      "# Report\n",
    );
  }

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
  const liveHub = createLiveHub();

  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      actionQueue: { db: wsDb.db, liveHub },
      applications: { db: wsDb.db },
      documents: {
        db: wsDb.db,
        dataRoot,
        liveHub,
        platform: opts.platform ?? "linux",
      },
      getStatus: () => ({
        ok: true,
        live: !liveHub.closed,
        dbReady: wsDb.db.isOpen,
        watchedCount: 1,
        lastChangeAt: liveHub.lastChangeAt,
      }),
    }),
    onBeforeClose: () => liveHub.close(),
    onAfterClose: () => wsDb.close(),
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    liveHub,
    close: async () => {
      await server.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.__cspViolations?.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
});

test.describe("Documents page", () => {
  test("renders clean unconfigured state when packet_mirror.dir is not set", async ({ page }) => {
    const srv = await startDocumentsServer({ configured: false });
    try {
      await page.goto(`${srv.baseUrl}/#documents`);
      await expect(page).toHaveTitle("Documents | Career Arsenal");
      await expect(page.getByTestId("doc-unconfigured")).toBeVisible();
      await expect(page.getByTestId("doc-unconfigured")).toContainText("packet_mirror.dir");
      await expect(page.getByTestId("doc-open-root")).toBeDisabled();
      expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  test("filters, searches, sorts, opens packet files, navigates to Role details, and shows 501 toast on unsupported platforms", async ({
    page,
  }) => {
    const srv = await startDocumentsServer({ configured: true, platform: "freebsd" });
    const requests: string[] = [];
    page.on("request", (req) => requests.push(req.url()));
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${srv.baseUrl}/#documents`);

      await expect(page.locator("#doc-count")).toHaveText("3");
      await expect(page.locator(".doc-card")).toHaveCount(3);
      await expect(page.getByTestId("doc-card-1")).toContainText("Northwind Labs");
      await expect(page.getByTestId("doc-card-1")).toContainText("Tailored resume");
      await expect(page.getByTestId("doc-card-1")).toContainText("Cover letter");
      await expect(page.getByTestId("doc-card-1")).toContainText("Job description");
      await expect(page.getByTestId("doc-card-1")).toContainText("Evaluation report");

      // Filter chips
      await page.locator('[data-doc-filter="applied"]').click();
      await expect(page.locator(".doc-card")).toHaveCount(2);

      await page.locator('[data-doc-filter="staged"]').click();
      await expect(page.locator(".doc-card")).toHaveCount(1);
      await expect(page.getByTestId("doc-card-3")).toContainText(
        "Not Yet Applied / Blue Heron Analytics",
      );

      await page.locator('[data-doc-filter="prep"]').click();
      await expect(page.locator(".doc-card")).toHaveCount(1);
      await expect(page.getByTestId("doc-card-2")).toContainText("Interview prep");

      await page.locator('[data-doc-filter="all"]').click();
      await expect(page.locator(".doc-card")).toHaveCount(3);

      // Sort by company A to Z
      await page.locator("#doc-sort").selectOption("company");
      const companies = await page.locator(".doc-card .doc-h b").allTextContents();
      expect(companies).toEqual(["Blue Heron Analytics", "Northwind Labs", "Paper Lantern Studio"]);

      // Search
      await page.locator("#doc-search").fill("Northwind");
      await expect(page.locator(".doc-card")).toHaveCount(1);
      await page.locator("#doc-search").fill("");
      await expect(page.locator(".doc-card")).toHaveCount(3);

      // Packet file streams cleanly over /packet?f=
      const href = await page
        .getByTestId("doc-card-1")
        .locator(".doc-file.f-cv")
        .getAttribute("href");
      expect(href).toMatch(/^\/packet\?f=/);
      const pdfRes = await page.request.get(`${srv.baseUrl}${href}`);
      expect(pdfRes.status()).toBe(200);
      expect(pdfRes.headers()["content-type"]).toBe("application/pdf");

      // Open folder on unsupported platform surfaces clean 501 toast
      await page.getByTestId("doc-open-root").click();
      await expect(page.locator("#doc-toast")).toBeVisible();
      await expect(page.locator("#doc-toast")).toContainText("not supported");

      // Keyboard focus stays on filter chip across live refresh
      const appliedChip = page.locator('[data-doc-filter="applied"]');
      await appliedChip.focus();
      srv.liveHub.broadcastRefresh();
      await expect(appliedChip).toBeFocused();

      // Role details link routes to #applications/1
      await page.getByTestId("doc-card-1").getByRole("link", { name: "Role details" }).click();
      await expect(page).toHaveURL(/#applications\/1$/);

      for (const reqUrl of requests) {
        expect(reqUrl).toMatch(LOCAL_URL);
      }
      expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  test("clamps cards with Show more and Show less and lays out cleanly on 390x844 mobile", async ({
    page,
  }) => {
    const srv = await startDocumentsServer({ configured: true, extraCount: 32 });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${srv.baseUrl}/#documents`);
      await expect(page.locator("#doc-count")).toHaveText("35");
      await expect(page.locator(".doc-card")).toHaveCount(30);
      await expect(page.locator("#doc-more")).toHaveText("Show 5 more of 5");
      await page.locator("#doc-more").click();
      await expect(page.locator(".doc-card")).toHaveCount(35);
      await expect(page.locator("#doc-more")).toHaveText("Show less");
      await page.locator("#doc-more").click();
      await expect(page.locator(".doc-card")).toHaveCount(30);

      // Mobile single-column layout with zero horizontal overflow
      await page.setViewportSize({ width: 390, height: 844 });
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
      const gridCols = await page
        .locator("#doc-grid")
        .evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
      expect(gridCols).toBe(1);
      expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
    } finally {
      await srv.close();
    }
  });
});
