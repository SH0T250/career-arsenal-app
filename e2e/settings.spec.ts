import { expect, test, type Page } from "@playwright/test";

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

const STORAGE_KEY = "career-arsenal.settings";

const ACCENTS: readonly { id: string; label: string; hex: string; rgb: string }[] = [
  { id: "mint", label: "Mint", hex: "#2ee59d", rgb: "rgb(46, 229, 157)" },
  { id: "ice", label: "Ice", hex: "#66d9f7", rgb: "rgb(102, 217, 247)" },
  { id: "amber", label: "Amber", hex: "#f2b84b", rgb: "rgb(242, 184, 75)" },
  { id: "silver", label: "Silver", hex: "#c4d1d6", rgb: "rgb(196, 209, 214)" },
  { id: "red", label: "Red", hex: "#ff6b81", rgb: "rgb(255, 107, 129)" },
  { id: "blue", label: "Blue", hex: "#66aaff", rgb: "rgb(102, 170, 255)" },
];

interface Watch {
  consoleErrors: string[];
  pageErrors: string[];
}

function watchErrors(page: Page): Watch {
  const seen: Watch = { consoleErrors: [], pageErrors: [] };
  page.on("console", (message) => {
    if (message.type() === "error") seen.consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => seen.pageErrors.push(error.message));
  return seen;
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.__cspViolations?.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
});

test("switches through all six accents with no console, page or CSP errors", async ({ page }) => {
  const seen = watchErrors(page);
  await page.goto("/#settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Accent color" })).toBeVisible();

  const radios = page.locator('input[type="radio"][name="accent"]');
  await expect(radios).toHaveCount(6);
  await expect(page.locator('input[type="radio"][value="mint"]')).toBeChecked();

  // Switch through all 5 non-default accents, then back to Mint.
  for (const accent of [...ACCENTS.slice(1), ACCENTS[0]!]) {
    await page.getByTestId(`accent-option-${accent.id}`).click();
    await expect(page.locator(`input[type="radio"][value="${accent.id}"]`)).toBeChecked();
    const state = await page.evaluate(() => ({
      attr: document.documentElement.getAttribute("data-accent"),
      token: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
      stored: window.localStorage.getItem("career-arsenal.settings"),
    }));
    expect(state).toEqual({
      attr: accent.id,
      token: accent.hex,
      stored: JSON.stringify({ accent: accent.id }),
    });
    await expect(page.locator('.rail-link[aria-current="page"]')).toHaveCSS("color", accent.rgb);
    await expect(page.getByTestId("settings-status")).toContainText(
      `Accent set to ${accent.label}.`,
    );
  }

  // Non-color check indicator stays visible on the selected option after focus moves away.
  await page.getByTestId("reset-accent").focus();
  await expect(page.getByTestId("accent-option-mint").locator(".accent-check")).toHaveCSS(
    "opacity",
    "1",
  );
  await expect(page.getByTestId("accent-option-ice").locator(".accent-check")).toHaveCSS(
    "opacity",
    "0",
  );

  expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
  expect(seen.consoleErrors).toEqual([]);
  expect(seen.pageErrors).toEqual([]);
});

test("persists the chosen accent across reloads and resets cleanly to Mint", async ({ page }) => {
  await page.goto("/#settings");
  await page.getByTestId("accent-option-blue").click();
  await expect(page.locator("html")).toHaveAttribute("data-accent", "blue");

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-accent", "blue");
  await expect(page.locator('input[type="radio"][value="blue"]')).toBeChecked();
  await expect(page.locator('.rail-link[aria-current="page"]')).toHaveCSS(
    "color",
    "rgb(102, 170, 255)",
  );

  await page.getByTestId("reset-accent").click();
  await expect(page.locator("html")).toHaveAttribute("data-accent", "mint");
  await expect(page.locator('input[type="radio"][value="mint"]')).toBeChecked();
  await expect(page.getByTestId("settings-status")).toContainText("Reset to Mint.");
  expect(await page.evaluate((key) => window.localStorage.getItem(key), STORAGE_KEY)).toBeNull();

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-accent", "mint");
  await expect(page.locator('input[type="radio"][value="mint"]')).toBeChecked();
});

