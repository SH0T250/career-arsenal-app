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

async function currentFileState(
  server: RunningServer,
  name: string,
): Promise<{
  expectedActive: string | null;
  expectedRevision: string;
  expectedGeneration: number;
}> {
  const res = await fetch(server.url + "/api/presets/file?name=" + encodeURIComponent(name));
  const json = (await res.json()) as ParamFileReadResponse;
  return {
    expectedActive: json.active,
    expectedRevision: json.revision,
    expectedGeneration: json.generation,
  };
}

async function currentPresetState(
  server: RunningServer,
): Promise<{ expectedActive: string | null; expectedLiveRevision: string | null }> {
  const res = await fetch(server.url + "/api/presets");
  const json = (await res.json()) as PresetsResponse;
  return { expectedActive: json.active, expectedLiveRevision: json.liveRevision };
}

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
    expect(body.params?.queriesEnabled).toBe(1);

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

    const badFile = await fetch(
      server.url + "/api/presets/file?name=" + encodeURIComponent("config/profile.yml"),
    );
    expect(badFile.status).toBe(400);
    const extraQuery = await fetch(server.url + "/api/presets?foo=bar");
    expect(extraQuery.status).toBe(400);
  });

  it("enforces CSRF, Content-Type, strict schemas, 500 KB cap with JSON escaping, 409 overwrite, and round trip", async () => {
    const { server } = await startTestServer();
    const headers = {
      "Content-Type": "application/json",
      "X-Dashboard": "1",
      Origin: server.url,
    };

    const noHeader = await fetch(server.url + "/api/presets/save", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: server.url },
      body: JSON.stringify({ name: "Blocked", ...(await currentPresetState(server)) }),
    });
    expect(noHeader.status).toBe(403);

    const wrongCt = await fetch(server.url + "/api/presets/save", {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Dashboard": "1", Origin: server.url },
      body: JSON.stringify({ name: "WrongCT", ...(await currentPresetState(server)) }),
    });
    expect(wrongCt.status).toBe(415);

    const extraKey = await fetch(server.url + "/api/presets/save", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "One", extra: true, ...(await currentPresetState(server)) }),
    });
    expect(extraKey.status).toBe(400);

    // 480 KB file with quotes and newlines (expands > 650 KB as JSON) must still succeed.
    const heavyJsonEscaped = '"\n'.repeat(240_000);
    const heavyRes = await fetch(server.url + "/api/presets/file", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "modes/_brief.md",
        content: heavyJsonEscaped,
        ...(await currentFileState(server, "modes/_brief.md")),
      }),
    });
    expect(heavyRes.status).toBe(200);
    // Restore brief.
    await fetch(server.url + "/api/presets/file", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "modes/_brief.md",
        content: "## Hard DQ\n- No unpaid work\n",
        ...(await currentFileState(server, "modes/_brief.md")),
      }),
    });

    // Over 500 KB decoded content rejected.
    const tooBig = await fetch(server.url + "/api/presets/file", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "modes/_brief.md",
        content: "a".repeat(MAX_PARAM_FILE_BYTES + 1),
        ...(await currentFileState(server, "modes/_brief.md")),
      }),
    });
    expect(tooBig.status).toBe(400);

    // Save A, collide -> 409, overwrite -> 200, edit, save B (activates B), switch A (restores A!).
    const saveA = await fetch(server.url + "/api/presets/save", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Track A", ...(await currentPresetState(server)) }),
    });
    expect(saveA.status).toBe(200);

    const collideA = await fetch(server.url + "/api/presets/save", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Track A", ...(await currentPresetState(server)) }),
    });
    expect(collideA.status).toBe(409);

    const edit1 = await fetch(server.url + "/api/presets/file", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "modes/_profile.md",
        content: "# Track B Profile\n",
        ...(await currentFileState(server, "modes/_profile.md")),
      }),
    });
    expect(edit1.status).toBe(200);

    const saveB = await fetch(server.url + "/api/presets/save", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Track B", ...(await currentPresetState(server)) }),
    });
    expect(saveB.status).toBe(200);

    const swA = await fetch(server.url + "/api/presets/switch", {
      method: "POST",
      headers,
      body: JSON.stringify({ slug: "track-a", ...(await currentPresetState(server)) }),
    });
    expect(swA.status).toBe(200);

    const afterSwitchA = await fetch(
      server.url + "/api/presets/file?name=" + encodeURIComponent("modes/_profile.md"),
    );
    expect(((await afterSwitchA.json()) as ParamFileReadResponse).content).toBe(
      "# Initial Profile\n",
    );

    const swB = await fetch(server.url + "/api/presets/switch", {
      method: "POST",
      headers,
      body: JSON.stringify({ slug: "track-b", ...(await currentPresetState(server)) }),
    });
    expect(swB.status).toBe(200);

    const afterSwitchB = await fetch(
      server.url + "/api/presets/file?name=" + encodeURIComponent("modes/_profile.md"),
    );
    expect(((await afterSwitchB.json()) as ParamFileReadResponse).content).toBe(
      "# Track B Profile\n",
    );
  });

  it("requires the reviewed revision for HTTP overwrites and handles collisions and stale revisions", async () => {
    const { server } = await startTestServer();
    const headers = {
      "Content-Type": "application/json",
      "X-Dashboard": "1",
      Origin: server.url,
    };
    const save = (body: Record<string, unknown>) =>
      fetch(server.url + "/api/presets/save", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    const listed = async () =>
      (await (await fetch(server.url + "/api/presets")).json()) as PresetsResponse;

    expect((await save({ name: "C++", ...(await currentPresetState(server)) })).status).toBe(200);

    // Normalized-name collision: C# maps to the same internal name as C++.
    const collide = await save({ name: "C#", ...(await currentPresetState(server)) });
    expect(collide.status).toBe(409);
    const collideBody = (await collide.json()) as { error?: { message?: string } };
    expect(collideBody.error?.message).toContain('"C++"');

    const revisionOf = async (slug: string) =>
      (await listed()).presets.find((item) => item.slug === slug)?.revision ?? null;

    // Overwrite without the reviewed revision is rejected by validation.
    const missing = await save({
      name: "C#",
      overwrite: true,
      ...(await currentPresetState(server)),
    });
    expect(missing.status).toBe(400);

    // Stale reviewed revision is rejected.
    const stale = await save({
      name: "C#",
      overwrite: true,
      expectedSnapshotRevision: "0".repeat(32),
      ...(await currentPresetState(server)),
    });
    expect(stale.status).toBe(409);

    // Confirmed overwrite with the reviewed revision succeeds.
    const ok = await save({
      name: "C#",
      overwrite: true,
      expectedSnapshotRevision: await revisionOf("c"),
      ...(await currentPresetState(server)),
    });
    expect(ok.status).toBe(200);
    expect((await listed()).presets.map((item) => item.name)).toEqual(["C#"]);
  });
});
