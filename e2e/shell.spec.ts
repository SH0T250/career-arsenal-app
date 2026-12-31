import { expect, test, type Page } from "@playwright/test";

declare global {
  interface Window {
    __cspViolations?: string[];
    __hashChanges?: number;
  }
}

const LOCAL_URL = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//;
const MINT_RGB = "rgb(46, 229, 157)";
const GROUND_RGB = "rgb(10, 15, 17)";

interface Watch {
  requests: string[];
  consoleErrors: string[];
  pageErrors: string[];
}

/** Records every request, console error and uncaught error on the page. */
function watch(page: Page): Watch {
  const seen: Watch = { requests: [], consoleErrors: [], pageErrors: [] };
  page.on("request", (request) => seen.requests.push(request.url()));
  page.on("console", (message) => {
    if (message.type() === "error") seen.consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => seen.pageErrors.push(error.message));
  return seen;
}

test.beforeEach(async ({ page }) => {
  // Runs before the page's own scripts and outside its CSP, so it sees every violation.
  await page.addInitScript(() => {
    window.__cspViolations = [];
    window.__hashChanges = 0;
    window.addEventListener("hashchange", () => {
      window.__hashChanges = (window.__hashChanges ?? 0) + 1;
    });
    document.addEventListener("securitypolicyviolation", (event) => {
      window.__cspViolations?.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
});

test("loads at / and lands on #overview with the War Room ground and Mint accent", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/#overview$/);
  await expect(page).toHaveTitle("War Room | Career Arsenal");
  const colors = await page.evaluate(() => ({
    body: getComputedStyle(document.body).backgroundColor,
    accent: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
    look: document.documentElement.getAttribute("data-accent"),
  }));
  expect(colors).toEqual({ body: GROUND_RGB, accent: "#2ee59d", look: "mint" });
  const current = page.locator('.rail-link[aria-current="page"]');
  await expect(current).toHaveCSS("color", MINT_RGB);
});

test("serves the logo from docs/assets and it renders", async ({ page }) => {
  const logo = page.waitForResponse((response) =>
    response.url().endsWith("/brand/career-arsenal-mark.svg"),
  );
  await page.goto("/");
  const response = await logo;
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("image/svg+xml");
  expect(response.headers()["x-content-type-options"]).toBe("nosniff");
  const mark = page.locator("img.brand-mark");
  await expect(mark).toBeVisible();
  await expect
    .poll(() => mark.evaluate((img: HTMLImageElement) => (img.complete ? img.naturalWidth : 0)))
    .toBeGreaterThan(0);
});

test("loads both self-hosted fonts and makes no request off this computer", async ({ page }) => {
  const seen = watch(page);
  const fontResponses: { url: string; status: number; type: string | undefined }[] = [];
  page.on("response", (response) => {
    if (response.url().endsWith(".woff2")) {
      fontResponses.push({
        url: response.url(),
        status: response.status(),
        type: response.headers()["content-type"],
      });
    }
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await expect
    .poll(() =>
      page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts]
          .filter((face) => face.status === "loaded")
          .map((face) => face.family.replaceAll('"', ""))
          .sort();
      }),
    )
    .toEqual(["JetBrains Mono", "Outfit"]);
  const bodyFont = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
  expect(bodyFont.startsWith('"Outfit"') || bodyFont.startsWith("Outfit")).toBe(true);
  expect(fontResponses).toHaveLength(2);
  for (const font of fontResponses) {
    expect(font.status).toBe(200);
    expect(font.type).toBe("font/woff2");
  }
  expect(seen.requests.length).toBeGreaterThan(0);
  expect(seen.requests.filter((url) => !LOCAL_URL.test(url))).toEqual([]);
});

test("has no console errors, page errors or CSP violations", async ({ page }) => {
  const seen = watch(page);
  const response = await page.goto("/");
  const csp = response?.headers()["content-security-policy"] ?? "";
  expect(csp).toContain("style-src 'self'");
  expect(csp).not.toContain("unsafe-inline");
  await page.waitForLoadState("networkidle");
  await page.goto("/#does-not-exist");
  await expect(page).toHaveURL(/#overview$/);
  await page.evaluate(() => {
    window.__hashChanges = 0;
  });
  const historyBefore = await page.evaluate(() => window.history.length);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page.locator("#main")).toBeFocused();
  // Reached by keyboard, so the destination shows a visible accent ring, not nothing.
  await expect(page.locator("#main")).toHaveCSS("outline-style", "solid");
  await expect(page.locator("#main")).toHaveCSS("outline-width", "2px");
  await expect(page.locator("#main")).toHaveCSS("outline-color", MINT_RGB);
  // The skip link moves focus only. It must not change the address or add a history entry.
  await expect(page).toHaveURL(/#overview$/);
  expect(await page.evaluate(() => window.__hashChanges)).toBe(0);
  expect(await page.evaluate(() => window.history.length)).toBe(historyBefore);
  // The recorder must exist: an undefined value fails this, so a missing recorder cannot pass.
  const violations = await page.evaluate(() => window.__cspViolations);
  expect(violations).toEqual([]);
  expect(seen.consoleErrors).toEqual([]);
  expect(seen.pageErrors).toEqual([]);
});

// Positive controls. The clean-run test above expects zero violations and zero hash changes. These
// prove the recorders and the history reading are alive, so a dead listener cannot fake a pass.
test.describe("the recorders in this suite really record", () => {
  test("the CSP recorder sees an inline style that the policy blocks", async ({ page }) => {
    await page.goto("/");
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
    await page.evaluate(() => {
      document.body.setAttribute("style", "color: red");
    });
    await expect
      .poll(() => page.evaluate(() => window.__cspViolations?.join("|") ?? ""))
      .toContain("style-src-attr");
  });

  test("the hashchange recorder and the history reading see a real hash change", async ({
    page,
  }) => {
    await page.goto("/");
    const before = await page.evaluate(() => ({
      changes: window.__hashChanges,
      length: window.history.length,
    }));
    expect(before.changes).toBe(0);
    await page.evaluate(() => {
      window.location.hash = "#not-a-page";
    });
    await expect.poll(() => page.evaluate(() => window.__hashChanges)).toBe(1);
    // Setting a new hash adds one history entry. The router then fixes the address in place.
    expect(await page.evaluate(() => window.history.length)).toBe(before.length + 1);
    await expect(page).toHaveURL(/#overview$/);
  });

  test("the console and page error listeners capture real errors", async ({ page }) => {
    const seen = watch(page);
    await page.goto("/");
    await page.evaluate(() => {
      console.error("recorder-console-sentinel");
      setTimeout(() => {
        throw new Error("recorder-page-sentinel");
      }, 0);
    });
    await expect.poll(() => seen.consoleErrors).toContain("recorder-console-sentinel");
    await expect
      .poll(() => seen.pageErrors.some((msg) => msg.includes("recorder-page-sentinel")))
      .toBe(true);
  });
});

test("header wraps cleanly at 320 px viewport with 32 px zoomed text", async ({ page }) => {
  // Exercises .brand + .status-chip wrapping at 320 px with 32 px zoomed text.
  await page.setViewportSize({ width: 320, height: 640 });
  // Append 32 px root text size to the same-origin stylesheet so CSP stays untouched.
  await page.route("**/css/shell.css", async (route) => {
    const response = await route.fetch();
    const css = await response.text();
    await route.fulfill({ response, body: `${css}\nhtml { font-size: 32px; }\n` });
  });
  await page.goto("/");
  const rootFontSize = await page.evaluate(
    () => getComputedStyle(document.documentElement).fontSize,
  );
  expect(rootFontSize).toBe("32px");
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(overflow).toBe(false);
  const topbarBox = await page.locator("header.topbar").boundingBox();
  const brandBox = await page.locator("header.topbar .brand").boundingBox();
  const chipBox = await page.locator("header.topbar .status-chip").boundingBox();
  const mainBox = await page.locator("main#main").boundingBox();
  expect(topbarBox && brandBox && chipBox && mainBox).toBeTruthy();
  expect(topbarBox!.width).toBeLessThanOrEqual(320);
  // Brand and status chip wrap onto separate rows and both fit inside the header above main.
  expect(chipBox!.y).toBeGreaterThanOrEqual(brandBox!.y + brandBox!.height - 1);
  expect(chipBox!.y + chipBox!.height).toBeLessThanOrEqual(topbarBox!.y + topbarBox!.height + 1);
  expect(topbarBox!.y + topbarBox!.height).toBeLessThanOrEqual(mainBox!.y + 1);
});

test.describe("desktop 1280x800", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("shows the 84 px icon rail on the left, under the full-width top bar", async ({ page }) => {
    await page.goto("/");
    const rail = page.locator("nav.rail");
    await expect(rail).toBeVisible();
    const box = await rail.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.x).toBe(0);
    expect(box?.y).toBe(72);
    expect(box?.width).toBe(84);
    expect(box?.height).toBe(800 - 72);
    const topbar = await page.locator("header.topbar").boundingBox();
    expect(topbar?.x).toBe(0);
    expect(topbar?.width).toBe(1280);
    expect(topbar?.height).toBe(72);
  });

  test("shows only icons when collapsed and opens to 232 px with live labels on hover", async ({
    page,
  }) => {
    await page.goto("/#mail");
    const links = page.locator("nav.rail a");
    await expect(links).toHaveText([
      "War Room",
      "Applications",
      "Interviews",
      "Email Sweep",
      "Job Leads",
      "Ready to Send",
      "Documents",
      "Answers",
      "Learn",
      "Platforms",
      "Websites",
      "Targeting",
      "Scans",
      "Tools",
      "Profile",
      "Settings",
    ]);
    // No breadcrumb beside Career Arsenal, and inactive rail icons have transparent borders.
    await expect(page.locator("#page-title")).toHaveCount(0);
    const inactiveLink = page.locator('.rail-link[data-page="overview"]');
    await expect(inactiveLink).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
    await expect(inactiveLink).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const mail = page.locator('.rail-link[data-page="mail"]');
    const collapsed = await mail.boundingBox();
    expect(collapsed?.width).toBe(46);
    expect(collapsed?.height).toBe(46);
    // Collapsed: the label sits past the 46 px button edge and is clipped.
    const labelRight = await mail
      .locator(".rail-label")
      .evaluate((el) => el.getBoundingClientRect().right);
    expect(labelRight).toBeGreaterThan((collapsed?.x ?? 0) + 46);
    await expect(mail).toHaveCSS("overflow", "hidden");

    await page.locator("nav.rail").hover();
    await expect.poll(async () => (await page.locator("nav.rail").boundingBox())?.width).toBe(232);
    await expect.poll(async () => (await mail.boundingBox())?.width).toBeGreaterThan(180);
    await expect(mail.locator(".rail-label")).toBeVisible();
    await expect(mail).toHaveCSS("flex-direction", "row");
  });
});

test.describe("mobile 390x844", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("turns the rail into a bottom dock", async ({ page }) => {
    await page.goto("/");
    const rail = page.locator("nav.rail");
    await expect(rail).toBeVisible();
    const box = await rail.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.x).toBe(0);
    expect(box?.width).toBe(390);
    expect(box?.height).toBe(71);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBe(844);
    await expect(page.locator(".rail-link")).toHaveCount(16);
    // Every dock label is fully visible and centered: no ellipsis, no clipping.
    for (const label of await page.locator(".rail-label").all()) {
      await expect(label).toHaveCSS("text-align", "center");
      const clipped = await label.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      expect(clipped).toBe(false);
    }
    await expect(page.locator(".rail-label")).toHaveText([
      "War Room",
      "Applications",
      "Interviews",
      "Email Sweep",
      "Job Leads",
      "Ready to Send",
      "Documents",
      "Answers",
      "Learn",
      "Platforms",
      "Websites",
      "Targeting",
      "Scans",
      "Tools",
      "Profile",
      "Settings",
    ]);
    await expect(page.locator(".rail-link").first()).toBeVisible();
    await expect(page.locator(".rail-link").nth(1)).toBeVisible();
    await expect(page.locator(".rail-link").nth(2)).toBeVisible();
    await expect(page.locator(".rail-link").nth(3)).toBeVisible();
    await expect(page.locator(".rail-link").nth(4)).toBeVisible();
    await expect(page.locator(".rail-link").nth(5)).toBeVisible();
    await expect(page.locator(".rail-link").nth(6)).toBeVisible();
    await expect(page.locator(".rail-link").nth(7)).toBeVisible();
    await expect(page.locator(".rail-link").nth(8)).toBeVisible();
    await expect(page.locator(".rail-link").nth(9)).toBeVisible();
    await expect(page.locator(".rail-link").nth(10)).toBeVisible();
    await expect(page.locator(".rail-link").nth(11)).toBeVisible();
    await expect(page.locator(".rail-link").nth(12)).toBeVisible();
  });
});

test.describe("the 900 px breakpoint", () => {
  test("is a bottom dock at 900 px wide", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 800 });
    await page.goto("/");
    const box = await page.locator("nav.rail").boundingBox();
    expect(box?.x).toBe(0);
    expect(box?.width).toBe(900);
    expect(box?.height).toBe(71);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBe(800);
  });

  test("is the 84 px left rail at 901 px wide", async ({ page }) => {
    await page.setViewportSize({ width: 901, height: 800 });
    await page.goto("/");
    const topbarBox = await page.locator("header.topbar").boundingBox();
    const box = await page.locator("nav.rail").boundingBox();
    expect(topbarBox).not.toBeNull();
    expect(box?.x).toBe(0);
    expect(box?.y).toBeGreaterThanOrEqual(72);
    expect(box?.width).toBe(84);
    expect(box?.height).toBe(800 - (box?.y ?? 0));
  });
});

