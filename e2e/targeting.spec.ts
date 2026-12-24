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

async function startIsolatedTargetingServer(seeded = true) {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-targeting-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "modes"), { recursive: true });
  mkdirSync(join(dataRoot, "config"), { recursive: true });

  if (seeded) {
    writeFileSync(
      join(dataRoot, "config", "profile.yml"),
      [
        "identity:",
        "  target_roles:",
        "    - Staff Platform Engineer",
        "    - Product Analyst",
        "  location_flexibility: Remote US",
        "compensation:",
        '  target_range: "$145k - $180k"',
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(dataRoot, "portals.yml"),
      [
        "queries:",
        "  - name: Platform Remote",
        "    query: platform engineer remote",
        "    enabled: true",
        "  - name: Data Systems",
        "    query: data systems remote",
        "    enabled: true",
        "companies:",
        "  - name: Northwind Labs",
        "    enabled: true",
        "  - name: Paper Lantern Studio",
        "    enabled: false",
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(dataRoot, "modes", "_profile.md"),
      "# Platform Track Profile\nFocus on reliable infrastructure and developer tooling.\n",
      "utf8",
    );
    writeFileSync(
      join(dataRoot, "modes", "_brief.md"),
      [
        "# Triage Brief",
        "## Target Archetypes",
        "- Staff Platform Engineer",
        "- Principal Infrastructure Engineer",
        "## Comp Strategy",
        "- Base target $145k to $180k",
        "## Hard DQ",
        "- Unpaid trials or full on-site outside metro",
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(dataRoot, "config", "search-profiles.yml"),
      [
        "core:",
        "  label: Core Engineering",
        "  description: Platform and backend systems roles.",
        "  title_keywords:",
        "    - word:platform",
        "    - stem:infra",
        "  title_exclude:",
        "    - intern",
        "  company_keywords:",
        "    - Northwind",
      ].join("\n") + "\n",
      "utf8",
    );
  }

  const workspaceDb = openWorkspaceDatabase({ dataRoot, engineDir }, process.env);
  const liveHub = createLiveHub();
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      actionQueue: { db: workspaceDb.db, liveHub },
      targeting: { dataRoot, liveHub },
    }),
  });

  return {
    url: server.url,
    async close() {
      liveHub.close();
      await server.close();
      workspaceDb.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test.describe("Targeting page", () => {
  test("renders summary, presets, editor, and grading rules with zero errors or CSP violations", async ({
    page,
  }) => {
    const srv = await startIsolatedTargetingServer(true);
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener("securitypolicyviolation", (event) => {
        window.__cspViolations?.push(`${event.violatedDirective} ${event.blockedURI}`);
      });
    });

    try {
      await page.goto(`${srv.url}/#targeting`);
      await expect(page).toHaveTitle("Targeting | Career Arsenal");
      await expect(page.locator("#tg-title")).toHaveText("Targeting");
      await expect(page.locator(".tg-big")).toHaveText("No Active Preset");
      await expect(page.locator(".tg-kv")).toContainText("$145k - $180k");
      await expect(page.locator(".tg-kv")).toContainText("Remote US");
      await expect(page.locator(".tg-kv")).toContainText("1 of 2");
      await expect(page.locator(".tg-rules-host")).toContainText("How Postings Are Graded");
      await expect(page.locator("#tg-editor-title")).toHaveText("Parameter Editor");
      await expect(page.locator(".tg-pill-tab")).toHaveText(["Profile", "Triage Brief", "Portals"]);
      await expect(page.locator(".tg-kv")).toContainText("Comp Target");
      await expect(page.locator(".tg-kv")).toContainText("Active Search Queries");
      await expect(page.locator(".tg-kv")).toContainText("Active Company Boards");
      await expect(page.locator("#tg-reset-btn")).toHaveText("Reset Live Files to Active Preset");
      await expect(page.locator("#tg-preset-name")).toHaveAttribute(
        "placeholder",
        "New preset name",
      );
      await expect(page.locator(".tg-page")).not.toContainText("_profile.md)");
      await expect(page.locator(".tg-rules-host")).toContainText("Career Track");
      await expect(page.locator(".tg-rules-host")).toContainText("Core Engineering");
      await expect(page.locator(".tg-rules-host")).toContainText("Target Archetypes");

      // Save preset A and verify input clears.
      await page.fill("#tg-preset-name", "Platform Track");
      await page.click("#tg-save-form button[type=submit]");
      await expect(page.locator(".tg-big")).toHaveText("Platform Track");
      await expect(page.locator("#tg-preset-name")).toHaveValue("");

      // Edit _profile.md and save as preset B (activates B without corrupting A).
      const editor = page.locator("#tg-editor-input");
      await expect(editor).toHaveValue(/Platform Track Profile/);
      await editor.fill("# Data Track Profile\nFocus on analytics pipelines.\n");
      await page.click('button:has-text("Save File")');
      await expect(page.locator(".tg-toast")).toContainText("Saved the Profile file.");

      await page.fill("#tg-preset-name", "Data Track");
      await page.click("#tg-save-form button[type=submit]");
      await expect(page.locator(".tg-big")).toHaveText("Data Track");

      // Switch back to Platform Track and verify A's original _profile.md is restored.
      page.once("dialog", (dialog) => dialog.accept());
      await page.click('button[data-preset-switch="platform-track"]');
      await expect(page.locator(".tg-big")).toHaveText("Platform Track");
      await expect(editor).toHaveValue(/Platform Track Profile/);
      await expect(page.locator(".tg-history")).toContainText("Platform Track");

      // Clicking the already-selected tab must NOT discard unsaved edits.
      await editor.fill("# Unsaved Draft\n");
      await page.click('button[data-file="modes/_profile.md"]');
      await expect(editor).toHaveValue("# Unsaved Draft\n");

      // Safe-switch guard: dirty editor + cancelled confirm keeps current file and text.
      page.once("dialog", (dialog) => dialog.dismiss());
      await page.click('button[data-file="modes/_brief.md"]');
      await expect(editor).toHaveValue("# Unsaved Draft\n");
      await expect(page.locator('button[data-file="modes/_profile.md"]')).toHaveAttribute(
        "aria-selected",
        "true",
      );

      // Accept confirm switches to _brief.md.
      page.once("dialog", (dialog) => dialog.accept());
      await page.click('button[data-file="modes/_brief.md"]');
      await expect(editor).toHaveValue(/Target Archetypes/);

      // XSS-safe preset name renders as plain text.
      await page.fill("#tg-preset-name", "<img src=x onerror=alert(1)>");
      await page.click("#tg-save-form button[type=submit]");
      await expect(page.locator(".tg-presets")).toContainText("<img src=x onerror=alert(1)>");

      // Check populated mobile layout with history has zero horizontal overflow.
      await page.setViewportSize({ width: 390, height: 844 });
      const populatedOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(populatedOverflow).toBeLessThanOrEqual(0);

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  test("renders clean empty state and mobile layout without horizontal overflow", async ({
    page,
  }) => {
    const srv = await startIsolatedTargetingServer(false);
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${srv.url}/#targeting`);
      await expect(page.locator(".tg-big")).toHaveText("No Active Preset");
      await expect(page.locator("#tg-reset-btn")).toBeDisabled();
      await expect(page.locator(".tg-rules-host")).toContainText("No search profiles yet");
      await expect(page.locator(".tg-rules-host")).toContainText(
        "No scoring sections in the Triage Brief yet",
      );

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
      expect(consoleErrors).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  test("two-tab guard blocks reset after background refresh or unrelated file save", async ({
    browser,
  }) => {
    const srv = await startIsolatedTargetingServer(true);
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    try {
      await pageA.goto(`${srv.url}/#targeting`);
      await expect(pageA.locator("#tg-editor-input")).toHaveValue(/Platform Track Profile/);

      // Save an initial preset so Reset is enabled in both tabs.
      await pageA.fill("#tg-preset-name", "Baseline Track");
      await pageA.click("#tg-save-form button[type=submit]");
      await expect(pageA.locator(".tg-big")).toHaveText("Baseline Track");

      await pageB.goto(`${srv.url}/#targeting`);
      await expect(pageB.locator("#tg-editor-input")).toHaveValue(/Platform Track Profile/);

      // Case 1 (H1): Tab A is clean and unfocused on _profile.md; Tab B edits _brief.md.
      // Wait deterministically for Tab A's SSE-triggered file reload to finish, then confirm
      // Reset still returns 409.
      await pageB.click('button[data-file="modes/_brief.md"]');
      await expect(pageB.locator("#tg-editor-input")).toHaveValue(/Target Archetypes/);
      await pageB.locator("#tg-editor-input").fill("# Tab B Brief v1\n");
      const sseReloadA = pageA.waitForResponse(
        (res) =>
          res.url().includes("/api/presets/file?name=") &&
          res.request().method() === "GET" &&
          res.status() === 200,
      );
      await pageB.click('button:has-text("Save File")');
      await expect(pageB.locator(".tg-toast")).toContainText("Saved the Triage Brief file.");
      await sseReloadA;
      await expect(pageA.locator("#tg-reset-btn")).toBeEnabled();

      pageA.once("dialog", (dialog) => dialog.accept());
      await pageA.click("#tg-reset-btn");
      await expect(pageA.locator(".tg-toast")).toContainText("changed");

      // Case 1b: Switching editor tabs in Tab A (to portals.yml) must also NOT advance
      // Tab A's reviewed baseline over Tab B's unseen _brief.md edit.
      await pageA.click('button[data-file="portals.yml"]');
      await expect(pageA.locator("#tg-editor-input")).toHaveValue(/Platform Remote/);
      await expect(pageA.locator("#tg-reset-btn")).toBeEnabled();
      pageA.once("dialog", (dialog) => dialog.accept());
      await pageA.click("#tg-reset-btn");
      await expect(pageA.locator(".tg-toast")).toContainText("changed");

      // Verify Tab B's _brief.md was NOT overwritten.
      const check1 = await pageB.request.get(
        `${srv.url}/api/presets/file?name=${encodeURIComponent("modes/_brief.md")}`,
      );
      expect(((await check1.json()) as { content: string }).content).toBe("# Tab B Brief v1\n");

      // Case 2 (M1): Reload Tab A so it reviews v1, dirty _profile.md in Tab A,
      // save _brief.md v2 in Tab B, then save _profile.md in Tab A.
      // Tab A's file save must succeed without adopting Tab B's _brief.md v2 for Reset.
      await pageA.click('button[data-file="modes/_profile.md"]');
      await expect(pageA.locator("#tg-editor-input")).toHaveValue(/Platform Track Profile/);
      await pageA.click('button:has-text("Reload")');
      await expect(pageA.locator("#tg-editor-input")).toHaveValue(/Platform Track Profile/);
      await pageA.locator("#tg-editor-input").fill("# Tab A Profile v2\n");

      await pageB.locator("#tg-editor-input").fill("# Tab B Brief v2\n");
      await pageB.click('button:has-text("Save File")');
      await expect(pageB.locator(".tg-toast")).toContainText("Saved the Triage Brief file.");

      await pageA.click('button:has-text("Save File")');
      await expect(pageA.locator(".tg-toast")).toContainText("Saved the Profile file.");

      pageA.once("dialog", (dialog) => dialog.accept());
      await pageA.click("#tg-reset-btn");
      await expect(pageA.locator(".tg-toast")).toContainText("changed");

      const check2 = await pageB.request.get(
        `${srv.url}/api/presets/file?name=${encodeURIComponent("modes/_brief.md")}`,
      );
      expect(((await check2.json()) as { content: string }).content).toBe("# Tab B Brief v2\n");
    } finally {
      await ctxA.close();
      await ctxB.close();
      await srv.close();
    }
  });
});
