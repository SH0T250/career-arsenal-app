import { spawn, type ChildProcess } from "node:child_process";
import { expect, test, type Page } from "@playwright/test";
import { repoRootFromImport } from "../arsenal/src/paths.ts";

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

const repoRoot = repoRootFromImport(import.meta.url);

const PAGES: { id: string; heading: string; content: string }[] = [
  { id: "overview", heading: "War Room", content: "Northwind Labs" },
  { id: "applications", heading: "Applications", content: "Tidewater Logistics" },
  { id: "interviews", heading: "Interviews", content: "Northwind Labs" },
  { id: "mail", heading: "Email Sweep", content: "Morgan Ellis" },
  { id: "leads", heading: "Job Leads", content: "Larkspur Financial" },
  { id: "ready", heading: "Ready to Send", content: "Copper Finch Media" },
  { id: "documents", heading: "Documents", content: "Brightwater Energy" },
  { id: "answers", heading: "Answers", content: "salary expectations" },
  { id: "learn", heading: "Learn", content: "Kubernetes" },
  { id: "platforms", heading: "Platforms", content: "Beacon Eval" },
  { id: "websites", heading: "Powerful Websites", content: "Levels.fyi" },
  { id: "targeting", heading: "Targeting", content: "Platform Engineer" },
  { id: "scans", heading: "Scans", content: "Recent Runs" },
  { id: "tools", heading: "Tools and connectors", content: "SQLite workspace" },
  { id: "profile", heading: "Quinn Hale", content: "Riverton, Exampleland" },
  { id: "settings", heading: "Settings", content: "Accent color" },
];

test.describe.configure({ mode: "serial" });

let demo: ChildProcess | undefined;
let demoUrl = "";
let demoLog = "";

test.beforeAll(async () => {
  demo = spawn(
    process.execPath,
    [repoRoot + "/arsenal/scripts/demo.ts", "--no-open", "--port", "7813"],
    { cwd: repoRoot, env: { ...process.env, CI: "true" }, stdio: ["ignore", "pipe", "pipe"] },
  );
  demo.stdout?.on("data", (chunk: Buffer) => (demoLog += chunk.toString()));
  demo.stderr?.on("data", (chunk: Buffer) => (demoLog += chunk.toString()));
  for (let i = 0; i < 300; i += 1) {
    const match = /Demo mode is ready at (http:\/\/127\.0\.0\.1:\d+)/.exec(demoLog);
    if (match?.[1]) {
      demoUrl = match[1];
      return;
    }
    if (demo.exitCode !== null) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("npm run demo did not start: " + demoLog);
});

test.afterAll(async () => {
  if (demo && demo.exitCode === null) {
    demo.kill("SIGTERM");
    await new Promise((done) => demo?.once("exit", done));
  }
});

async function watchCsp(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.__cspViolations?.push(event.violatedDirective + " " + event.blockedURI);
    });
  });
}

test("demo mode shows the Demo Mode chip and fills every page, with no CSP violations", async ({
  page,
}) => {
  await watchCsp(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  for (const entry of PAGES) {
    await page.goto(demoUrl + "/#" + entry.id);
    const chip = page.locator("#demo-mode-chip");
    await expect(chip, entry.id).toBeVisible();
    await expect(chip).toContainText("Demo Mode");
    await expect(chip.locator(".sr-only")).toHaveCount(1);
    await expect(
      page.getByRole("heading", { name: entry.heading }).first(),
      entry.id,
    ).toBeVisible();
    await expect(page.locator("#main"), entry.id).toContainText(entry.content);
    expect(await page.evaluate(() => window.__cspViolations ?? []), entry.id).toEqual([]);
  }

  await page.goto(demoUrl + "/prep?id=1");
  await expect(page.locator("#demo-mode-chip")).toBeVisible();
  await expect(page.locator("#demo-mode-chip")).toContainText("Demo Mode");
  await expect(
    page.getByRole("heading", { name: /Interview prep pack: Northwind Labs/ }),
  ).toBeVisible();
  expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
  expect(errors).toEqual([]);
});

test("the normal server does not report demo mode", async ({ request, baseURL }) => {
  const res = await request.get((baseURL ?? "") + "/api/demo");
  expect(res.ok()).toBe(true);
  expect(await res.json()).toEqual({ ok: true, demo: false });
});

test("demo top bar keeps profiles and status controls separate across screen widths", async ({
  page,
}) => {
  await watchCsp(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(demoUrl + "/#overview");
  await expect(page.locator("#demo-mode-chip")).toBeVisible();
  await expect(page.locator("#profile-switcher button[role='radio']")).toHaveCount(3);

  for (const extra of [false, true]) {
    if (extra) {
      await page.evaluate(() => {
        const switcher = document.getElementById("profile-switcher");
        const original = switcher?.querySelector("button[role='radio']");
        if (!switcher || !original) throw new Error("profile switcher missing");
        for (let i = 1; i <= 4; i += 1) {
          const button = original.cloneNode(true);
          button.textContent = "Extra Profile " + String(i);
          switcher.append(button);
        }
      });
    }
    if (!extra) {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.reload();
      await expect(page.locator("#demo-mode-chip")).toBeVisible();
      await expect(page.locator("#topbar-date")).toBeVisible();
      await expect(page.locator("#last-scan-link")).toBeVisible();
      await page.emulateMedia({ reducedMotion: "no-preference" });
    }
    for (const width of [1920, 1440, 1400, 1280, 1279, 1201, 1024, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect
        .poll(
          async () =>
            page.evaluate((withExtra) => {
              const problems: string[] = [];
              const switcher = document.getElementById("profile-switcher");
              const header = document.querySelector("header.topbar");
              if (!switcher || !header) return ["missing header"];
              const controls = Array.from(
                header.querySelectorAll(
                  ".topbar-left > *, .topbar-meta > *, .topbar-right > .global-search, .topbar-utilities",
                ),
              ).filter((el) => el.getBoundingClientRect().width > 0);
              controls.forEach((el, index) => {
                const a = el.getBoundingClientRect();
                if (a.left < -1 || a.right > window.innerWidth + 1)
                  problems.push("outside viewport: " + (el.id || el.className));
                for (const other of controls.slice(index + 1)) {
                  const b = other.getBoundingClientRect();
                  const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
                  const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
                  if (x > 1 && y > 1)
                    problems.push(
                      "overlap: " +
                        (el.id || el.className) +
                        " and " +
                        (other.id || other.className),
                    );
                }
              });
              if (!withExtra && switcher.scrollWidth > switcher.clientWidth + 1)
                problems.push("profile labels clipped");
              if (window.innerWidth >= 901) {
                const rail = document.querySelector("nav.rail");
                if (
                  rail &&
                  rail.getBoundingClientRect().top < header.getBoundingClientRect().bottom - 1
                )
                  problems.push("navigation overlaps header");
              }
              return problems;
            }, extra),
          { message: "top bar at " + String(width) + (extra ? " with extra profiles" : "") },
        )
        .toEqual([]);
    }
  }
  expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
});