test.describe("motion", () => {
  /** Every computed transition duration on the rail link, in seconds. One per property. */
  const durations = (page: Page): Promise<number[]> =>
    page
      .locator(".rail-link")
      .first()
      .evaluate((link) =>
        getComputedStyle(link)
          .transitionDuration.split(",")
          .map((part) => Number.parseFloat(part)),
      );

  test("every transition runs at 150 ms by default", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto("/");
    const all = await durations(page);
    // The link transitions its width, border color, text color and background color.
    expect(all).toHaveLength(4);
    // Width opens over 260 ms like the live rail; the color changes take 150 ms.
    expect(all.map((s) => Math.round(s * 1000)).sort()).toEqual([150, 150, 150, 260]);
  });

  test("every transition all but stops when the system asks for reduced motion", async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    const all = await durations(page);
    // The override is one value that applies to every listed property, so the list may be shorter.
    expect(all.length).toBeGreaterThanOrEqual(1);
    for (const seconds of all) expect(seconds).toBeLessThan(0.001);
    const properties = await page
      .locator(".rail-link")
      .first()
      .evaluate((link) => getComputedStyle(link).transitionProperty.split(",").length);
    expect(properties).toBe(4);
  });
});

test("lists only War Room, Applications, Interviews, Email Sweep, Job Leads, Ready to Send, Documents, Answers, Learn, Platforms, Websites, Targeting, Scans, Tools, Profile, and Settings and sends unknown hashes back to Overview", async ({
  page,
}) => {
  await page.goto("/");
  const links = page.locator("nav.rail a");
  await expect(links).toHaveCount(16);
  await expect(links.nth(0)).toHaveText("War Room");
  await expect(links.nth(0)).toHaveAttribute("href", "#overview");
  await expect(links.nth(1)).toHaveText("Applications");
  await expect(links.nth(1)).toHaveAttribute("href", "#applications");
  await expect(links.nth(2)).toHaveText("Interviews");
  await expect(links.nth(2)).toHaveAttribute("href", "#interviews");
  await expect(links.nth(3)).toHaveText("Email Sweep");
  await expect(links.nth(3)).toHaveAttribute("href", "#mail");
  await expect(links.nth(4)).toHaveText("Job Leads");
  await expect(links.nth(4)).toHaveAttribute("href", "#leads");
  await expect(links.nth(5)).toHaveText("Ready to Send");
  await expect(links.nth(5)).toHaveAttribute("href", "#ready");
  await expect(links.nth(6)).toHaveText("Documents");
  await expect(links.nth(6)).toHaveAttribute("href", "#documents");
  await expect(links.nth(7)).toHaveText("Answers");
  await expect(links.nth(7)).toHaveAttribute("href", "#answers");
  await expect(links.nth(8)).toHaveText("Learn");
  await expect(links.nth(8)).toHaveAttribute("href", "#learn");
  await expect(links.nth(9)).toHaveText("Platforms");
  await expect(links.nth(9)).toHaveAttribute("href", "#platforms");
  await expect(links.nth(10)).toHaveText("Websites");
  await expect(links.nth(10)).toHaveAttribute("href", "#websites");
  await expect(links.nth(11)).toHaveText("Targeting");
  await expect(links.nth(11)).toHaveAttribute("href", "#targeting");
  await expect(links.nth(12)).toHaveText("Scans");
  await expect(links.nth(12)).toHaveAttribute("href", "#scans");
  await expect(links.nth(13)).toHaveText("Tools");
  await expect(links.nth(13)).toHaveAttribute("href", "#tools");
  await expect(links.nth(14)).toHaveText("Profile");
  await expect(links.nth(14)).toHaveAttribute("href", "#profile");
  await expect(links.nth(15)).toHaveText("Settings");
  await expect(links.nth(15)).toHaveAttribute("href", "#settings");
  await expect(page.locator('[aria-current="page"]')).toHaveCount(1);
  await expect(
    page.getByRole("heading", { level: 1, name: "Welcome back to the War Room" }),
  ).toBeVisible();
  await expect(page.getByTestId("overview-empty")).toContainText("No tracker file found");

  await links.nth(15).click();
  await expect(page).toHaveURL(/\/#settings$/);
  await expect(page).toHaveTitle("Settings | Career Arsenal");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await expect(page.locator('[aria-current="page"]')).toHaveCount(1);
  await expect(page.locator('[aria-current="page"]')).toHaveAttribute("data-page", "settings");

  await page.goto("/#does-not-exist");
  await expect(page).toHaveURL(/\/#overview$/);
  await expect(page.getByTestId("overview-empty")).toBeVisible();

  await page.evaluate(() => {
    window.location.hash = "#not-a-page";
  });
  await expect(page).toHaveURL(/\/#overview$/);
  await expect(page.locator('[aria-current="page"]')).toHaveCount(1);
});
