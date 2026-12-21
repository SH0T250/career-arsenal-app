import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { profileResponseSchema } from "../arsenal/src/profile/schema.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { rawRequest } from "./http-client.ts";
import { publicDir } from "./shell-paths.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const demoDir = join(repoRoot, "demo");
const cleanupServers: RunningServer[] = [];
const cleanupDirs: string[] = [];

async function launchProfileServer(dataRoot: string): Promise<RunningServer> {
  const server = await startServer({
    port: 0,
    staticDir: publicDir,
    routes: appRoutes(repoRoot, { profile: { dataRoot } }),
  });
  cleanupServers.push(server);
  return server;
}

afterEach(async () => {
  while (cleanupServers.length > 0) {
    const server = cleanupServers.pop();
    if (server) await server.close();
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("GET /api/profile", () => {
  it("returns Zod-valid demo profile with ETag and supports 304 Not Modified", async () => {
    const server = await launchProfileServer(demoDir);
    const first = await rawRequest(server.port, { path: "/api/profile" });
    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.headers["etag"]).toMatch(/^W\/"[0-9a-f]{24}"$/);

    const parsed = profileResponseSchema.parse(JSON.parse(first.body));
    expect(parsed.filesLoaded).toBe(4);
    expect(parsed.config.identity.name).toBe("Quinn Hale");
    expect(parsed.documents.cv.present).toBe(true);

    const second = await rawRequest(server.port, {
      path: "/api/profile",
      headers: { "If-None-Match": first.headers["etag"] ?? "" },
    });
    expect(second.status).toBe(304);
    expect(second.body).toBe("");
  });

  it("changes ETag when a profile file is updated on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ca-srv-profile-"));
    cleanupDirs.push(dir);
    mkdirSync(join(dir, "config"), { recursive: true });
    cpSync(join(demoDir, "config", "profile.yml"), join(dir, "config", "profile.yml"));

    const server = await launchProfileServer(dir);
    const r1 = await rawRequest(server.port, { path: "/api/profile" });
    expect(r1.status).toBe(200);
    const etag1 = r1.headers["etag"] ?? "";

    writeFileSync(join(dir, "cv.md"), "# Updated CV\n\nNew content.");
    const r2 = await rawRequest(server.port, {
      path: "/api/profile",
      headers: { "If-None-Match": etag1 },
    });
    expect(r2.status).toBe(200);
    expect(r2.headers["etag"]).not.toBe(etag1);
    const body = profileResponseSchema.parse(JSON.parse(r2.body));
    expect(body.filesLoaded).toBe(2);
    expect(body.documents.cv.headings[0]?.text).toBe("Updated CV");
  });

  it("returns 200 with graceful empty state on an empty workspace and parseError on bad YAML", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ca-srv-profile-empty-"));
    cleanupDirs.push(dir);
    const server = await launchProfileServer(dir);

    const emptyRes = await rawRequest(server.port, { path: "/api/profile" });
    expect(emptyRes.status).toBe(200);
    const emptyBody = profileResponseSchema.parse(JSON.parse(emptyRes.body));
    expect(emptyBody.hasAnyFile).toBe(false);

    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "config", "profile.yml"), "name: [broken");
    const badRes = await rawRequest(server.port, { path: "/api/profile" });
    expect(badRes.status).toBe(200);
    const badBody = profileResponseSchema.parse(JSON.parse(badRes.body));
    expect(badBody.config.present).toBe(true);
    expect(badBody.config.readable).toBe(false);
    expect(badBody.config.parseError).toContain("valid YAML");
  });
});
