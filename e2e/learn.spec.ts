import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { applyLearnAction } from "../arsenal/src/learn/store.ts";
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
const demoDir = join(repoRoot, "demo");

async function startIsolatedLearnServer(seeded = true) {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-learn-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data", "cache"), { recursive: true });
  mkdirSync(join(dataRoot, "config"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });
  cpSync(join(demoDir, "data"), join(dataRoot, "data"), { recursive: true });
  cpSync(join(demoDir, "reports"), join(dataRoot, "reports"), { recursive: true });
  cpSync(join(demoDir, "cv.md"), join(dataRoot, "cv.md"));

  // Always seed a fresh awesome index cache so Playwright never hits external GitHub.
  writeFileSync(
    join(dataRoot, "data", "cache", "awesome-index.json"),
    JSON.stringify({
      at: new Date().toISOString(),
      source: "https://github.com/sindresorhus/awesome",
      lists: [
        {
          section: "Learn",
          name: "Free Programming Books",
          url: "https://github.com/EbookFoundation/free-programming-books",
          desc: "Freely available programming books and guides",
        },
        {
          section: "Business",
          name: "Product Management",
          url: "https://github.com/dend/awesome-product-management",
          desc: "Curated list of product management resources",
        },
        {
          section: "Platforms",
          name: "Kubernetes",
          url: "https://github.com/ramitsurana/awesome-kubernetes",
          desc: "Container orchestration guides and tools",
        },
      ],
    }),
  );

  if (seeded) {
    writeFileSync(
      join(dataRoot, "reports", "002-beacon-cloud-2026-11-05.md"),
      [
        "# 002 Beacon Cloud, Platform Engineer",
        "",
        "## Machine Summary",
        "```yaml",
        "hard_stops:",
        "  - Kubernetes",
        "soft_gaps:",
        "  - Terraform",
        "  - OpenTelemetry",
        "```",
      ].join("\n"),
    );

    writeFileSync(
      join(dataRoot, "data", "study-plan.json"),
      JSON.stringify({ blocks: [{ start: "19:30", end: "20:30" }] }),
    );

    writeFileSync(
      join(dataRoot, "data", "certifications.json"),
      JSON.stringify({
        checked: "2026-12-18",
        certs: [
          {
            id: "kcna",
            name: "Kubernetes and Cloud Native Associate (KCNA)",
            issuer: "CNCF",
            kind: "proctored",
            cost: "$250",
            format: "Online proctored multiple-choice",
            fit: "Covers Kubernetes fundamentals requested in target postings",
            plan: "Official curriculum + practice tests",
            url: "https://training.linuxfoundation.org/certification/kubernetes-cloud-native-associate/",
          },
          {
            id: "otel-basics",
            name: "OpenTelemetry Fundamentals",
            issuer: "Linux Foundation",
            kind: "free",
            cost: "Free",
            format: "Self-paced online course",
            fit: "Builds practical tracing and metrics literacy",
            plan: "Complete in one weekend",
            url: "https://training.linuxfoundation.org/",
          },
        ],
      }),
    );
  }

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });

  if (seeded) {
    applyLearnAction(wsDb.db, {
      action: "addTopic",
      name: "Kubernetes",
      why: "Asked for in 1 of your evaluated postings",
    });
    applyLearnAction(wsDb.db, {
      action: "setPath",
      topic: "kubernetes",
      steps: [
        {
          title: "Complete official Kubernetes basics tutorial",
          url: "https://kubernetes.io/docs/tutorials/kubernetes-basics/",
          kind: "course",
        },
        {
          title: "Deploy a local cluster with kind and write a Deployment manifest",
          url: "https://kind.sigs.k8s.io/",
          kind: "project",
        },
      ],
    });
  }

  const liveHub = createLiveHub();
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      learn: { db: wsDb.db, dataRoot, liveHub },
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

test("Learn page renders Up next, paths, gaps, certifications, awesome search, and mutations with zero CSP violations", async ({
  page,
}) => {
  const srv = await startIsolatedLearnServer(true);
  try {
    await page.addInitScript(() => {
      window.__cspViolations = [];
      window.addEventListener("securitypolicyviolation", (event) => {
        window.__cspViolations?.push(`${event.violatedDirective}:${event.blockedURI}`);
      });
    });

    await page.goto(`${srv.url}/#learn`);
    await expect(page.getByRole("heading", { level: 1, name: "Learn" })).toBeVisible();

    // Up next banner with study time and Mark done button
    await expect(page.getByText("Tonight 7:30 PM to 8:30 PM")).toBeVisible();
    await expect(page.getByRole("button", { name: "Mark done" })).toBeVisible();

    // Mark done advances next step
    await page.getByRole("button", { name: "Mark done" }).click();
    await expect(page.getByText("1 of 2")).toBeVisible();
    await expect(
      page.locator(".ln-next").getByText("Deploy a local cluster with kind"),
    ).toBeVisible();

    // Skill gaps: Kubernetes is On your path, Terraform has Start a path
    await expect(page.locator(".ln-gaps").getByText("On your path")).toBeVisible();
    const terraformRow = page.locator(".ln-gaps li", { hasText: "Terraform" });
    await terraformRow.getByRole("button", { name: "Start a path" }).click();
    await expect(terraformRow.getByText("On your path")).toBeVisible();

    // Add a custom topic and remove it
    await page.locator("#lnAddName").fill("System Design");
    await page.getByRole("button", { name: "Add topic" }).click();
    const sdHeader = page.locator(".ln-th", { hasText: "System Design" });
    await expect(sdHeader).toBeVisible();
    await sdHeader.click();
    await expect(page.getByRole("button", { name: "Remove topic" })).toBeVisible();
    await page.getByRole("button", { name: "Remove topic" }).click();
    await expect(sdHeader).toHaveCount(0);

    // Certifications filter pills + status save
    await expect(page.locator(".ln-certs tbody tr")).toHaveCount(2);
    await page.getByRole("button", { name: "Proctored exams" }).click();
    await expect(page.locator(".ln-certs tbody tr")).toHaveCount(1);
    await page.getByRole("button", { name: "All" }).click();
    await expect(page.locator(".ln-certs tbody tr")).toHaveCount(2);
    const certSelect = page.getByLabel("Status for Kubernetes and Cloud Native Associate (KCNA)");
    await certSelect.selectOption("passed");
    await expect(page.locator(".ln-certs tbody tr.ln-passed")).toHaveCount(1);

    // Awesome lists search
    await expect(page.locator(".ln-aw li")).toHaveCount(2); // Learn + Business by default
    await page.locator("#lnQ").fill("kubernetes");
    await expect(page.locator(".ln-aw li")).toHaveCount(1);
    await expect(page.locator(".ln-aw")).toContainText("Kubernetes");

    const violations = await page.evaluate(() => window.__cspViolations ?? []);
    expect(violations).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("Learn page renders clean empty state and mobile 390px layout with zero horizontal overflow", async ({
  page,
}) => {
  const srv = await startIsolatedLearnServer(false);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${srv.url}/#learn`);
    await expect(page.getByRole("heading", { level: 1, name: "Learn" })).toBeVisible();
    await expect(page.getByText("No topics yet.")).toBeVisible();
    await expect(page.getByText("No gaps found yet.")).toBeVisible();
    await expect(page.getByText("No certifications loaded yet.")).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  } finally {
    await srv.close();
  }
});
