import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  loadUpstreamConfig,
  readRecordedVersion,
  type UpstreamConfig,
} from "../src/upstream-config.ts";
import {
  formatKnownEngineFailures,
  loadKnownEngineFailures,
} from "../src/known-engine-failures.ts";
import { repoRootFromImport } from "../src/paths.ts";
import {
  assertSafeBranch,
  compareVersions,
  decideSync,
  evaluateSyncSummaries,
  formatDecision,
  isCommitSha,
  isReleaseVersion,
  newestVersion,
  parseTagNames,
  requireLatestRelease,
  syncBranchName,
  syncPullRequestBody,
  syncPullsFromHeads,
  type OpenSyncPull,
  type SyncDecision,
} from "../src/sync-plan.ts";

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

interface ListedPull {
  number: number;
  title: string;
  headRefName: string;
}

function invocation(cmd: string, args: readonly string[]): { command: string; args: string[] } {
  // Tests set this to a directory of git.js and gh.js. Spawning node with the
  // script keeps every argument intact. A git.cmd shim would hand the same
  // line to cmd.exe, which splits on & and | before the script sees them.
  const fake = process.env.CAREER_ARSENAL_FAKE_BIN;
  if (fake && (cmd === "git" || cmd === "gh")) {
    return { command: process.execPath, args: [join(fake, `${cmd}.js`), ...args] };
  }
  return { command: cmd, args: [...args] };
}

