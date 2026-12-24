import { expect, test } from "@playwright/test";

test.describe("Tools and connectors page (#tools)", () => {
  test("renders desktop table, status lights, filters, recheck with focus preservation, and zero CSP violations", async ({
    page,
  }) => {
    const cspErrors: string[] = [];
    page.on("pageerror", (err) => cspErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error" && msg.text().toLowerCase().includes("content security policy")) {
        cspErrors.push(msg.text());
      }
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/#tools");

    await expect(
      page.getByRole("heading", { level: 1, name: "Tools and connectors" }),
    ).toBeVisible();
    await expect(page.locator("#tlBody tr")).toHaveCount(10);
    await expect(page.locator("#tlSum")).toContainText("Last full check");

    // Filter to Working
    await page.locator('.tl-pill[data-filter="green"]').click();
    const greenCount = await page.locator("#tlBody tr").count();
    expect(greenCount).toBeGreaterThanOrEqual(2);

    // Return to All
    await page.locator('.tl-pill[data-filter="all"]').click();
    await expect(page.locator("#tlBody tr")).toHaveCount(10);

    // Recheck all and verify button re-enables and keeps focus
    await page.locator("#tlAll").click();
    await expect(page.locator(".tl-notice")).toContainText("Checked all tools.");
    await expect(page.locator("#tlAll")).toBeEnabled();

    // Single row recheck preserves keyboard focus on that button
    const nodeBtn = page.locator('button[data-tl-re="node"]');
    await nodeBtn.focus();
    await nodeBtn.click();
    await expect(page.locator(".tl-notice")).toContainText("Checked Node server.");
    await expect(nodeBtn).toBeEnabled();
    await expect(nodeBtn).toBeFocused();

    // Connector row Reload reports "Reloaded Email Sweep."
    await page.locator('button[data-tl-re="email-sweep"]').click();
    await expect(page.locator(".tl-notice")).toContainText("Reloaded Email Sweep.");

    expect(cspErrors).toEqual([]);
  });

  test("re-enables controls immediately after recheck even when SSE is disconnected", async ({
    page,
  }) => {
    await page.route("**/api/events", (route) => route.abort());
    await page.goto("/#tools");
    await expect(page.locator("#tlBody tr")).toHaveCount(10);

    await page.locator("#tlAll").click();
    await expect(page.locator(".tl-notice")).toContainText("Checked all tools.");
    await expect(page.locator("#tlAll")).toBeEnabled();
    await expect(page.locator('button[data-tl-re="node"]')).toBeEnabled();
  });

  test("renders mobile 390px layout with zero horizontal overflow", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#tools");

    await expect(
      page.getByRole("heading", { level: 1, name: "Tools and connectors" }),
    ).toBeVisible();
    await expect(page.locator("#tlBody tr")).toHaveCount(10);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });

  test("escapes untrusted note/reason text safely (XSS protection)", async ({ page }) => {
    await page.route("**/api/tools", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          updated: "2026-12-23T18:00:00.000Z",
          nextRefreshMinutes: 30,
          running: false,
          connectorUpdated: null,
          counts: { green: 1, yellow: 0, red: 0, gray: 0 },
          tools: [
            {
              id: "node",
              name: "Node server",
              purpose: "Runs dashboard",
              where: "This PC",
              connector: false,
              source: "check",
              status: "green",
              reason: '<img src=x onerror="window.__xss=1">',
              checked: "2026-12-23T18:00:00.000Z",
              details: [],
              hidden: false,
              note: "<script>window.__xss=2</script>",
              checking: false,
            },
          ],
        }),
      });
    });

    await page.goto("/#tools");
    await expect(page.locator("#tlBody")).toContainText('<img src=x onerror="window.__xss=1">');
    await expect(page.locator("#tlBody")).toContainText("Note: <script>window.__xss=2</script>");
    const xss = await page.evaluate(() => Reflect.get(window, "__xss"));
    expect(xss).toBeUndefined();
  });
});
