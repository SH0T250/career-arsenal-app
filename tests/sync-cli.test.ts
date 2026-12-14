import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findRepoRoot } from "../arsenal/src/paths.ts";
import { loadUpstreamConfig } from "../arsenal/src/upstream-config.ts";

const repo = findRepoRoot(fileURLToPath(new URL(".", import.meta.url)));
const script = join(repo, "arsenal/scripts/upstream-sync.ts");

function writeFakeBin(dir: string): void {
  const gitJs = `
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_COMMAND_LOG, ["git", ...args].join(" ") + "\\n");
const cmd = args[0];
if (cmd === "ls-remote" && args[1] === "--tags") {
  process.stdout.write(process.env.FAKE_LS_REMOTE || "");
  process.exit(0);
}
if (cmd === "ls-remote") {
  process.stdout.write((process.env.FAKE_BRANCH_SHA || "") + "\\trefs/heads/sync\\n");
  process.exit(0);
}
if (cmd === "rev-parse") {
  const target = args[args.length - 1] || "";
  if (args.includes("--verify") && target.indexOf("refs/remotes/") === 0) {
    if (!process.env.FAKE_TRACKED_SHA) {
      process.stderr.write("missing\\n");
      process.exit(1);
    }
    process.stdout.write(process.env.FAKE_TRACKED_SHA + "\\n");
    process.exit(0);
  }
  process.stdout.write((process.env.FAKE_HEAD_SHA || "a".repeat(40)) + "\\n");
  process.exit(0);
}
if (cmd === "diff") process.exit(0);
if (cmd === "push" && !args.some((arg) => arg.startsWith("--force-with-lease"))) {
  process.stderr.write("missing lease\\n");
  process.exit(1);
}
process.exit(0);
`;
  const ghJs = `
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_COMMAND_LOG, ["gh", ...args].join(" ") + "\\n");
if (args[0] === "repo") {
  process.stdout.write("example/repo\\n");
  process.exit(0);
}
if (args[0] === "api") {
  const page = (/[?&]page=(\\d+)/.exec(args[1] || "") || [])[1] || "1";
  const file = process.env.FAKE_PR_DIR ? require("node:path").join(process.env.FAKE_PR_DIR, page) : "";
  try {
    process.stdout.write(require("node:fs").readFileSync(file));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") {
  process.stdout.write("https://example.com/pull/1\\n");
  process.exit(0);
}
if (args[0] === "workflow") {
  process.stdout.write("ok\\n");
  process.exit(0);
}
process.stderr.write("unexpected gh\\n");
process.exit(1);
`;
  writeFileSync(join(dir, "git.js"), gitJs);
  writeFileSync(join(dir, "gh.js"), ghJs);
  writeFileSync(join(dir, "git"), `#!/usr/bin/env node\nrequire("./git.js");\n`);
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env node\nrequire("./gh.js");\n`);
  writeFileSync(join(dir, "git.cmd"), `@echo off\r\nnode "%~dp0git.js" %*\r\n`);
  writeFileSync(join(dir, "gh.cmd"), `@echo off\r\nnode "%~dp0gh.js" %*\r\n`);
  for (const name of ["git", "gh", "git.js", "gh.js"]) chmodSync(join(dir, name), 0o755);
}

function fixtureRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-sync-"));
  mkdirSync(join(dir, "arsenal"), { recursive: true });
  writeFileSync(
    join(dir, "arsenal/upstream.config.json"),
    readFileSync(join(repo, "arsenal/upstream.config.json")),
  );
  writeFileSync(join(dir, "arsenal/UPSTREAM_VERSION"), "1.41.0\n");
  mkdirSync(join(dir, ".git"), { recursive: true });
  return dir;
}

function writePages(root: string, pages: Record<string, string>): string {
  const dir = join(root, "pr-pages");
  mkdirSync(dir, { recursive: true });
  for (const [page, body] of Object.entries(pages)) writeFileSync(join(dir, page), body);
  return dir;
}

function runCli(root: string, args: string[], env: Record<string, string>) {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFakeBin(bin);
  const log = join(root, "commands.log");
  writeFileSync(log, "");
  const output = join(root, "github-output.txt");
  writeFileSync(output, "");
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      ...env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      Path: `${bin}${delimiter}${process.env.Path ?? process.env.PATH ?? ""}`,
      FAKE_COMMAND_LOG: log,
      GITHUB_OUTPUT: output,
      CAREER_ARSENAL_ROOT: root,
    },
  });
  return {
    ...result,
    log: readFileSync(log, "utf8"),
    output: readFileSync(output, "utf8"),
  };
}

describe("sync command", () => {
  const prefix = loadUpstreamConfig(repo).tagPrefix;

  it("plans a newer tag without fetching or pushing", () => {
    const root = fixtureRoot();
    const ran = runCli(root, ["--plan"], {
      FAKE_LS_REMOTE: `abc\trefs/tags/${prefix}1.42.0\n`,
      FAKE_PR_DIR: writePages(root, { "1": "" }),
    });
    expect(ran.status).toBe(0);
    expect(ran.output).toContain("action=open-pr");
    expect(ran.output).toContain("latest=1.42.0");
    expect(ran.log).toContain("git ls-remote --tags");
    expect(ran.log).not.toMatch(/\bgit (fetch|push|commit|subtree|remote)\b/);
    expect(readFileSync(join(root, "arsenal/UPSTREAM_VERSION"), "utf8").trim()).toBe("1.41.0");
  });

  it("applies only the planned version and force-with-lease pushes that branch", () => {
    const root = fixtureRoot();
    const sha = "b".repeat(40);
    const ran = runCli(root, ["--apply", "--version", "1.42.0"], {
      APPLY_UPSTREAM_SYNC: "1",
      FAKE_LS_REMOTE: `abc\trefs/tags/${prefix}1.43.0\n`,
      FAKE_HEAD_SHA: sha,
      FAKE_PR_DIR: writePages(root, { "1": "" }),
    });
    expect(ran.status).toBe(0);
    expect(ran.output).toContain(`sha=${sha}`);
    expect(ran.log).toContain("git push --force-with-lease=refs/heads/sync/engine-v1.42.0: origin");
    expect(ran.log).toContain("refs/heads/sync/engine-v1.42.0");
    expect(ran.log).toContain(`refs/tags/${prefix}1.42.0`);
    expect(ran.log).not.toContain("1.43.0");
    expect(readFileSync(join(root, "arsenal/UPSTREAM_VERSION"), "utf8").trim()).toBe("1.42.0");
  });

  it("does not let an older open pull request hide a newer plan", () => {
    const root = fixtureRoot();
    const ran = runCli(root, ["--plan"], {
      FAKE_LS_REMOTE: `abc\trefs/tags/${prefix}1.43.0\n`,
      FAKE_PR_DIR: writePages(root, {
        "1": `${JSON.stringify({ number: 7, title: "old", headRefName: "sync/engine-v1.42.0" })}\n`,
      }),
    });
    expect(ran.status).toBe(0);
    expect(ran.output).toContain("action=open-pr");
    expect(ran.output).toContain("latest=1.43.0");
    expect(ran.stdout).toContain("#7");
    expect(ran.stdout).toContain("does not block");
  });

  it("pages the pull request list before deciding a version is new", () => {
    const root = fixtureRoot();
    const filler = Array.from({ length: 100 }, (_, index) =>
      JSON.stringify({ number: index + 1, title: "other", headRefName: `feature/${index}` }),
    ).join("\n");
    const ran = runCli(root, ["--plan"], {
      FAKE_LS_REMOTE: `abc\trefs/tags/${prefix}1.42.0\n`,
      FAKE_PR_DIR: writePages(root, {
        "1": `${filler}\n`,
        "2": `${JSON.stringify({ number: 250, title: "sync", headRefName: "sync/engine-v1.42.0" })}\n`,
      }),
    });
    expect(ran.status).toBe(0);
    expect(ran.output).toContain("action=already-open");
    expect(ran.log).not.toContain("git push");
  });

  it("fails when no release tag exists", () => {
    const root = fixtureRoot();
    const ran = runCli(root, ["--plan"], {
      FAKE_LS_REMOTE: "abc\trefs/tags/web-v0.19.0\n",
      FAKE_PR_DIR: writePages(root, { "1": "" }),
    });
    expect(ran.status).not.toBe(0);
    expect(`${ran.stdout}${ran.stderr}`).not.toContain("Up to date");
  });

  it("refuses to open a pull request unless every summary passed on that commit", () => {
    const root = fixtureRoot();
    const sha = "c".repeat(40);
    writeFileSync(join(root, "summary.txt"), `${sha} check (ubuntu-latest): failed\n`);
    const ran = runCli(
      root,
      ["--open-pr", "--latest", "1.42.0", "--sha", sha, "--summary", "summary.txt"],
      {
        FAKE_BRANCH_SHA: sha,
      },
    );
    expect(ran.status).not.toBe(0);
    expect(ran.log).not.toContain("gh pr create");
  });
});