function run(cmd: string, args: readonly string[], cwd: string): RunResult {
  const tool = invocation(cmd, args);
  const result = spawnSync(tool.command, tool.args, {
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

function parsePull(item: unknown): ListedPull | null {
  if (typeof item !== "object" || item === null) return null;
  const number = "number" in item ? item.number : undefined;
  const title = "title" in item ? item.title : undefined;
  const head =
    "head" in item && typeof item.head === "object" && item.head !== null ? item.head : null;
  const headRefName =
    "headRefName" in item ? item.headRefName : head && "ref" in head ? head.ref : undefined;
  if (typeof number !== "number" || typeof title !== "string" || typeof headRefName !== "string") {
    return null;
  }
  return { number, title, headRefName };
}

function listOpenPulls(root: string): ListedPull[] {
  const repo = must(
    "gh",
    ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
    root,
  ).trim();
  const pulls: ListedPull[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const stdout = must(
      "gh",
      [
        "api",
        `repos/${repo}/pulls?state=open&per_page=100&page=${page}`,
        "--jq",
        ".[] | {number,title,headRefName:.head.ref}",
      ],
      root,
    );
    const batch = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => parsePull(JSON.parse(line) as unknown))
      .filter((pull): pull is ListedPull => pull !== null);
    pulls.push(...batch);
    if (batch.length < 100) break;
  }
  return pulls;
}

function ensureRemote(root: string, name: string, url: string): void {
  const existing = run("git", ["remote", "get-url", name], root);
  if (existing.status === 0) {
    must("git", ["remote", "set-url", name, url], root);
  } else {
    must("git", ["remote", "add", name, url], root);
  }
}

function publishDecision(decision: SyncDecision, branch: string, sha = ""): void {
  console.log(formatDecision(decision));
  setOutput("action", decision.action);
  setOutput("current", decision.current);
  setOutput("latest", decision.latest ?? "");
  setOutput("branch", branch);
  setOutput("sha", sha);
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

function applyUpdate(root: string, version: string, tag: string, remote: string): string {
  const branch = syncBranchName(version);
  assertSafeBranch(branch);
  ensureGitIdentity(root);
  ensureRemote(root, remote, loadUpstreamConfig(root).remoteUrl);
  must("git", ["fetch", "origin", "main"], root);
  // A missing sync branch is the first attempt. A failure here is not fatal.
  run("git", ["fetch", "origin", `refs/heads/${branch}:refs/remotes/origin/${branch}`], root);
  must("git", ["fetch", remote, `refs/tags/${tag}:refs/tags/${tag}`], root);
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
  writeFileSync(resolve(root, "arsenal/UPSTREAM_VERSION"), `${version}\n`);
  must("git", ["add", "arsenal/UPSTREAM_VERSION"], root);
  const dirty = run("git", ["diff", "--cached", "--quiet"], root);
  if (dirty.status === 1) {
    must("git", ["commit", "-m", `Record engine version ${version}`], root);
  } else if (dirty.status !== 0) {
    throw new Error(`Could not inspect the version commit.\n${dirty.stderr}`);
  }
  const tracked = run(
    "git",
    ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`],
    root,
  );
  const expected = tracked.status === 0 ? tracked.stdout.trim() : "";
  if (expected !== "" && !isCommitSha(expected)) {
    throw new Error(`Refusing to lease ${branch} against a value that is not a commit.`);
  }
  // An empty expected value means the remote branch must not exist yet.
  // A real expected value is the tip we just fetched, so a retry can replace
  // that tip and a push by someone else is rejected.
  must(
    "git",
    [
      "push",
      `--force-with-lease=refs/heads/${branch}:${expected}`,
      "origin",
      `HEAD:refs/heads/${branch}`,
    ],
    root,
  );
  return must("git", ["rev-parse", "HEAD"], root).trim();
}

function openPullRequest(
  root: string,
  input: { base: string; branch: string; title: string; body: string },
): void {
  assertSafeBranch(input.branch);
  if (input.base !== "main") {
    throw new Error("Refusing to open a pull request against anything but main.");
  }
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

function readTags(root: string, config: UpstreamConfig): string | null {
  const tags = must("git", ["ls-remote", "--tags", config.remoteUrl], root);
  return newestVersion(parseTagNames(tags), config.tagPrefix);
}

function pullsForDecision(root: string): OpenSyncPull[] {
  return syncPullsFromHeads(listOpenPulls(root));
}

const root = process.env.CAREER_ARSENAL_ROOT
  ? resolve(process.env.CAREER_ARSENAL_ROOT)
  : repoRootFromImport(import.meta.url);
const config = loadUpstreamConfig(root);
console.log(formatKnownEngineFailures(loadKnownEngineFailures(root)));
const apply = process.argv.includes("--apply");
const openPr = process.argv.includes("--open-pr");
const planOnly = process.argv.includes("--plan");
const currentOverride = flagValue("--current");
const summaryPath = flagValue("--summary");
const requestedVersion = flagValue("--version");
const requestedSha = flagValue("--sha");
const dryRun = process.argv.includes("--dry-run") || (!apply && !planOnly && !openPr);

if (
  Number(apply) + Number(openPr) + Number(planOnly) + Number(process.argv.includes("--dry-run")) >
  1
) {
  throw new Error("Use only one of --dry-run, --plan, --apply, or --open-pr.");
}
if (apply && process.env.APPLY_UPSTREAM_SYNC !== "1") {
  throw new Error("Refusing to apply without APPLY_UPSTREAM_SYNC=1. Use --dry-run or --plan.");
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
  if (!requestedSha) throw new Error("--open-pr requires --sha of the tested commit.");
  const branch = syncBranchName(latest);
  const summaryText = summaryPath ? readFileSync(resolve(root, summaryPath), "utf8") : "";
  const lines = summaryText.split(/\r?\n/).filter((line) => line.trim());
  const verdict = evaluateSyncSummaries(lines, requestedSha);
  if (!verdict.ok) {
    console.error(verdict.reason);
    console.error("No pull request opened.");
    process.exit(1);
  }
  const remoteTip = must(
    "gh",
    ["api", `repos/{owner}/{repo}/git/ref/heads/${branch}`, "--jq", ".object.sha"],
    root,
  ).trim();
  if (remoteTip !== requestedSha) {
    throw new Error(
      `Refusing to open a pull request. ${branch} points at ${remoteTip || "nothing"}, not the tested commit ${requestedSha}.`,
    );
  }
  openPullRequest(root, {
    base: config.prBase,
    branch,
    title: `${config.prTitlePrefix}${latest}`,
    body: syncPullRequestBody({ current: recorded, latest, sha: requestedSha, summaries: lines }),
  });
  must("gh", ["workflow", "run", "ci.yml", "--ref", branch], root);
  console.log(
    `Opened a pull request for ${branch} at ${requestedSha} and started CI on that commit.`,
  );
  process.exit(0);
}

if (apply) {
  if (!requestedVersion || !isReleaseVersion(requestedVersion)) {
    throw new Error("--apply requires --version X.Y.Z, the version the plan job chose.");
  }
  if (compareVersions(requestedVersion, current) <= 0) {
    throw new Error(`Refusing to apply v${requestedVersion}, which is not newer than v${current}.`);
  }
  const tag = `${config.tagPrefix}${requestedVersion}`;
  const sha = applyUpdate(root, requestedVersion, tag, config.remoteName);
  const decision = decideSync({
    current,
    latest: requestedVersion,
    openPulls: [],
    dryRun: false,
  });
  publishDecision(decision, syncBranchName(requestedVersion), sha);
  process.exit(0);
}

const latest = requireLatestRelease(readTags(root, config));
const decision = decideSync({
  current,
  latest,
  openPulls: pullsForDecision(root),
  dryRun: dryRun && !planOnly,
});
const branch = decision.action === "up-to-date" ? "" : syncBranchName(latest);
publishDecision(decision, branch);