test("falls back to Mint when localStorage holds invalid or unknown data", async ({ page }) => {
  await page.goto("/#settings");
  for (const bad of ["not-json", '{"accent":"neon"}', '{"__proto__":{"accent":"red"}}']) {
    await page.evaluate(
      ([key, value]) => {
        window.localStorage.setItem(key!, value!);
      },
      [STORAGE_KEY, bad],
    );
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-accent", "mint");
    await expect(page.locator('input[type="radio"][value="mint"]')).toBeChecked();
  }
});

test("applies the saved accent via boot.js before app.js runs", async ({ page }) => {
  await page.goto("/");
  await page.evaluate((key) => {
    window.localStorage.setItem(key, JSON.stringify({ accent: "red" }));
  }, STORAGE_KEY);

  // Block app.js so only boot.js can run. If data-accent is already "red", boot.js applied it alone.
  await page.route("**/js/app.js", (route) => route.abort());
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-accent", "red");
  const token = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
  );
  expect(token).toBe("#ff6b81");
});

test("keeps a session-only accent across routes when storage writes throw", async ({ page }) => {
  await page.goto("/#settings");
  await page.evaluate((key) => {
    window.localStorage.setItem(key, JSON.stringify({ accent: "blue" }));
  }, STORAGE_KEY);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-accent", "blue");

  // Simulate quota-full or blocked storage writes while reads still return the old value.
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    Storage.prototype.removeItem = () => {
      throw new Error("SecurityError");
    };
  });

  await page.getByTestId("accent-option-red").click();
  await expect(page.locator("html")).toHaveAttribute("data-accent", "red");
  await expect(page.getByTestId("settings-status")).toContainText("for this session");

  // Navigate to Overview and back to Settings: Red must remain active, not revert to Blue.
  await page.locator('a[data-page="overview"]').click();
  await expect(page).toHaveURL(/\/#overview$/);
  await expect(page.locator("html")).toHaveAttribute("data-accent", "red");

  await page.locator('a[data-page="settings"]').click();
  await expect(page).toHaveURL(/\/#settings$/);
  await expect(page.locator("html")).toHaveAttribute("data-accent", "red");
  await expect(page.locator('input[type="radio"][value="red"]')).toBeChecked();

  // Reset must also stay Mint across routes when removeItem throws.
  // The pointer is still on the Settings rail link after the last nav click, so
  // the icon rail opens to 232 px and covers the left part of Reset to default.
  // Move the pointer off the rail first, as a user would, so the rail closes.
  await page.mouse.move(1000, 650);
  await expect(page.locator("#rail")).toHaveCSS("width", "84px");
  await page.getByTestId("reset-accent").click();
  await expect(page.locator("html")).toHaveAttribute("data-accent", "mint");
  await expect(page.getByTestId("settings-status")).toContainText("for this session");

  await page.locator('a[data-page="overview"]').click();
  await page.locator('a[data-page="settings"]').click();
  await expect(page.locator("html")).toHaveAttribute("data-accent", "mint");
  await expect(page.locator('input[type="radio"][value="mint"]')).toBeChecked();
});

