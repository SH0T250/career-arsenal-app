import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { appRoutes, BRAND_MARK_PATH } from "../arsenal/src/server/routes.ts";
import { rawRequest, writeHeaders } from "./http-client.ts";
import { publicDir, readPublic, repoRoot } from "./shell-paths.ts";

let server: RunningServer;
let port: number;

beforeAll(async () => {
  server = await startServer({ port: 0, staticDir: publicDir, routes: appRoutes(repoRoot) });
  port = server.port;
});

afterAll(async () => {
  await server.close();
});

const TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

function typeFor(path: string): string {
  const ext = path.slice(path.lastIndexOf("."));
  const type = TYPES[ext];
  if (!type) throw new Error(`No expected type for ${path}`);
  return type;
}

/** Every same-site URL the shell asks for: links in index.html, url() in CSS, and JS imports. */
function linkedUrls(): string[] {
  const urls = new Set<string>();
  const html = readPublic("index.html");
  for (const match of html.matchAll(/(?:href|src)="(\/[^"]*)"/g)) urls.add(match[1] ?? "");
  const queue = [...urls].filter((url) => url.endsWith(".js") || url.endsWith(".css"));
  const seen = new Set<string>();
  while (queue.length > 0) {
    const url = queue.pop() ?? "";
    if (seen.has(url)) continue;
    seen.add(url);
    const text = readPublic(url.slice(1));
    const base = new URL(url, "http://local.test");
    const refs = url.endsWith(".css")
      ? [...text.matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1] ?? "")
      : [...text.matchAll(/^import [^;]*? from "([^"]+)";$/gm)].map((m) => m[1] ?? "");
    for (const ref of refs) {
      const resolved = new URL(ref, base).pathname;
      urls.add(resolved);
      if (resolved.endsWith(".js") || resolved.endsWith(".css")) queue.push(resolved);
    }
  }
  return [...urls].sort();
}

describe("design shell over HTTP", () => {
  it("serves the shell page at /", async () => {
    const res = await rawRequest(port, { path: "/" });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.body).toContain('<nav class="rail" id="rail" aria-label="Main">');
  });

  it("finds every stylesheet, script, font and the logo the shell links to", () => {
    expect(linkedUrls()).toEqual([
      "/brand/career-arsenal-mark.svg",
      "/css/action-queue.css",
      "/css/answers.css",
      "/css/applications.css",
      "/css/demo-mode.css",
      "/css/documents.css",
      "/css/edit-mode.css",
      "/css/fonts.css",
      "/css/interviews.css",
      "/css/leads.css",
      "/css/learn.css",
      "/css/mail.css",
      "/css/overview.css",
      "/css/platforms.css",
      "/css/profile.css",
      "/css/ready.css",
      "/css/scans.css",
      "/css/settings.css",
      "/css/shell.css",
      "/css/targeting.css",
      "/css/tokens.css",
      "/css/tools.css",
      "/css/topbar.css",
      "/css/websites.css",
      "/fonts/jetbrains-mono-latin-wght-normal.woff2",
      "/fonts/outfit-latin-wght-normal.woff2",
      "/js/action-queue-model.js",
      "/js/action-queue.js",
      "/js/answers-model.js",
      "/js/app.js",
      "/js/applications-model.js",
      "/js/boot.js",
      "/js/demo-mode.js",
      "/js/documents-model.js",
      "/js/edit-mode.js",
      "/js/edit-model.js",
      "/js/icons.js",
      "/js/interviews-model.js",
      "/js/leads-model.js",
      "/js/learn-model.js",
      "/js/live.js",
      "/js/mail-model.js",
      "/js/nav.js",
      "/js/overview-model.js",
      "/js/pages/answers.js",
      "/js/pages/applications.js",
      "/js/pages/documents.js",
      "/js/pages/interviews.js",
      "/js/pages/leads.js",
      "/js/pages/learn.js",
      "/js/pages/mail.js",
      "/js/pages/overview.js",
      "/js/pages/platforms.js",
      "/js/pages/profile.js",
      "/js/pages/ready.js",
      "/js/pages/scans.js",
      "/js/pages/settings.js",
      "/js/pages/targeting.js",
      "/js/pages/tools.js",
      "/js/pages/websites.js",
      "/js/platforms-model.js",
      "/js/prep-model.js",
      "/js/profile-model.js",
      "/js/ready-model.js",
      "/js/router.js",
      "/js/scans-model.js",
      "/js/settings-model.js",
      "/js/targeting-model.js",
      "/js/tools-model.js",
      "/js/topbar-model.js",
      "/js/topbar.js",
      "/js/websites-model.js",
    ]);
  });

  it("answers every linked file with 200, its type and the security headers", async () => {
    for (const url of linkedUrls()) {
      const res = await rawRequest(port, { path: url });
      expect(res.status, url).toBe(200);
      expect(res.headers["content-type"], url).toBe(typeFor(url));
      expect(res.headers["x-content-type-options"], url).toBe("nosniff");
      expect(res.headers["cache-control"], url).toBe("no-store");
      expect(res.headers["content-security-policy"], url).toContain("style-src 'self';");
    }
  });

  it("serves the logo byte for byte from docs/assets", async () => {
    const res = await rawRequest(port, { path: BRAND_MARK_PATH });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/svg+xml");
    expect(res.body).toBe(
      readFileSync(join(repoRoot, "docs", "assets", "career-arsenal-mark.svg"), "utf8"),
    );
  });

  it("answers HEAD on the logo with headers and no body", async () => {
    const res = await rawRequest(port, { method: "HEAD", path: BRAND_MARK_PATH });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/svg+xml");
    expect(Number(res.headers["content-length"])).toBeGreaterThan(0);
    expect(res.body).toBe("");
  });

  it("refuses writes to the logo and the static files", async () => {
    for (const path of [BRAND_MARK_PATH, "/css/tokens.css", "/"]) {
      for (const method of ["POST", "PUT", "DELETE"]) {
        const bare = await rawRequest(port, { method, path });
        expect(bare.status, `${method} ${path}`).toBe(403);
        const samePage = await rawRequest(port, { method, path, headers: writeHeaders(port) });
        expect(samePage.status, `${method} ${path}`).toBe(404);
      }
    }
  });

  it.each([
    ["/brand/../package.json", [400]],
    ["/brand/%2e%2e/%2e%2e/package.json", [400]],
    ["/fonts/../../src/server/app.ts", [400]],
    ["/%2e%2e/scripts/serve.ts", [400]],
    ["/brand/other.svg", [404]],
    ["/brand/career-arsenal-mark.svg/x", [404]],
    ["/fonts/", [404]],
    ["/js/missing.js", [404]],
  ])("does not serve %s", async (path, statuses) => {
    const res = await rawRequest(port, { path });
    expect(statuses).toContain(res.status);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
  });

  it("still answers the health check", async () => {
    const res = await rawRequest(port, { path: "/api/health" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, app: "career-arsenal" });
  });
});
