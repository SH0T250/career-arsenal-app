export interface SyncDecision {
  action: "up-to-date" | "already-open" | "dry-run" | "open-pr";
  current: string;
  latest: string | null;
  openPrNumber: number | null;
}

const VERSION_RE = /^\d+\.\d+\.\d+$/;

export function isReleaseVersion(value: string): boolean {
  return VERSION_RE.test(value);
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

export function decideSync(input: {
  current: string;
  latest: string | null;
  openPrNumber: number | null;
  dryRun: boolean;
}): SyncDecision {
  const newer = input.latest !== null && compareVersions(input.latest, input.current) > 0;
  if (!newer) {
    return {
      action: "up-to-date",
      current: input.current,
      latest: input.latest,
      openPrNumber: input.openPrNumber,
    };
  }
  if (input.openPrNumber !== null) {
    return {
      action: "already-open",
      current: input.current,
      latest: input.latest,
      openPrNumber: input.openPrNumber,
    };
  }
  if (input.dryRun) {
    return {
      action: "dry-run",
      current: input.current,
      latest: input.latest,
      openPrNumber: null,
    };
  }
  return {
    action: "open-pr",
    current: input.current,
    latest: input.latest,
    openPrNumber: null,
  };
}

export function formatDecision(decision: SyncDecision): string {
  switch (decision.action) {
    case "up-to-date":
      return `Up to date at v${decision.current}. No pull request opened.`;
    case "already-open":
      return `A sync pull request is already open (#${decision.openPrNumber ?? "?"}). No new pull request opened.`;
    case "dry-run":
      return `Dry run: v${decision.latest ?? "?"} is newer than v${decision.current}. Would open a pull request. No pull request opened.`;
    case "open-pr":
      return `v${decision.latest ?? "?"} is newer than v${decision.current}. Preparing a pull request.`;
  }
}

export function syncBranchName(version: string): string {
  if (!isReleaseVersion(version)) {
    throw new Error(`Refusing a branch name for an invalid version: ${version}`);
  }
  return `sync/engine-v${version}`;
}

export function assertSafeBranch(branch: string): void {
  if (!/^sync\/engine-v\d+\.\d+\.\d+$/.test(branch)) {
    throw new Error(`Refusing to push branch ${branch}. Sync only pushes sync/engine-vX.Y.Z.`);
  }
}

export function findOpenSyncPr(
  pulls: readonly { number: number; title: string }[],
  titlePrefix: string,
): number | null {
  const hit = pulls.find((pull) => pull.title.startsWith(titlePrefix));
  return hit ? hit.number : null;
}

export function syncPullRequestBody(input: {
  current: string;
  latest: string;
  summaries: readonly string[];
}): string {
  const results = input.summaries.length > 0 ? input.summaries : ["No test summary was recorded."];
  return [
    `This pull request updates the imported engine from v${input.current} to v${input.latest}.`,
    "",
    "The weekly sync opened it. The sync does not merge, and it does not push to main.",
    "A pull request opened with the default workflow token does not start other workflows, so this workflow ran the test suite itself and wrote the results below.",
    "",
    "Test results:",
    ...results.map((line) => `- ${line}`),
    "",
    "Read the engine diff and merge only if the results are acceptable.",
    "",
  ].join("\n");
}
