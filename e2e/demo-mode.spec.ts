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
