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

test("applies the saved accent via boot.js before app.js runs (no flash)", async ({ page }) => {
  await page.goto("/");
  await page.evaluate((key) => {
    window.localStorage.setItem(key, JSON.stringify({ accent: "red" }));
  }, STORAGE_KEY);

  // Block app.js so only boot.js can run. If data-accent is already "red", boot.js applied it pre-paint.
  await page.route("**/js/app.js", (route) => route.abort());
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-accent", "red");
  const token = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
  );
  expect(token).toBe("#ff6b81");
});

test("supports keyboard selection and shows a visible focus ring", async ({ page }) => {
  await page.goto("/#settings");
  const mintRadio = page.locator('input[type="radio"][value="mint"]');
  await mintRadio.focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator('input[type="radio"][value="ice"]')).toBeChecked();
  await expect(page.locator("html")).toHaveAttribute("data-accent", "ice");
  const iceOption = page.getByTestId("accent-option-ice");
  await expect(iceOption).toHaveCSS("outline-style", "solid");
  await expect(iceOption).toHaveCSS("outline-width", "2px");
  await expect(iceOption).toHaveCSS("outline-color", "rgb(102, 217, 247)");
});

test.describe("Settings layout on desktop and mobile", () => {
  test("desktop 1280x800 shows the left rail and two-column accent grid", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/#settings");
    const rail = await page.locator("nav.rail").boundingBox();
    expect(rail?.width).toBe(84);
    const mintBox = await page.getByTestId("accent-option-mint").boundingBox();
    const iceBox = await page.getByTestId("accent-option-ice").boundingBox();
    expect(mintBox).not.toBeNull();
    expect(iceBox).not.toBeNull();
    // Side by side in the two-column grid.
    expect(Math.abs((mintBox?.y ?? 0) - (iceBox?.y ?? 0))).toBeLessThan(2);
    expect((iceBox?.x ?? 0) > (mintBox?.x ?? 0)).toBe(true);
  });

  test("mobile 390x844 shows the bottom dock and single-column accent grid with no overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#settings");
    const rail = await page.locator("nav.rail").boundingBox();
    expect(rail?.width).toBe(390);
    expect(rail?.height).toBe(64);
    const mintBox = await page.getByTestId("accent-option-mint").boundingBox();
    const iceBox = await page.getByTestId("accent-option-ice").boundingBox();
    expect((iceBox?.y ?? 0) > (mintBox?.y ?? 0)).toBe(true);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
  });
});
