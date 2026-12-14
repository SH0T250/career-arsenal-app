import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadUpstreamConfig, readRecordedVersion } from "../src/upstream-config.ts";
import { repoRootFromImport } from "../src/paths.ts";
import {
  assertSafeBranch,
  decideSync,
  findOpenSyncPr,
  formatDecision,
  isReleaseVersion,
  newestVersion,
  parseTagNames,
  syncBranchName,
  syncPullRequestBody,
  type SyncDecision,
} from "../src/sync-plan.ts";

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function run(cmd: string, args: readonly string[], cwd: string): RunResult {
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: `${result.stderr ?? ""}${result.error ? result.error.message : ""}`,
  };
}

function must(cmd: string, args: readonly string[], cwd: string): string {
  const result = run(cmd, args, cwd);
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed.\n${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function setOutput(key: string, value: string): void {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  if (value.includes("\n")) throw new Error(`Refusing a multiline output for ${key}.`);
  appendFileSync(file, `${key}=${value}\n`);
}

function flagValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

function listOpenPulls(root: string, titlePrefix: string): number | null {
  const result = run(
    "gh",
    ["pr", "list", "--state", "open", "--limit", "50", "--json", "number,title"],
    root,
  );
  if (result.status !== 0) {
    throw new Error(`Could not list open pull requests.\n${result.stderr}`);
  }
  const parsed: unknown = JSON.parse(result.stdout || "[]");
  if (!Array.isArray(parsed)) throw new Error("Pull request list was not an array.");
  const pulls = parsed.flatMap((item) => {
    if (typeof item !== "object" || item === null) return [];
    const number = "number" in item ? item.number : undefined;
    const title = "title" in item ? item.title : undefined;
    if (typeof number !== "number" || typeof title !== "string") return [];
    return [{ number, title }];
  });
  return findOpenSyncPr(pulls, titlePrefix);
}

function ensureRemote(root: string, name: string, url: string): void {
  const existing = run("git", ["remote", "get-url", name], root);
  if (existing.status === 0) {
    must("git", ["remote", "set-url", name, url], root);
  } else {
    must("git", ["remote", "add", name, url], root);
  }
}

function publishDecision(decision: SyncDecision, branch: string): void {
  console.log(formatDecision(decision));
  setOutput("action", decision.action);
  setOutput("current", decision.current);
  setOutput("latest", decision.latest ?? "");
  setOutput("branch", branch);
}

function ensureGitIdentity(cwd: string): void {
  const email = run("git", ["config", "user.email"], cwd);
  if (email.status === 0 && email.stdout.trim()) return;
  must(
    "git",
    ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"],
    cwd,
  );
  must("git", ["config", "user.name", "github-actions[bot]"], cwd);
}

function applyUpdate(root: string, version: string, tag: string, remote: string): void {
  const branch = syncBranchName(version);
  assertSafeBranch(branch);
  ensureGitIdentity(root);
  must("git", ["fetch", "origin", "main"], root);
  must("git", ["checkout", "-B", branch, "origin/main"], root);
  must(
    "git",
    [
      "subtree",
      "pull",
      "--prefix=engine",
      "--squash",
      remote,
      tag,
      "-m",
      `Import engine release v${version}`,
    ],
    root,
  );
  const versionPath = resolve(root, "arsenal/UPSTREAM_VERSION");
  writeFileSync(versionPath, `${version}\n`);
  must("git", ["add", "arsenal/UPSTREAM_VERSION"], root);
  const dirty = run("git", ["diff", "--cached", "--quiet"], root);
  if (dirty.status === 1) {
    must("git", ["commit", "-m", `Record engine version ${version}`], root);
  } else if (dirty.status !== 0) {
    throw new Error(`Could not inspect the version commit.\n${dirty.stderr}`);
  }
  must("git", ["push", "origin", `HEAD:refs/heads/${branch}`], root);
}

function openPullRequest(
  root: string,
  input: {
    base: string;
    branch: string;
    title: string;
    body: string;
  },
): void {
  assertSafeBranch(input.branch);
  if (input.base !== "main")
    throw new Error("Refusing to open a pull request against anything but main.");
  const bodyFile = resolve(root, ".git", "sync-pr-body.md");
  writeFileSync(bodyFile, input.body);
  must(
    "gh",
    [
      "pr",
      "create",
      "--base",
      input.base,
      "--head",
      input.branch,
      "--title",
      input.title,
      "--body-file",
      bodyFile,
    ],
    root,
  );
}

const root = repoRootFromImport(import.meta.url);
const config = loadUpstreamConfig(root);
const apply = process.argv.includes("--apply");
const openPr = process.argv.includes("--open-pr");
const planOnly = process.argv.includes("--plan");
const currentOverride = flagValue("--current");
const summaryPath = flagValue("--summary");
const dryRun = process.argv.includes("--dry-run") || (!apply && !planOnly && !openPr);

if (
  Number(apply) + Number(openPr) + Number(planOnly) + Number(process.argv.includes("--dry-run")) >
  1
) {
  throw new Error("Use only one of --dry-run, --plan, --apply, or --open-pr.");
}
if (apply && process.env.APPLY_UPSTREAM_SYNC !== "1") {
  throw new Error("Refusing to apply without APPLY_UPSTREAM_SYNC=1. Use --dry-run to preview.");
}
if (currentOverride && !dryRun) throw new Error("--current is only valid with --dry-run.");
if (currentOverride && !isReleaseVersion(currentOverride)) {
  throw new Error("--current must look like 1.2.3.");
}

const recorded = readRecordedVersion(root, config);
const current = currentOverride ?? recorded;
if (!isReleaseVersion(current)) throw new Error(`Recorded version is not a release: ${current}`);

if (openPr) {
  const latest = flagValue("--latest");
  if (!latest || !isReleaseVersion(latest)) throw new Error("--open-pr requires --latest X.Y.Z.");
  const branch = syncBranchName(latest);
  const summary = summaryPath
    ? readFileSync(resolve(root, summaryPath), "utf8").split(/\r?\n/).filter(Boolean)
    : [];
  const openNumber = listOpenPulls(root, config.prTitlePrefix);
  if (openNumber !== null) {
    console.log(
      `A sync pull request is already open (#${openNumber}). No new pull request opened.`,
    );
    process.exit(0);
  }
  openPullRequest(root, {
    base: config.prBase,
    branch,
    title: `${config.prTitlePrefix}${latest}`,
    body: syncPullRequestBody({ current: recorded, latest, summaries: summary }),
  });
  process.exit(0);
}

ensureRemote(root, config.remoteName, config.remoteUrl);
const tags = must("git", ["ls-remote", "--tags", config.remoteUrl], root);
const latest = newestVersion(parseTagNames(tags), config.tagPrefix);
const openPrNumber = listOpenPulls(root, config.prTitlePrefix);
const decision = decideSync({ current, latest, openPrNumber, dryRun: dryRun || !apply });
const branch =
  decision.latest && decision.action !== "up-to-date" ? syncBranchName(decision.latest) : "";
publishDecision(decision, branch);

if (decision.action === "open-pr" && decision.latest) {
  const tag = `${config.tagPrefix}${decision.latest}`;
  const previous = `${config.tagPrefix}${current}`;
  must("git", ["fetch", config.remoteName, `refs/tags/${previous}:refs/tags/${previous}`], root);
  must("git", ["fetch", config.remoteName, `refs/tags/${tag}:refs/tags/${tag}`], root);
  applyUpdate(root, decision.latest, tag, config.remoteName);
}
