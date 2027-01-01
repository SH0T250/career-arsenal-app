import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { readyCostCreateSchema, readyPacketCreateSchema } from "../arsenal/src/ready/schema.ts";
import {
  approveAllReady,
  createReadyCost,
  createReadyPacket,
  undoApproveAll,
} from "../arsenal/src/ready/store.ts";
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
const LOCAL_URL = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//;

async function startIsolatedReadyServer() {
  const base = mkdtempSync(join(tmpdir(), "arsenal-e2e-ready-"));
  const dataRoot = join(base, "workspace");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });
  mkdirSync(join(dataRoot, "output"), { recursive: true });
  cpSync(join(demoDir, "data"), join(dataRoot, "data"), { recursive: true });
  cpSync(join(demoDir, "reports"), join(dataRoot, "reports"), { recursive: true });

  // Demo output files so named cover letters count as present.
  writeFileSync(join(dataRoot, "output", "northwind-cover.pdf"), "%PDF-1.4 demo");
  writeFileSync(join(dataRoot, "output", "harbor-cover.pdf"), "%PDF-1.4 demo");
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
      interviews: { db: wsDb.db, liveHub },
      mail: { db: wsDb.db, liveHub },
      leads: { db: wsDb.db, liveHub },
      ready: { db: wsDb.db, dataRoot, liveHub },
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
    wsDb,
    liveHub,
    baseUrl: `http://127.0.0.1:${server.port}`,
    close: async () => {
      await server.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test.describe("Ready to Send page", () => {
  test("opens directly at /ready, renders empty state, and adds a packet from the UI", async ({
    page,
  }) => {
    const harness = await startIsolatedReadyServer();
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const requests: string[] = [];
    page.on("request", (req) => requests.push(req.url()));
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
      await page.goto(`${harness.baseUrl}/ready`);
      await expect(page).toHaveTitle("Ready to Send | Career Arsenal");
      await expect(page.locator("#ready-heading")).toHaveText("Ready to Send");
      await expect(page.locator("#ready-safe")).toContainText("Nothing is sent or submitted");
      await expect(page.locator(".ready-empty")).toHaveText("No packets are ready right now.");

      await page.locator("#ready-add-toggle").click();
      await page.locator("#rp-company").fill("Northwind Labs");
      await page.locator("#rp-role").fill("Platform Engineer");
      await page.locator("#rp-location").fill("Remote (US)");
      await page.locator("#rp-pay").fill("$120k-$135k");
      await page.locator("#rp-fit").fill("4.5");
      await page.locator("#rp-url").fill("https://jobs.example.com/northwind/platform");
      await page.locator("#rp-reason").fill("Direct match on local-first tooling.");
      await page.locator('#ready-composer button[type="submit"]').click();

      await expect(page.locator(".ready-card")).toHaveCount(1);
      await expect(page.locator(".ready-card h2")).toContainText("Northwind Labs");
      await expect(page.locator("#ready-kpi-ready")).toHaveText("1");
      await expect(page.locator("#ready-kpi-pending")).toHaveText("1");

      // Approve, then click again to clear
      const approveBtn = page.locator('.ready-seg button[data-decision="approve"]');
      await approveBtn.focus();
      await approveBtn.click();
      await expect(approveBtn).toHaveAttribute("aria-pressed", "true");
      await expect(approveBtn).toBeFocused();
      await expect(page.locator("#ready-kpi-approved")).toHaveText("1");

      await approveBtn.click();
      await expect(approveBtn).toHaveAttribute("aria-pressed", "false");
      await expect(page.locator("#ready-kpi-approved")).toHaveText("0");

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
      expect(requests.filter((u) => !LOCAL_URL.test(u))).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test("runs Approve All two-click confirm, skips the packet missing a cover letter, supports selective Undo, and renders Career Costs cleanly on mobile", async ({
    page,
  }) => {
    const harness = await startIsolatedReadyServer();
    try {
      createReadyPacket(
        harness.wsDb.db,
        readyPacketCreateSchema.parse({
          row: 1,
          company: "Northwind Labs",
          role: "Platform Engineer",
          location: "Remote",
          pay: "$125k",
          fit: 4.6,
          applyUrl: "https://jobs.example.com/1",
          cover: "northwind-cover.pdf",
        }),
      );
      createReadyPacket(
        harness.wsDb.db,
        readyPacketCreateSchema.parse({
          row: 2,
          company: "Paper Lantern Studio",
          role: "Product Analyst",
          location: "Remote",
          pay: "$105k",
          fit: 3.8,
          noCoverNote: "Recruiter outreach",
        }),
      );
      createReadyPacket(
        harness.wsDb.db,
        readyPacketCreateSchema.parse({
          row: 3,
          company: "Harbor Point Analytics",
          role: "Implementation Specialist",
          location: "Hybrid",
          cover: "harbor-cover.pdf",
        }),
      );
      createReadyCost(
        harness.wsDb.db,
        readyCostCreateSchema.parse({
          service: "Job Board Pro",
          plan: "Monthly",
          amount: 29,
          cycle: "monthly",
          nextCharge: "2026-12-28",
        }),
      );

      await page.goto(`${harness.baseUrl}/#ready`);
      await expect(page.locator(".ready-card")).toHaveCount(4); // 3 packet cards + 1 Career costs card
      await expect(page.locator('.ready-card[data-row="2"]')).toContainText(
        "Cover letter still needed. Recruiter-sourced roles get one too.",
      );

      // First click enters inline confirm; Escape cancels
      const approveAll = page.locator("#ready-approve-all");
      await expect(approveAll).toHaveText("Approve All (2)");
      await approveAll.click();
      await expect(approveAll).toHaveText("Click again to approve 2");
      await page.keyboard.press("Escape");
      await expect(approveAll).toHaveText("Approve All (2)");

      // Confirm Approve All: row 2 still needs a cover letter, so it is skipped
      await approveAll.click();
      await approveAll.click();
      await expect(page.locator("#ready-approve-note")).toHaveText(
        "Approved 2. Skipped 1 that still needs a cover letter.",
      );
      await expect(page.locator("#ready-kpi-approved")).toHaveText("2");
      await expect(
        page.locator('.ready-card[data-row="2"] button[data-decision="approve"]'),
      ).toHaveAttribute("aria-pressed", "false");
      await expect(page.locator('.ready-card[data-row="2"]')).toContainText(
        "Cover letter still needed",
      );
      await expect(page.locator(".ready-undo-link")).toBeVisible();

      // Manually hold row 2, then Undo restores rows 1 and 3 only
      await page.locator('.ready-card[data-row="2"] button[data-decision="hold"]').click();
      await expect(page.locator("#ready-held-box")).toBeVisible();

      await page.locator(".ready-undo-link").click();
      await expect(page.locator("#ready-approve-note")).toContainText(
        "Undid Approve All: 2 cards put back.",
      );
      await expect(page.locator("#ready-kpi-approved")).toHaveText("0");
      await expect(page.locator("#ready-kpi-held")).toHaveText("1");

      // Verify mobile viewport has zero horizontal overflow
      await page.setViewportSize({ width: 390, height: 844 });
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(1);
    } finally {
      await harness.close();
    }
  });

  test("keeps the Approve All result and skipped count after a live refresh", async ({ page }) => {
    const harness = await startIsolatedReadyServer();
    try {
      const packets = [
        {
          row: 1,
          company: "Northwind Labs",
          role: "Platform Engineer",
          cover: "northwind-cover.pdf",
        },
        {
          row: 2,
          company: "Paper Lantern Studio",
          role: "Product Analyst",
          noCoverNote: "Recruiter outreach",
        },
        {
          row: 3,
          company: "Harbor Point Analytics",
          role: "Implementation Specialist",
          cover: "harbor-cover.pdf",
        },
      ];
      for (const packet of packets) {
        createReadyPacket(harness.wsDb.db, readyPacketCreateSchema.parse(packet));
      }

      const liveConnected = page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/api/events",
      );
      await page.goto(harness.baseUrl + "/#ready");
      await liveConnected;

      const refresh = async (): Promise<void> => {
        // Match a request that starts after this broadcast, not an earlier response.
        const request = page.waitForRequest(
          (r) => new URL(r.url()).pathname === "/api/ready" && r.method() === "GET",
        );
        harness.liveHub.broadcastRefresh();
        const response = await (await request).response();
        if (!response) throw new Error("Ready queue refresh did not return a response.");
        await response.finished();
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            }),
        );
      };

      const approveAll = page.locator("#ready-approve-all");
      await expect(approveAll).toHaveText("Approve All (2)");
      await refresh();
      await approveAll.click();
      await expect(approveAll).toHaveText("Click again to approve 2");
      await approveAll.click();

      const note = page.locator("#ready-approve-note");
      const expected = "Approved 2. Skipped 1 that still needs a cover letter.";
      await expect(page.locator("#ready-kpi-approved")).toHaveText("2");
      await expect(note).toHaveText(expected);
      await refresh();
      await expect(note).toHaveText(expected);

      // Change the queue on the server and wait until the live refresh renders it.
      createReadyPacket(
        harness.wsDb.db,
        readyPacketCreateSchema.parse({
          row: 4,
          company: "Blue Heron Analytics",
          role: "Research Analyst",
          noCoverNote: "Recruiter outreach",
        }),
      );
      await refresh();
      await expect(page.locator('.ready-card[data-row="4"]')).toBeVisible();
      await expect(note).toHaveText(expected);

      // Holding the skipped packet leaves the approved batch unchanged.
      await page.locator('.ready-card[data-row="2"] button[data-decision="hold"]').click();
      await expect(page.locator("#ready-held-box")).toBeVisible();
      await refresh();
      await expect(note).toHaveText(expected);

      // Changing one approved packet updates the remaining Undo count.
      await page.locator('.ready-card[data-row="1"] button[data-decision="hold"]').click();
      await expect(note).toHaveText("Approve All changed 1.");
      await expect(page.locator(".ready-undo-link")).toBeVisible();

      // A fresh page load shows the saved Undo state.
      await page.reload();
      await expect(page.locator(".ready-undo-link")).toBeVisible();
      await expect(note).toHaveText("Approve All changed 1.");
    } finally {
      await harness.close();
    }
  });

  test("replaces the detailed result when another tab approves a different batch of the same size", async ({
    page,
  }) => {
    const harness = await startIsolatedReadyServer();
    const other = await page.context().newPage();
    try {
      const add = (packet: Record<string, unknown>): void => {
        createReadyPacket(harness.wsDb.db, readyPacketCreateSchema.parse(packet));
      };
      add({
        row: 1,
        company: "Northwind Labs",
        role: "Platform Engineer",
        cover: "northwind-cover.pdf",
      });
      add({
        row: 2,
        company: "Paper Lantern Studio",
        role: "Product Analyst",
        noCoverNote: "Recruiter outreach",
      });

      await page.goto(harness.baseUrl + "/#ready");
      const approveAll = page.locator("#ready-approve-all");
      await expect(approveAll).toHaveText("Approve All (1)");
      await approveAll.click();
      await expect(approveAll).toHaveText("Click again to approve 1");
      await approveAll.click();
      await expect(page.locator("#ready-approve-note")).toHaveText(
        "Approved 1. Skipped 1 that still needs a cover letter.",
      );

      // Hold the skipped packet so the second batch approves only the new complete packet.
      await page.locator('.ready-card[data-row="2"] button[data-decision="hold"]').click();
      await expect(page.locator("#ready-held-box")).toBeVisible();
      add({
        row: 3,
        company: "Harbor Point Analytics",
        role: "Implementation Specialist",
        cover: "harbor-cover.pdf",
      });

      await other.goto(harness.baseUrl + "/#ready");
      const otherApprove = other.locator("#ready-approve-all");
      await expect(otherApprove).toHaveText("Approve All (1)");
      await otherApprove.click();
      await expect(otherApprove).toHaveText("Click again to approve 1");
      await otherApprove.click();
      await expect(other.locator("#ready-approve-note")).toHaveText("Approved 1.");

      await page.locator("#refresh-button").click();
      await expect(page.locator("#ready-approve-note")).toHaveText("Approve All changed 1.");
      await expect(page.locator(".ready-undo-link")).toBeVisible();
    } finally {
      await other.close();
      await harness.close();
    }
  });
  for (const change of ["undo", "replace"] as const) {
    test(
      "shows the current Undo state when another tab changes the batch before the approval response (" +
        change +
        ")",
      async ({ page }) => {
        const harness = await startIsolatedReadyServer();
        try {
          for (const row of [1, 2]) {
            createReadyPacket(
              harness.wsDb.db,
              readyPacketCreateSchema.parse({
                row,
                company: "Northwind Labs",
                role: "Platform Engineer",
                cover: "northwind-cover.pdf",
              }),
            );
          }
          await page.goto(harness.baseUrl + "/#ready");
          const approveAll = page.locator("#ready-approve-all");
          await expect(approveAll).toHaveText("Approve All (2)");
          await page.route("**/api/ready/approve-all", async (route) => {
            const response = await route.fetch();
            undoApproveAll(harness.wsDb.db);
            if (change === "replace") approveAllReady(harness.wsDb.db);
            await route.fulfill({ response });
          });

          await approveAll.click();
          await expect(approveAll).toHaveText("Click again to approve 2");
          await page.locator("#ready-approve-note").evaluate((element) => {
            const initial = element.textContent;
            const observer = new MutationObserver(() => {
              if (element.textContent !== initial) {
                element.setAttribute("data-test-changed", "true");
                observer.disconnect();
              }
            });
            observer.observe(element, { childList: true, characterData: true, subtree: true });
          });
          await approveAll.click();

          const note = page.locator("#ready-approve-note");
          await expect(note).toHaveAttribute("data-test-changed", "true");
          if (change === "undo") {
            await expect(page.locator("#ready-kpi-approved")).toHaveText("0");
            await expect(approveAll).toHaveText("Approve All (2)");
            await expect(note).toHaveText("");
            await expect(page.locator(".ready-undo-link")).toBeHidden();
          } else {
            await expect(note).toHaveText("Approve All changed 2.");
            await expect(page.locator(".ready-undo-link")).toBeVisible();
            await page.unroute("**/api/ready/approve-all");
            await page.locator(".ready-undo-link").click();
            await expect(page.locator("#ready-kpi-approved")).toHaveText("0");
          }
        } finally {
          await harness.close();
        }
      },
    );
  }

  test("does not undo a different batch approved in another tab", async ({ page }) => {
    const harness = await startIsolatedReadyServer();
    try {
      for (const row of [1, 2]) {
        createReadyPacket(
          harness.wsDb.db,
          readyPacketCreateSchema.parse({
            row,
            company: "Northwind Labs",
            role: "Platform Engineer",
            cover: "northwind-cover.pdf",
          }),
        );
      }
      approveAllReady(harness.wsDb.db, { rows: [1] });
      await page.goto(harness.baseUrl + "/#ready");
      await expect(page.locator("#ready-approve-note")).toHaveText("Approve All changed 1.");

      // Replace the batch after this page sends Undo, before the server receives it.
      await page.route("**/api/ready/approve-all/undo", async (route) => {
        undoApproveAll(harness.wsDb.db);
        approveAllReady(harness.wsDb.db, { rows: [2] });
        await route.continue();
      });

      const undoResponse = page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/api/ready/approve-all/undo",
      );
      await page.locator(".ready-undo-link").click();
      const body = (await (await undoResponse).json()) as { ok: boolean };
      expect(body.ok).toBe(false);
      await expect(page.locator("#ready-approve-note")).toHaveText(
        "The approved packets changed in another tab. Nothing was undone.",
      );
      const decisions = harness.wsDb.db
        .prepare("SELECT row_num, decision FROM main.ready_decisions ORDER BY row_num")
        .all();
      expect(decisions.map((d) => [d.row_num, d.decision])).toEqual([[2, "approve"]]);
      await expect(page.locator(".ready-undo-link")).toBeVisible();
    } finally {
      await harness.close();
    }
  });

  test("shows no-op feedback only until the next refresh", async ({ page }) => {
    const harness = await startIsolatedReadyServer();
    try {
      for (const row of [1, 2]) {
        createReadyPacket(
          harness.wsDb.db,
          readyPacketCreateSchema.parse({
            row,
            company: "Northwind Labs",
            role: "Platform Engineer",
            cover: "northwind-cover.pdf",
          }),
        );
      }
      await page.goto(harness.baseUrl + "/#ready");
      const approveAll = page.locator("#ready-approve-all");
      await expect(approveAll).toHaveText("Approve All (2)");
      await approveAll.click();
      approveAllReady(harness.wsDb.db);
      await approveAll.click();

      const note = page.locator("#ready-approve-note");
      await expect(note).toHaveText("Nothing to approve.");
      await expect(page.locator(".ready-undo-link")).toBeVisible();
      await page.locator("#refresh-button").click();
      await expect(note).toHaveText("Approve All changed 2.");
    } finally {
      await harness.close();
    }
  });
  test("keeps Approve All disabled until the pending approval finishes", async ({ page }) => {
    const harness = await startIsolatedReadyServer();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      createReadyPacket(
        harness.wsDb.db,
        readyPacketCreateSchema.parse({
          row: 1,
          company: "Northwind Labs",
          role: "Platform Engineer",
          cover: "northwind-cover.pdf",
        }),
      );
      createReadyPacket(
        harness.wsDb.db,
        readyPacketCreateSchema.parse({
          row: 2,
          company: "Paper Lantern Studio",
          role: "Product Analyst",
          noCoverNote: "Recruiter outreach",
        }),
      );
      const connected = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/events");
      await page.goto(harness.baseUrl + "/#ready");
      await connected;
      const approveAll = page.locator("#ready-approve-all");
      await expect(approveAll).toHaveText("Approve All (1)");

      let requested: () => void = () => {};
      const started = new Promise<void>((resolve) => {
        requested = resolve;
      });
      await page.route("**/api/ready/approve-all", async (route) => {
        requested();
        await held;
        await route.continue();
      });
      await approveAll.click();
      await expect(approveAll).toHaveText("Click again to approve 1");
      await approveAll.click();
      await started;

      createReadyPacket(
        harness.wsDb.db,
        readyPacketCreateSchema.parse({
          row: 3,
          company: "Harbor Point Analytics",
          role: "Implementation Specialist",
          cover: "harbor-cover.pdf",
        }),
      );
      harness.liveHub.broadcastRefresh();
      await expect(page.locator('.ready-card[data-row="3"]')).toBeVisible();
      await expect(approveAll).toHaveText("Approve All (2)");
      await expect(approveAll).toBeDisabled();

      release();
      const note = page.locator("#ready-approve-note");
      await expect(note).toHaveText("Approved 1. Skipped 1 that still needs a cover letter.");
      await expect(approveAll).toBeEnabled();
    } finally {
      release();
      await harness.close();
    }
  });

  test("shows a newer batch approved while Undo is completing", async ({ page }) => {
    const harness = await startIsolatedReadyServer();
    try {
      for (const row of [1, 2]) {
        createReadyPacket(
          harness.wsDb.db,
          readyPacketCreateSchema.parse({
            row,
            company: "Northwind Labs",
            role: "Platform Engineer",
            cover: "northwind-cover.pdf",
          }),
        );
      }
      approveAllReady(harness.wsDb.db, { rows: [1] });
      await page.goto(harness.baseUrl + "/#ready");
      await expect(page.locator(".ready-undo-link")).toBeVisible();

      await page.route("**/api/ready/approve-all/undo", async (route) => {
        const response = await route.fetch();
        approveAllReady(harness.wsDb.db, { rows: [1, 2] });
        await route.fulfill({ response });
      });
      await page.locator(".ready-undo-link").click();
      await expect(page.locator("#ready-kpi-approved")).toHaveText("2");
      await expect(page.locator("#ready-approve-note")).toHaveText("Approve All changed 2.");
      await expect(page.locator(".ready-undo-link")).toBeVisible();

      await page.unroute("**/api/ready/approve-all/undo");
      await page.locator("#refresh-button").click();
      await expect(page.locator("#ready-approve-note")).toHaveText("Approve All changed 2.");
      await page.locator(".ready-undo-link").click();
      await expect(page.locator("#ready-kpi-approved")).toHaveText("0");
    } finally {
      await harness.close();
    }
  });
  test("does not reopen Undo when a late Undo response arrives during confirmation", async ({
    page,
  }) => {
    const harness = await startIsolatedReadyServer();
    try {
      for (const row of [1, 2]) {
        createReadyPacket(
          harness.wsDb.db,
          readyPacketCreateSchema.parse({
            row,
            company: "Northwind Labs",
            role: "Platform Engineer",
            cover: "northwind-cover.pdf",
          }),
        );
      }
      approveAllReady(harness.wsDb.db, { rows: [1] });
      const connected = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/events");
      await page.goto(harness.baseUrl + "/#ready");
      await connected;
      await expect(page.locator(".ready-undo-link")).toBeVisible();

      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let completed: () => void = () => {};
      const serverDone = new Promise<void>((resolve) => {
        completed = resolve;
      });
      await page.route("**/api/ready/approve-all/undo", async (route) => {
        const response = await route.fetch();
        approveAllReady(harness.wsDb.db, { rows: [1] });
        completed();
        await held;
        await route.fulfill({ response });
      });

      // Suppress live updates so the held response's own refresh is the one observed.
      const broadcast = harness.liveHub.broadcastRefresh.bind(harness.liveHub);
      harness.liveHub.broadcastRefresh = () => {};

      await page.locator(".ready-undo-link").click();
      await serverDone;
      const approveAll = page.locator("#ready-approve-all");
      await approveAll.click();
      await expect(approveAll).toHaveText("Click again to approve 1");

      createReadyPacket(
        harness.wsDb.db,
        readyPacketCreateSchema.parse({
          row: 3,
          company: "Harbor Point Analytics",
          role: "Implementation Specialist",
          noCoverNote: "Recruiter outreach",
        }),
      );
      await expect(page.locator('.ready-card[data-row="3"]')).toHaveCount(0);
      release();
      await expect(page.locator('.ready-card[data-row="3"]')).toBeVisible();
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      const note = page.locator("#ready-approve-note");
      await expect(note).toHaveText("Skip and Hold stay as they are.");
      await expect(page.locator(".ready-undo-link")).toBeHidden();

      harness.liveHub.broadcastRefresh = broadcast;
      undoApproveAll(harness.wsDb.db);
      harness.liveHub.broadcastRefresh();
      await expect(page.locator("#ready-kpi-approved")).toHaveText("0");
      await page.keyboard.press("Escape");
      await expect(note).toHaveText("");
      await expect(page.locator(".ready-undo-link")).toBeHidden();
      await expect(approveAll).toHaveText("Approve All (2)");
    } finally {
      await harness.close();
    }
  });
});
