import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DATABASE_DIR, DATABASE_FILE } from "../arsenal/src/db/database.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

describe("openWorkspaceDatabase", () => {
  it("opens and migrates the workspace database under dataRoot/.arsenal", () => {
    const repo = tempDir("arsenal-ws-repo-");
    const engineDir = join(repo, "engine");
    const dataRoot = join(repo, "my-data");
    mkdirSync(engineDir);
    mkdirSync(dataRoot);

    const ws = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      expect(ws.path).toBe(join(dataRoot, DATABASE_DIR, DATABASE_FILE));
      expect(existsSync(ws.path)).toBe(true);
      const countRow = ws.db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get() as {
        n: number;
      };
      expect(countRow.n).toBeGreaterThanOrEqual(2);
    } finally {
      ws.close();
      // Safe to call twice.
      ws.close();
    }
  });

  it("places the database at repoRoot/.arsenal when dataRoot is engineDir", () => {
    const repo = tempDir("arsenal-ws-engine-");
    const engineDir = join(repo, "engine");
    mkdirSync(engineDir);

    const ws = openWorkspaceDatabase({ dataRoot: engineDir, engineDir });
    try {
      expect(ws.path).toBe(join(repo, DATABASE_DIR, DATABASE_FILE));
      expect(existsSync(join(engineDir, DATABASE_DIR))).toBe(false);
    } finally {
      ws.close();
    }
  });

  it("refuses a .arsenal link that redirects inside engineDir", () => {
    const repo = tempDir("arsenal-ws-link-");
    const engineDir = join(repo, "engine");
    const dataRoot = join(repo, "data");
    mkdirSync(engineDir);
    mkdirSync(dataRoot);
    const linkTarget = join(engineDir, "sneaky");
    mkdirSync(linkTarget);
    symlinkSync(linkTarget, join(dataRoot, DATABASE_DIR), "junction");

    expect(() => openWorkspaceDatabase({ dataRoot, engineDir })).toThrow(/inside/);
  });

  it("refuses a .arsenal link that redirects into a Claude Code plugin copy", () => {
    const base = tempDir("arsenal-ws-plugin-");
    const engineDir = join(base, "engine");
    const dataRoot = join(base, "workspace");
    const claudeDir = join(base, "claude-config");
    const pluginTarget = join(claudeDir, "plugins", "cache", "demo-plugin");
    mkdirSync(engineDir);
    mkdirSync(dataRoot);
    mkdirSync(pluginTarget, { recursive: true });
    symlinkSync(pluginTarget, join(dataRoot, DATABASE_DIR), "junction");

    expect(() =>
      openWorkspaceDatabase({ dataRoot, engineDir }, { CLAUDE_CONFIG_DIR: claudeDir }),
    ).toThrow(/points inside a Claude Code plugin install/);
  });

  it("refuses a dangling .arsenal symlink whose target lands inside a Claude Code plugin copy", () => {
    const base = tempDir("arsenal-ws-dangling-");
    const engineDir = join(base, "engine");
    const dataRoot = join(base, "workspace");
    const claudeDir = join(base, "claude-config");
    const pluginCache = join(claudeDir, "plugins", "cache");
    mkdirSync(engineDir);
    mkdirSync(dataRoot);
    mkdirSync(pluginCache, { recursive: true });
    const missingTarget = join(pluginCache, "future-plugin", "db-dir");
    symlinkSync(missingTarget, join(dataRoot, DATABASE_DIR), "junction");

    expect(() =>
      openWorkspaceDatabase({ dataRoot, engineDir }, { CLAUDE_CONFIG_DIR: claudeDir }),
    ).toThrow(/points inside a Claude Code plugin install/);
  });
});
