import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { DATA_ROOT_MARKER, DEFAULT_PORT, loadConfig } from "../arsenal/src/server/config.ts";

const made: string[] = [];
afterAll(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

/** A fake repository with an engine folder, optionally holding the marker file. */
function fakeRepo(marker?: string): { repo: string; engine: string } {
  const repo = mkdtempSync(join(tmpdir(), "arsenal-config-"));
  made.push(repo);
  const engine = join(repo, "engine");
  mkdirSync(engine);
  if (marker !== undefined) writeFileSync(join(engine, DATA_ROOT_MARKER), marker);
  return { repo, engine };
}

describe("data root precedence", () => {
  const ROOT = "CAREER_OPS_ROOT";
  const DATA_DIR = "CAREER_OPS_DATA_DIR";

  it("prefers the root variable over everything else", () => {
    const { repo } = fakeRepo("../from-marker");
    const env = { [ROOT]: resolve(repo, "a"), [DATA_DIR]: resolve(repo, "b") };
    expect(loadConfig(env, repo).dataRoot).toBe(resolve(repo, "a"));
  });

  it("uses the data-dir variable when the root variable is unset or blank", () => {
    const { repo } = fakeRepo("../from-marker");
    expect(loadConfig({ [DATA_DIR]: resolve(repo, "b") }, repo).dataRoot).toBe(resolve(repo, "b"));
    expect(loadConfig({ [ROOT]: "  ", [DATA_DIR]: resolve(repo, "b") }, repo).dataRoot).toBe(
      resolve(repo, "b"),
    );
  });

  it("then the marker file, resolved from the engine folder", () => {
    const { repo } = fakeRepo("  ../demo\n");
    expect(loadConfig({}, repo).dataRoot).toBe(resolve(repo, "demo"));
  });

  it("then the engine folder itself", () => {
    const { repo, engine } = fakeRepo();
    expect(loadConfig({}, repo).dataRoot).toBe(engine);
    expect(loadConfig({}, fakeRepo("   \n").repo).dataRoot).toMatch(/engine$/);
  });

  it("ignores a marker it cannot read, like the engine, without printing its path", () => {
    const { repo, engine } = fakeRepo();
    // A folder with the marker's name: it exists, but reading it fails.
    mkdirSync(join(engine, DATA_ROOT_MARKER));
    const spies = (["log", "error", "warn", "info", "debug"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => undefined),
    );
    try {
      expect(loadConfig({}, repo).dataRoot).toBe(engine);
      expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("resolves a relative variable from the engine folder, like the engine does", () => {
    const { repo } = fakeRepo();
    expect(loadConfig({ [ROOT]: "../demo" }, repo).dataRoot).toBe(resolve(repo, "demo"));
  });
});

describe("port setting", () => {
  const { repo } = fakeRepo();

  it("defaults to 7777 when PORT is unset or blank", () => {
    expect(loadConfig({}, repo).port).toBe(DEFAULT_PORT);
    expect(loadConfig({ PORT: "" }, repo).port).toBe(DEFAULT_PORT);
  });

  it("reads a valid port", () => {
    expect(loadConfig({ PORT: "8080" }, repo).port).toBe(8080);
  });

  it.each(["abc", "0", "-1", "70000", "80.5", "8080abc"])("refuses PORT=%s", (value) => {
    expect(() => loadConfig({ PORT: value }, repo)).toThrow(/Invalid environment setting: PORT/);
  });

  it("refuses PORT=80 with a reason, because browsers leave :80 out of the address", () => {
    expect(() => loadConfig({ PORT: "80" }, repo)).toThrow(
      /Invalid environment setting: PORT\. PORT 80 is not supported, pick another port such as 7777\./,
    );
  });

  it("does not echo the bad value back", () => {
    expect(() => loadConfig({ PORT: "token-like-value" }, repo)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("token-like-value") }),
    );
  });
});

describe("plugin install copy refusal", () => {
  it("refuses CAREER_OPS_ROOT, CAREER_OPS_DATA_DIR, and marker inside a Claude Code plugin copy", () => {
    const base = mkdtempSync(join(tmpdir(), "arsenal-plugin-"));
    made.push(base);
    const claudeDir = join(base, "claude-config");
    const cacheTarget = join(claudeDir, "plugins", "cache", "demo-plugin", "1.0.0");
    const marketTarget = join(claudeDir, "plugins", "marketplaces", "demo-plugin");
    const syncedTarget = join(claudeDir, "plugins", "synced", "demo-plugin");
    mkdirSync(cacheTarget, { recursive: true });
    mkdirSync(marketTarget, { recursive: true });
    mkdirSync(syncedTarget, { recursive: true });

    const { repo } = fakeRepo();
    expect(() =>
      loadConfig({ CLAUDE_CONFIG_DIR: claudeDir, CAREER_OPS_ROOT: cacheTarget }, repo),
    ).toThrow(/CAREER_OPS_ROOT points inside a Claude Code plugin install/);

    expect(() =>
      loadConfig({ CLAUDE_CONFIG_DIR: claudeDir, CAREER_OPS_DATA_DIR: marketTarget }, repo),
    ).toThrow(/CAREER_OPS_DATA_DIR points inside a Claude Code plugin install/);

    const withMarker = fakeRepo(syncedTarget);
    expect(() => loadConfig({ CLAUDE_CONFIG_DIR: claudeDir }, withMarker.repo)).toThrow(
      /\.career-ops-data points inside a Claude Code plugin install/,
    );
  });

  it("refuses explicit roots inside CLAUDE_CODE_PLUGIN_CACHE_DIR without echoing the path", () => {
    const base = mkdtempSync(join(tmpdir(), "arsenal-plugin-cache-"));
    made.push(base);
    const customCache = join(base, "custom-plugins");
    const inside = join(customCache, "cache", "secret-dir-name");
    mkdirSync(inside, { recursive: true });

    const { repo } = fakeRepo();
    expect(() =>
      loadConfig({ CLAUDE_CODE_PLUGIN_CACHE_DIR: customCache, CAREER_OPS_ROOT: inside }, repo),
    ).toThrow(expect.objectContaining({ message: expect.not.stringContaining("secret-dir-name") }));
  });

  it("refuses a symlink pointing inside a Claude Code plugin copy via native realpath", () => {
    const base = mkdtempSync(join(tmpdir(), "arsenal-plugin-link-"));
    made.push(base);
    const claudeDir = join(base, "claude-config");
    const target = join(claudeDir, "plugins", "cache", "demo-plugin");
    const alias = join(base, "friendly-alias");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, alias, "junction");

    const { repo } = fakeRepo();
    expect(() =>
      loadConfig({ CLAUDE_CONFIG_DIR: claudeDir, CAREER_OPS_ROOT: join(alias, "nested") }, repo),
    ).toThrow(/CAREER_OPS_ROOT points inside a Claude Code plugin install/);
  });
});
