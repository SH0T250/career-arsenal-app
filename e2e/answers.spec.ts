import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { applyAnswerAction } from "../arsenal/src/answers/bank.ts";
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
const demoDir = join(repoRoot, "demo");

async function startIsolatedAnswersServer() {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-answers-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "config"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });
  cpSync(join(demoDir, "data"), join(dataRoot, "data"), { recursive: true });
  cpSync(join(demoDir, "reports"), join(dataRoot, "reports"), { recursive: true });
  writeFileSync(
    join(dataRoot, "config", "profile.yml"),
    [
      "name: Quinn Hale",
      "application_defaults:",
      "  screener_answers:",
      "    legally_authorized_to_work_in_us: true",
      "    requires_visa_sponsorship_now_or_future: false",
      "    willing_to_relocate: false",
      "  salary_answer:",
      "    anchor: '$110,000'",
    ].join("\n"),
  );
  writeFileSync(
    join(dataRoot, "reports", "002-beacon-health-2026-11-05.md"),
    [
      "# 002 Beacon Health, Product Analyst",
      "",
      "## Application Answers",
      "",
      "**Date:** 2026-11-05",
      "**State:** submitted",
      "",
      "### Selections made",
      "",
      "1. **Years of SQL experience:** 6 years",
      "2. **Requires visa sponsorship:** No",
      "",
      "### Other field values",
      "",
      "1. **Earliest start date:** LEFT BLANK: needs user",
      "",
    ].join("\n"),
  );

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
  applyAnswerAction(wsDb.db, {
    action: "need",
    question: "Are you comfortable with quarterly travel?",
    row: 2,
    company: "Beacon Health",
  });
  applyAnswerAction(wsDb.db, {
    action: "learn",
    question: "Do you hold a PMP certification?",
    answer: "No",
    row: 1,
    company: "Northwind Labs",
  });

  const liveHub = createLiveHub();
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      actionQueue: { db: wsDb.db, liveHub },
      applications: { db: wsDb.db },
      answers: { db: wsDb.db, dataRoot, liveHub },
      getStatus: () => ({
        ok: true,
        live: !liveHub.closed,
        dbReady: wsDb.db.isOpen,
        watchedCount: 1,
        lastChangeAt: liveHub.lastChangeAt,
      }),
    }),
    onBeforeClose: () => {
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

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.__cspViolations?.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
});

test("Answers page: save, approve, update, delete, learned prefill, hide, and zero CSP violations", async ({
  page,
}) => {
  const srv = await startIsolatedAnswersServer();
  try {
    await page.goto(`${srv.url}/#answers`);
    await expect(page.getByRole("heading", { name: "Answers", level: 1 })).toBeVisible();

    // Nav badge reflects 2 open questions (1 needed + 1 review).
    await expect(page.locator("#nbAnswers")).toHaveText("2");

    // Static rules and EEO guide render.
    await expect(
      page.getByRole("heading", { name: "What the agent can and can't do" }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: "About the EEO questions" })).toBeVisible();

    // Standing answers from profile.yml + EEO defaults render.
    await expect(page.getByRole("heading", { name: /From your profile/ })).toBeVisible();
    await expect(page.getByText("Protected veteran status")).toBeVisible();

    // Save an answer in Needs your answer queue.
    const travelInput = page.getByLabel("Answer for: Are you comfortable with quarterly travel?");
    await travelInput.fill("Yes, up to 15%");
    await travelInput.locator("..").getByRole("button", { name: "Save" }).click();
    await expect(page.locator("#nbAnswers")).toHaveText("1");

    // Approve the review item.
    const pmpInput = page.getByLabel("Answer for: Do you hold a PMP certification?");
    await pmpInput.locator("..").getByRole("button", { name: "Approve" }).click();
    await expect(page.locator("#nbAnswers")).toBeHidden();
    await expect(page.getByText("Nothing waiting.")).toBeVisible();

    // Learned section: prefill from "Save an answer", add it, and hide another.
    await expect(page.getByText("Years of SQL experience")).toBeVisible();
    await page
      .locator("tr", { hasText: "Years of SQL experience" })
      .getByRole("button", { name: "Save an answer" })
      .click();
    await expect(page.getByLabel("New question")).toHaveValue("Years of SQL experience");
    await page.locator("#abAdd").getByRole("button", { name: "Add" }).click();
    await expect(page.getByLabel("Answer for: Years of SQL experience")).toHaveValue("6 years");

    // Update a saved answer.
    const sqlInput = page.getByLabel("Answer for: Years of SQL experience");
    await sqlInput.fill("7 years");
    await sqlInput.locator("..").getByRole("button", { name: "Update" }).click();
    await expect(page.getByLabel("Answer for: Years of SQL experience")).toHaveValue("7 years");

    // Delete a saved answer.
    await sqlInput.locator("..").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByLabel("Answer for: Years of SQL experience")).toHaveCount(0);

    // Hide a learned question.
    await page
      .locator("tr", { hasText: "Earliest start date" })
      .getByRole("button", { name: "Hide" })
      .click();
    await expect(page.getByText("Earliest start date")).toHaveCount(0);

    // Toggle "All" in Learned from your applications.
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(
      page.getByText("Visa sponsorship (H-1B or other), now or future").first(),
    ).toBeVisible();

    const violations = await page.evaluate(() => window.__cspViolations ?? []);
    expect(violations).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("Answers page: approving a multi-line learned answer keeps its line breaks", async ({
  page,
}) => {
  const srv = await startIsolatedAnswersServer();
  const multi = "Led a rollout across three sites.\nOwned the schedule and the budget.";
  try {
    // The agent logs a learned answer through the CLI path, which the dashboard POST does not expose.
    const seedDb = openWorkspaceDatabase({ dataRoot: srv.dataRoot, engineDir });
    try {
      const res = applyAnswerAction(seedDb.db, {
        action: "learn",
        question: "Describe a project you led.",
        answer: multi,
      });
      expect(res.ok).toBe(true);
    } finally {
      seedDb.close();
    }

    await page.goto(srv.url + "/#answers");
    const field = page.getByLabel("Answer for: Describe a project you led.");
    await expect(field).toHaveJSProperty("tagName", "TEXTAREA");
    await expect(field).toHaveValue(multi);

    // A single-line learned answer still uses the original text input.
    await expect(page.getByLabel("Answer for: Do you hold a PMP certification?")).toHaveJSProperty(
      "tagName",
      "INPUT",
    );

    await field.locator("..").getByRole("button", { name: "Approve" }).click();
    const saved = page.getByLabel("Answer for: Describe a project you led.");
    await expect(saved).toHaveJSProperty("tagName", "TEXTAREA");
    await expect(saved).toHaveValue(multi);

    await page.reload();
    await expect(page.getByLabel("Answer for: Describe a project you led.")).toHaveValue(multi);

    const bank = await page.request.get(srv.url + "/api/answers");
    const body = (await bank.json()) as { saved: { question: string; answer: string }[] };
    expect(body.saved.find((e) => e.question === "Describe a project you led.")?.answer).toBe(
      multi,
    );

    const violations = await page.evaluate(() => window.__cspViolations ?? []);
    expect(violations).toEqual([]);
  } finally {
    await srv.close();
  }
});
