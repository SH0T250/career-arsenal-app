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
  findOpenSyncPr,
  formatDecision,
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
      openPrNumber: null,
      dryRun: true,
    });
    expect(decision.action).toBe("up-to-date");
    expect(formatDecision(decision)).toContain("No pull request opened");
  });

  it("reports a newer tag in dry-run without opening a pull request", () => {
    const decision = decideSync({
      current: "1.40.0",
      latest: "1.41.0",
      openPrNumber: null,
      dryRun: true,
    });
    expect(decision.action).toBe("dry-run");
    expect(formatDecision(decision)).toContain("Would open a pull request");
    expect(formatDecision(decision)).toContain("No pull request opened");
  });

  it("does not open a second pull request when one is already open", () => {
    const decision = decideSync({
      current: "1.40.0",
      latest: "1.41.0",
      openPrNumber: 12,
      dryRun: false,
    });
    expect(decision.action).toBe("already-open");
    expect(decision.openPrNumber).toBe(12);
  });

  it("prepares one pull request when a newer tag exists and none is open", () => {
    const decision = decideSync({
      current: "1.40.0",
      latest: "1.41.0",
      openPrNumber: null,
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

  it("treats an existing sync title as the open pull request", () => {
    const prefix = loadUpstreamConfig(root).prTitlePrefix;
    expect(
      findOpenSyncPr(
        [
          { number: 4, title: "Add a page" },
          { number: 9, title: `${prefix}1.42.0` },
        ],
        prefix,
      ),
    ).toBe(9);
  });
});

describe("sync pull request body", () => {
  it("includes the version pair and the test summary", () => {
    const body = syncPullRequestBody({
      current: "1.40.0",
      latest: "1.41.0",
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
    expect(recorded).toBe("1.41.0");
  });
});
