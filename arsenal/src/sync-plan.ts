export interface OpenSyncPull {
  number: number;
  version: string;
}

export interface SyncDecision {
  action: "up-to-date" | "already-open" | "dry-run" | "open-pr";
  current: string;
  latest: string | null;
  openPrNumber: number | null;
  olderPulls: readonly OpenSyncPull[];
}

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const SYNC_BRANCH_RE = /^sync\/engine-v(\d+\.\d+\.\d+)$/;

export const SYNC_SUMMARY_LABELS = [
  "check (ubuntu-latest)",
  "check (windows-latest)",
  "check (macos-latest)",
  "engine (ubuntu-24.04, 1/3)",
  "engine (ubuntu-24.04, 2/3)",
  "engine (ubuntu-24.04, 3/3)",
  "engine (windows-latest, 1/3)",
  "engine (windows-latest, 2/3)",
  "engine (windows-latest, 3/3)",
  "engine (macos-latest, 1/2)",
  "engine (macos-latest, 2/2)",
] as const;

export function isReleaseVersion(value: string): boolean {
  return VERSION_RE.test(value);
}

export function isCommitSha(value: string): boolean {
  return /^[0-9a-f]{40}$/.test(value);
}

export function requireLatestRelease(latest: string | null): string {
  if (latest === null) {
    throw new Error("No engine release tag was found. Refusing to treat that as up to date.");
  }
  return latest;
}

export function versionFromTag(name: string, prefix: string): string | null {
  if (!name.startsWith(prefix)) return null;
  const version = name.slice(prefix.length);
  return isReleaseVersion(version) ? version : null;
}

export function compareVersions(left: string, right: string): number {
  const a = left.split(".").map((part) => Number(part));
  const b = right.split(".").map((part) => Number(part));
  for (let i = 0; i < 3; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}

export function parseTagNames(lsRemoteOutput: string): string[] {
  const names: string[] = [];
  for (const line of lsRemoteOutput.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const ref = line.slice(tab + 1).trim();
    if (!ref.startsWith("refs/tags/") || ref.endsWith("^{}")) continue;
    names.push(ref.slice("refs/tags/".length));
  }
  return names;
}

export function newestVersion(tagNames: readonly string[], prefix: string): string | null {
  let best: string | null = null;
  for (const name of tagNames) {
    const version = versionFromTag(name, prefix);
    if (!version) continue;
    if (best === null || compareVersions(version, best) > 0) best = version;
  }
  return best;
}

export function syncPullsFromHeads(
  pulls: readonly { number: number; headRefName: string }[],
): OpenSyncPull[] {
  const found: OpenSyncPull[] = [];
  for (const pull of pulls) {
    const match = SYNC_BRANCH_RE.exec(pull.headRefName);
    const version = match?.[1];
    if (!version) continue;
    found.push({ number: pull.number, version });
  }
  return found;
}

export function decideSync(input: {
  current: string;
  latest: string | null;
  openPulls: readonly OpenSyncPull[];
  dryRun: boolean;
}): SyncDecision {
  const latest = input.latest;
  const newer = latest !== null && compareVersions(latest, input.current) > 0;
  const olderPulls =
    latest === null
      ? input.openPulls
      : input.openPulls.filter((pull) => compareVersions(pull.version, latest) < 0);
  const same =
    latest === null ? undefined : input.openPulls.find((pull) => pull.version === latest);
  if (!newer) {
    return {
      action: "up-to-date",
      current: input.current,
      latest,
      openPrNumber: null,
      olderPulls,
    };
  }
  if (same) {
    return {
      action: "already-open",
      current: input.current,
      latest,
      openPrNumber: same.number,
      olderPulls,
    };
  }
  if (input.dryRun) {
    return {
      action: "dry-run",
      current: input.current,
      latest,
      openPrNumber: null,
      olderPulls,
    };
  }
  return {
    action: "open-pr",
    current: input.current,
    latest,
    openPrNumber: null,
    olderPulls,
  };
}

function olderNote(pulls: readonly OpenSyncPull[]): string {
  if (pulls.length === 0) return "";
  const listed = pulls.map((pull) => `#${pull.number} for v${pull.version}`).join(", ");
  return ` Older sync pull request ${listed} stays open and does not block this version.`;
}

export function formatDecision(decision: SyncDecision): string {
  switch (decision.action) {
    case "up-to-date":
      return `Up to date at v${decision.current}. No pull request opened.`;
    case "already-open":
      return `A sync pull request for v${decision.latest ?? "?"} is already open (#${decision.openPrNumber ?? "?"}). No new pull request opened.`;
    case "dry-run":
      return `Dry run: v${decision.latest ?? "?"} is newer than v${decision.current}. Would open a pull request. No pull request opened.${olderNote(decision.olderPulls)}`;
    case "open-pr":
      return `v${decision.latest ?? "?"} is newer than v${decision.current}. Preparing a pull request.${olderNote(decision.olderPulls)}`;
  }
}

export function syncBranchName(version: string): string {
  if (!isReleaseVersion(version)) {
    throw new Error(`Refusing a branch name for an invalid version: ${version}`);
  }
  return `sync/engine-v${version}`;
}

export function assertSafeBranch(branch: string): void {
  if (!SYNC_BRANCH_RE.test(branch)) {
    throw new Error(`Refusing to push branch ${branch}. Sync only pushes sync/engine-vX.Y.Z.`);
  }
}

export function evaluateSyncSummaries(
  lines: readonly string[],
  sha: string,
): { ok: boolean; reason: string } {
  if (!isCommitSha(sha))
    return { ok: false, reason: "The tested commit is not a 40 character sha." };
  const byLabel = new Map<string, string>();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{40}) (.+): (passed|failed)$/.exec(line);
    if (!match) return { ok: false, reason: `Bad summary line: ${line}` };
    const lineSha = match[1] ?? "";
    const label = match[2] ?? "";
    const result = match[3] ?? "";
    if (lineSha !== sha) {
      return {
        ok: false,
        reason: `Summary for ${label} names ${lineSha}, not the tested commit ${sha}.`,
      };
    }
    if (byLabel.has(label)) return { ok: false, reason: `Duplicate summary for ${label}.` };
    byLabel.set(label, result);
  }
  for (const label of SYNC_SUMMARY_LABELS) {
    const result = byLabel.get(label);
    if (result === undefined) return { ok: false, reason: `Missing summary for ${label}.` };
    if (result !== "passed") return { ok: false, reason: `${label} ${result}.` };
  }
  if (byLabel.size !== SYNC_SUMMARY_LABELS.length) {
    return { ok: false, reason: "Unexpected summary labels were recorded." };
  }
  return { ok: true, reason: "All expected summaries passed on the tested commit." };
}

export function syncPullRequestBody(input: {
  current: string;
  latest: string;
  sha: string;
  summaries: readonly string[];
}): string {
  return [
    `This pull request updates the imported engine from v${input.current} to v${input.latest}.`,
    "",
    `Tested commit: ${input.sha}`,
    "",
    "The weekly sync opened it. The sync does not merge, and it does not push to main.",
    "A pull request opened with the default workflow token does not start other workflows, so this workflow ran the test suite on that commit and wrote the results below. It then starts the normal CI workflow on the same commit.",
    "",
    "Test results:",
    ...input.summaries.map((line) => `- ${line}`),
    "",
    "Read the engine diff and merge only if the results are acceptable.",
    "",
  ].join("\n");
}
