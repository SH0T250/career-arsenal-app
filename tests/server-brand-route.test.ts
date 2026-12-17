import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { appRoutes, BRAND_MARK_PATH, confinedBrandDir } from "../arsenal/src/server/routes.ts";
import { rawRequest } from "./http-client.ts";

const MARK = "<svg>test mark</svg>";

let base: string;
const servers: RunningServer[] = [];

/** Links a folder. A junction on Windows needs no admin rights. */
function linkDir(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

/** A fake repository root under the temp folder, and a server that serves its logo. */
async function serveRoot(name: string, build: (root: string) => void): Promise<RunningServer> {
  const root = join(base, name);
  mkdirSync(join(root, "public"), { recursive: true });
  build(root);
  const server = await startServer({
    port: 0,
    staticDir: join(root, "public"),
    routes: appRoutes(root),
  });
  servers.push(server);
  return server;
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "arsenal-brand-"));
});

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
  rmSync(base, { recursive: true, force: true });
});

describe("logo route when docs/assets is not in place", () => {
  it("serves the logo when the folder is a plain folder in the repository", async () => {
    const server = await serveRoot("ok", (root) => {
      mkdirSync(join(root, "docs", "assets"), { recursive: true });
      writeFileSync(join(root, "docs", "assets", "career-arsenal-mark.svg"), MARK);
    });
    const res = await rawRequest(server.port, { path: BRAND_MARK_PATH });
    expect(res.status).toBe(200);
    expect(res.body).toBe(MARK);
  });

  it.each([
    ["docs/assets does not exist", () => undefined],
    [
      "docs is a file, not a folder",
      (root: string) => writeFileSync(join(root, "docs"), "not a folder"),
    ],
    [
      "docs/assets has no logo file",
      (root: string) => mkdirSync(join(root, "docs", "assets"), { recursive: true }),
    ],
  ])("answers 404, not 500, for GET and HEAD when %s", async (label, build) => {
    const server = await serveRoot(label.replaceAll(/\W+/g, "-"), build);
    for (const method of ["GET", "HEAD"]) {
      const res = await rawRequest(server.port, { method, path: BRAND_MARK_PATH });
      expect(res.status, method).toBe(404);
      expect(res.headers["content-type"], method).toBe("application/json; charset=utf-8");
    }
  });

  it("answers 404 when docs/assets is a link that leads outside the repository", async () => {
    const server = await serveRoot("escape", (root) => {
      const outside = join(base, "escape-outside");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "career-arsenal-mark.svg"), "<svg>outside</svg>");
      mkdirSync(join(root, "docs"), { recursive: true });
      linkDir(outside, join(root, "docs", "assets"));
    });
    for (const method of ["GET", "HEAD"]) {
      const res = await rawRequest(server.port, { method, path: BRAND_MARK_PATH });
      expect(res.status, method).toBe(404);
      expect(res.body).not.toContain("outside");
    }
  });

  it("answers 404 when docs is a link that leads outside the repository", async () => {
    const server = await serveRoot("escape-docs", (root) => {
      const outside = join(base, "escape-docs-outside");
      mkdirSync(join(outside, "assets"), { recursive: true });
      writeFileSync(join(outside, "assets", "career-arsenal-mark.svg"), "<svg>outside</svg>");
      linkDir(outside, join(root, "docs"));
    });
    const res = await rawRequest(server.port, { path: BRAND_MARK_PATH });
    expect(res.status).toBe(404);
  });

  it("still serves the logo when docs/assets is a link that stays inside the repository", async () => {
    const server = await serveRoot("inside-link", (root) => {
      mkdirSync(join(root, "elsewhere-in-repo"), { recursive: true });
      writeFileSync(join(root, "elsewhere-in-repo", "career-arsenal-mark.svg"), MARK);
      mkdirSync(join(root, "docs"), { recursive: true });
      linkDir(join(root, "elsewhere-in-repo"), join(root, "docs", "assets"));
    });
    const res = await rawRequest(server.port, { path: BRAND_MARK_PATH });
    expect(res.status).toBe(200);
    expect(res.body).toBe(MARK);
  });

  it("returns null for a missing folder and rethrows faults that are not 'missing'", async () => {
    await expect(confinedBrandDir(join(base, "no-such-root"))).resolves.toBeNull();
    // A NUL byte makes realpath fail with a code that is not a missing-folder code.
    await expect(confinedBrandDir(join(base, "bad\0root"))).rejects.toThrow();
  });
});
