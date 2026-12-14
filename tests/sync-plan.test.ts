import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findRepoRoot } from "../arsenal/src/paths.ts";
import { loadUpstreamConfig } from "../arsenal/src/upstream-config.ts";
import {
  assertSafeBranch,
  compareVersions,
  decideSync,
  evaluateSyncSummaries,
  formatDecision,
  requireLatestRelease,
  syncPullsFromHeads,
  newestVersion,
  parseTagNames,
  syncBranchName,
  syncPullRequestBody,
} from "../arsenal/src/sync-plan.ts";

const root = findRepoRoot(fileURLToPath(new URL(".", import.meta.url)));

describe("release tag selection", () => {
  const config = loadUpstreamConfig(root);

  it("picks the newest release tag and ignores other tags and peeled refs", () => {
    const prefix = config.tagPrefix;
    const output = [
      `aaa\trefs/tags/${prefix}1.40.0`,
      `bbb\trefs/tags/${prefix}1.41.0`,
      `ccc\trefs/tags/${prefix}1.41.0^{}`,
      "ddd\trefs/tags/web-v0.19.0",
      `eee\trefs/tags/${prefix}1.9.0`,
      `fff\trefs/tags/${prefix}1.10.0`,
    ].join("\n");
    expect(newestVersion(parseTagNames(output), prefix)).toBe("1.41.0");
  });

  it("compares numeric versions so 1.10 is newer than 1.9", () => {
    expect(compareVersions("1.9.0", "1.10.0")).toBe(-1);
    expect(compareVersions("1.41.0", "1.41.0")).toBe(0);
  });
});

describe("sync decisions", () => {
  it("skips when the recorded version is already the latest", () => {
    const decision = decideSync({
      current: "1.41.0",
      latest: "1.41.0",
      openPulls: [],
      dryRun: true,
    });
    expect(decision.action).toBe("up-to-date");
    expect(formatDecision(decision)).toContain("No pull request opened");
  });

  it("reports a newer tag in dry-run without opening a pull request", () => {
    const decision = decideSync({
      current: "1.40.0",
      latest: "1.41.0",
      openPulls: [],
      dryRun: true,
    });
    expect(decision.action).toBe("dry-run");
    expect(formatDecision(decision)).toContain("Would open a pull request");
    expect(formatDecision(decision)).toContain("No pull request opened");
  });

  it("does not open a second pull request when the same version is already open", () => {
    const decision = decideSync({
      current: "1.40.0",
      latest: "1.41.0",
      openPulls: [{ number: 12, version: "1.41.0" }],
      dryRun: false,
    });
    expect(decision.action).toBe("already-open");
    expect(decision.openPrNumber).toBe(12);
  });

  it("does not let an older sync pull request hide a newer release", () => {
    const decision = decideSync({
      current: "1.41.0",
      latest: "1.43.0",
      openPulls: [{ number: 4, version: "1.42.0" }],
      dryRun: false,
    });
    expect(decision.action).toBe("open-pr");
    expect(decision.olderPulls.map((pull) => pull.number)).toEqual([4]);
    expect(formatDecision(decision)).toContain("#4");
    expect(formatDecision(decision)).toContain("does not block");
  });

  it("prepares one pull request when a newer tag exists and none is open", () => {
    const decision = decideSync({
      current: "1.40.0",
      latest: "1.41.0",
      openPulls: [],
      dryRun: false,
    });
    expect(decision.action).toBe("open-pr");
    expect(syncBranchName("1.41.0")).toBe("sync/engine-v1.41.0");
  });

  it("refuses to push main or any branch outside the sync prefix", () => {
    expect(() => assertSafeBranch("main")).toThrow(/Refusing/);
    expect(() => assertSafeBranch("sync/engine-v1.41.0;touch")).toThrow(/Refusing/);
    expect(() => assertSafeBranch("sync/engine-v1.41.0")).not.toThrow();
  });

  it("matches sync pull requests by head branch, not by title", () => {
    expect(
      syncPullsFromHeads([
        { number: 4, headRefName: "feature/page" },
        { number: 9, headRefName: "sync/engine-v1.42.0" },
      ]),
    ).toEqual([{ number: 9, version: "1.42.0" }]);
  });

  it("fails closed when no release tag exists", () => {
    expect(() => requireLatestRelease(null)).toThrow(/up to date/);
  });

  it("requires every summary to pass on the tested commit", () => {
    const sha = "a".repeat(40);
    const other = "b".repeat(40);
    const lines = [
      "check (ubuntu-latest)",
      "check (windows-latest)",
      "check (macos-latest)",
      "engine (ubuntu-latest, 1/2)",
      "engine (ubuntu-latest, 2/2)",
      "engine (windows-latest, 1/2)",
      "engine (windows-latest, 2/2)",
      "engine (macos-latest, 1/2)",
      "engine (macos-latest, 2/2)",
    ].map((label) => `${sha} ${label}: passed`);
    expect(evaluateSyncSummaries(lines, sha).ok).toBe(true);
    expect(evaluateSyncSummaries(lines.slice(1), sha).ok).toBe(false);
    expect(evaluateSyncSummaries([`${other} check (ubuntu-latest): passed`], sha).ok).toBe(false);
    const failed = lines.map((line, index) =>
      index === 0 ? line.replace("passed", "failed") : line,
    );
    expect(evaluateSyncSummaries(failed, sha).ok).toBe(false);
  });
});

describe("sync pull request body", () => {
  it("includes the version pair and the test summary", () => {
    const body = syncPullRequestBody({
      current: "1.40.0",
      latest: "1.41.0",
      sha: "a".repeat(40),
      summaries: ["check (ubuntu-latest): passed", "engine (windows-latest, 2/2): failed"],
    });
    expect(body).toContain("v1.40.0");
    expect(body).toContain("v1.41.0");
    expect(body).toContain("does not push to main");
    expect(body).toContain("check (ubuntu-latest): passed");
    expect(body).toContain("engine (windows-latest, 2/2): failed");
    expect(body).not.toContain("\u2014");
  });
});

describe("recorded engine version", () => {
  it("matches the imported engine package and version file", () => {
    const recorded = readFileSync(resolve(root, "arsenal/UPSTREAM_VERSION"), "utf8").trim();
    const pkg = JSON.parse(readFileSync(resolve(root, "engine/package.json"), "utf8")) as {
      version?: string;
    };
    const engineVersion = readFileSync(resolve(root, "engine/VERSION"), "utf8")
      .trim()
      .split(/\s+/)[0];
    expect(pkg.version).toBe(recorded);
    expect(engineVersion).toBe(recorded);
    expect(recorded).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