test("syncs accent changes across two tabs without dropping keyboard focus", async ({
  context,
}) => {
  const tab1 = await context.newPage();
  const tab2 = await context.newPage();
  await tab1.goto("/#settings");
  await tab2.goto("/#settings");

  // Pick Amber locally in tab1 first so .settings-status holds a local confirmation message.
  await tab1.getByTestId("accent-option-amber").click();
  await expect(tab1.getByTestId("settings-status")).toContainText("Accent set to Amber.");

  const resetBtn = tab1.getByTestId("reset-accent");
  await resetBtn.focus();
  await expect(resetBtn).toBeFocused();

  await tab2.getByTestId("accent-option-blue").click();
  await expect(tab1.locator("html")).toHaveAttribute("data-accent", "blue");
  await expect(tab1.locator('input[type="radio"][value="blue"]')).toBeChecked();
  await expect(tab1.getByTestId("settings-status")).toContainText(
    "Accent updated to Blue in another tab.",
  );
  await expect(resetBtn).toBeFocused();

  // Remote Reset in tab2 updates tab1 to Mint and announces it without dropping focus.
  await tab2.getByTestId("reset-accent").click();
  await expect(tab1.locator("html")).toHaveAttribute("data-accent", "mint");
  await expect(tab1.locator('input[type="radio"][value="mint"]')).toBeChecked();
  await expect(tab1.getByTestId("settings-status")).toContainText(
    "Accent updated to Mint in another tab.",
  );
  await expect(resetBtn).toBeFocused();

  // Remote localStorage.clear() when tab1 is on Ice also resets tab1 to Mint.
  await tab1.getByTestId("accent-option-ice").click();
  await expect(tab1.getByTestId("settings-status")).toContainText("Accent set to Ice.");
  await resetBtn.focus();
  await tab2.evaluate(() => window.localStorage.clear());
  await expect(tab1.locator("html")).toHaveAttribute("data-accent", "mint");
  await expect(tab1.locator('input[type="radio"][value="mint"]')).toBeChecked();
  await expect(tab1.getByTestId("settings-status")).toContainText(
    "Accent updated to Mint in another tab.",
  );
  await expect(resetBtn).toBeFocused();

  // Unrelated clear() when accent is already Mint must NOT overwrite tab1's local status.
  await tab1.getByTestId("reset-accent").click();
  await expect(tab1.getByTestId("settings-status")).toContainText("Reset to Mint.");
  await tab2.evaluate(() => {
    window.localStorage.setItem("unrelated-key", "1");
    window.localStorage.clear();
  });
  await expect(tab1.getByTestId("settings-status")).toContainText("Reset to Mint.");

  await tab2.close();
  await tab1.close();
});

test("enters the accent radio group via Tab, switches with ArrowRight, and shows a focus ring", async ({
  page,
}) => {
  await page.goto("/#settings");
  let reachedRadio = false;
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press("Tab");
    reachedRadio = await page.evaluate(
      () => document.activeElement?.matches('input.accent-radio[name="accent"]') ?? false,
    );
    if (reachedRadio) break;
  }
  expect(reachedRadio).toBe(true);
  await expect(page.locator('input[type="radio"][value="mint"]')).toBeFocused();

  await page.keyboard.press("ArrowRight");
  await expect(page.locator('input[type="radio"][value="ice"]')).toBeChecked();
  await expect(page.locator("html")).toHaveAttribute("data-accent", "ice");
  const iceOption = page.getByTestId("accent-option-ice");
  await expect(iceOption).toHaveCSS("outline-style", "solid");
  await expect(iceOption).toHaveCSS("outline-width", "2px");
  await expect(iceOption).toHaveCSS("outline-color", "rgb(102, 217, 247)");
});

test.describe("Settings layout on desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("desktop 1280x800 shows the left rail and two-column accent grid", async ({ page }) => {
    await page.goto("/#settings");
    const rail = await page.locator("nav.rail").boundingBox();
    expect(rail?.width).toBe(84);
    const mintBox = await page.getByTestId("accent-option-mint").boundingBox();
    const iceBox = await page.getByTestId("accent-option-ice").boundingBox();
    expect(mintBox).not.toBeNull();
    expect(iceBox).not.toBeNull();
    expect(Math.abs((mintBox?.y ?? 0) - (iceBox?.y ?? 0))).toBeLessThan(2);
    expect((iceBox?.x ?? 0) > (mintBox?.x ?? 0)).toBe(true);
  });
});

test.describe("Settings layout and touch on mobile", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("mobile 390x844 shows the bottom dock, single-column grid, no overflow, and responds to taps", async ({
    page,
  }) => {
    await page.goto("/#settings");
    const rail = await page.locator("nav.rail").boundingBox();
    expect(rail?.width).toBe(390);
    expect(rail?.height).toBe(71);
    const mintBox = await page.getByTestId("accent-option-mint").boundingBox();
    const iceBox = await page.getByTestId("accent-option-ice").boundingBox();
    expect((iceBox?.y ?? 0) > (mintBox?.y ?? 0)).toBe(true);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);

    await page.getByTestId("accent-option-silver").tap();
    await expect(page.locator("html")).toHaveAttribute("data-accent", "silver");
    await page.getByTestId("reset-accent").tap();
    await expect(page.locator("html")).toHaveAttribute("data-accent", "mint");
  });
});
