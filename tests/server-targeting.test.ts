import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { createLiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import {
  MAX_PARAM_FILE_BYTES,
  type ParamFileReadResponse,
  type PresetsResponse,
  type TargetingRulesResponse,
} from "../arsenal/src/targeting/schema.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const staticDir = join(repoRoot, "arsenal", "public");
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function startTestServer(): Promise<{ server: RunningServer; dataRoot: string }> {
  const dataRoot = mkdtempSync(join(tmpdir(), "arsenal-srv-targeting-"));
  mkdirSync(join(dataRoot, "modes"), { recursive: true });
  mkdirSync(join(dataRoot, "config"), { recursive: true });
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  writeFileSync(join(dataRoot, "modes", "_profile.md"), "# Initial Profile\n", "utf8");
  writeFileSync(join(dataRoot, "modes", "_brief.md"), "## Hard DQ\n- No unpaid work\n", "utf8");
  writeFileSync(
    join(dataRoot, "portals.yml"),
    "queries:\n  - name: Core\n    query: core\n",
    "utf8",
  );

  const liveHub = createLiveHub();
  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      targeting: { dataRoot, liveHub },
    }),
  });
  cleanups.push(async () => {
    liveHub.close();
    await server.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  return { server, dataRoot };
}

describe("targeting HTTP routes", () => {
  it("serves presets, targeting rules, and allow-listed files with no-store caching", async () => {
    const { server } = await startTestServer();
    const res = await fetch(server.url + "/api/presets");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as PresetsResponse;
    expect(body.ok).toBe(true);
    expect(body.active).toBeNull();
    expect(body.params.queriesEnabled).toBe(1);

    const rulesRes = await fetch(server.url + "/api/targeting-rules");
    expect(rulesRes.status).toBe(200);
    const rules = (await rulesRes.json()) as TargetingRulesResponse;
    expect(rules.ok).toBe(true);
    expect(rules.brief).toHaveLength(1);
    expect(rules.lanes).toHaveLength(3);

    const fileRes = await fetch(
      server.url + "/api/presets/file?name=" + encodeURIComponent("modes/_brief.md"),
    );
    expect(fileRes.status).toBe(200);
    const fileJson = (await fileRes.json()) as ParamFileReadResponse;
    expect(fileJson.content).toContain("No unpaid work");

    // Reject non-allowlisted file names and extra query params.
    const badFile = await fetch(
      server.url + "/api/presets/file?name=" + encodeURIComponent("config/profile.yml"),
    );
    expect(badFile.status).toBe(400);
    const extraQuery = await fetch(server.url + "/api/presets?foo=bar");
    expect(extraQuery.status).toBe(400);
  });

  it("enforces CSRF header, Content-Type, strict schemas, size cap, and full preset round trip", async () => {
    const { server } = await startTestServer();
    const headers = {
      "Content-Type": "application/json",
      "X-Dashboard": "1",
      Origin: server.url,
    };

    // Missing X-Dashboard header -> 403
    const noHeader = await fetch(server.url + "/api/presets/save", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: server.url },
      body: JSON.stringify({ name: "Blocked" }),
    });
    expect(noHeader.status).toBe(403);

    // Wrong Content-Type -> 415
    const wrongCt = await fetch(server.url + "/api/presets/save", {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Dashboard": "1", Origin: server.url },
      body: JSON.stringify({ name: "WrongCT" }),
    });
    expect(wrongCt.status).toBe(415);

    // Extra key rejected by Zod .strict()
    const extraKey = await fetch(server.url + "/api/presets/save", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "One", extra: true }),
    });
    expect(extraKey.status).toBe(400);

    // Over 500 KB file write rejected
    const tooBig = await fetch(server.url + "/api/presets/file", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "modes/_brief.md",
        content: "a".repeat(MAX_PARAM_FILE_BYTES + 1),
      }),
    });
    expect(tooBig.status).toBe(400);

    // Save preset A, modify file, save preset B, switch back to A, edit, reset.
    const saveA = await fetch(server.url + "/api/presets/save", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Track A" }),
    });
    expect(saveA.status).toBe(200);

    const edit1 = await fetch(server.url + "/api/presets/file", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "modes/_profile.md", content: "# Track B Profile\n" }),
    });
    expect(edit1.status).toBe(200);

    const saveB = await fetch(server.url + "/api/presets/save", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Track B" }),
    });
    expect(saveB.status).toBe(200);

    const resetA = await fetch(server.url + "/api/presets/reset", {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(resetA.status).toBe(200);

    const afterReset = await fetch(
      server.url + "/api/presets/file?name=" + encodeURIComponent("modes/_profile.md"),
    );
    expect(((await afterReset.json()) as ParamFileReadResponse).content).toBe(
      "# Initial Profile\n",
    );

    const swB = await fetch(server.url + "/api/presets/switch", {
      method: "POST",
      headers,
      body: JSON.stringify({ slug: "track-b" }),
    });
    expect(swB.status).toBe(200);

    const afterSwitch = await fetch(
      server.url + "/api/presets/file?name=" + encodeURIComponent("modes/_profile.md"),
    );
    expect(((await afterSwitch.json()) as ParamFileReadResponse).content).toBe(
      "# Track B Profile\n",
    );
  });
});
