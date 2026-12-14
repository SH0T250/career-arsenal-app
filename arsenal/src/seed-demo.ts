import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export const DEMO_MARKER = "career-arsenal-demo-seed";

export interface SeedFile {
  path: string;
  contents: string;
}

export class RealDataRootError extends Error {
  constructor(dir: string) {
    super(
      `Refusing to write demo data into ${dir} because it already holds files that are not this demo. Pass --force to overwrite them.`,
    );
    this.name = "RealDataRootError";
  }
}

function jsString(body: string): string {
  return body.replace(/\\n/g, "\n").replace(/\\t/g, "\t");
}

export function scanRunsHeaderFromSource(source: string): string {
  const match = /export const SCAN_RUNS_HEADER = '([^']*)'/.exec(source);
  const raw = match?.[1];
  if (!raw) throw new Error("Could not read the scan run header from the engine.");
  const header = jsString(raw).replace(/\n$/, "");
  if (!header.startsWith("timestamp\t")) {
    throw new Error("The engine scan run header was not the expected shape.");
  }
  return header;
}

function scanRunLine(header: string): string {
  const columns = header.split("\t");
  const known: Record<string, string> = {
    timestamp: "2026-12-02T15:00:00.000Z",
    status: "completed",
    companies: "2",
    boards: "1",
    found: "2",
    dupes: "0",
    new_added: "2",
    errors: "0",
  };
  return columns.map((column) => known[column] ?? "0").join("\t");
}

export function demoFiles(scanHeader: string): SeedFile[] {
  return [
    {
      path: "README.md",
      contents: `# Demo data

<!-- ${DEMO_MARKER} -->

This folder is a fictional job search. The companies, roles, and people are made up.
Nothing here is a real application, and nothing here should be treated as a lead.

The files follow the engine data contract so tests, and later screens, can read them.

To point the engine at this folder, run the commands from the \`engine\` directory.
A relative \`CAREER_OPS_ROOT\` is resolved from that directory:

\`\`\`bash
cd engine
npm install --ignore-scripts
CAREER_OPS_ROOT=../demo node stats.mjs
\`\`\`

Do not put a real CV, a real tracker, or a real \`.env\` in this folder.
Those belong in a private directory that git ignores.
`,
    },
    {
      path: "cv.md",
      contents: `<!-- ${DEMO_MARKER} -->

# Quinn Hale

Fictional candidate for the Career Arsenal demo.

- Location: Riverton, Exampleland
- Email: quinn.hale@example.com
- Target work: platform engineering, product analysis, and data engineering

## Experience

### Platform Engineer, Northwind Labs (fictional)

2022 to 2026. Kept a small deploy pipeline healthy and wrote internal notes the team could search.

### Analyst, Paper Lantern Studio (fictional)

2019 to 2022. Turned support tickets into a weekly list of product fixes.

## Education

Exampleland Technical Institute, bachelor's degree, 2019.
`,
    },
    {
      path: "config/profile.yml",
      contents: `# ${DEMO_MARKER}
name: Quinn Hale
email: quinn.hale@example.com
location: Riverton, Exampleland
timezone: Etc/UTC
target_roles:
  - Platform Engineer
  - Product Analyst
  - Data Engineer
salary_target:
  min: 90000
  max: 120000
  currency: USD
narrative: >
  Fictional candidate used to exercise the data contract.
  The employers, roles, and people in this demo are not real.
`,
    },
    {
      path: "portals.yml",
      contents: `# ${DEMO_MARKER}
# Fictional boards. Every company is disabled and points at example.com.
title_filter:
  positive:
    - engineer
    - analyst
  negative: []

tracked_companies:
  - name: Northwind Labs
    careers_url: https://jobs.example.com/northwind
    enabled: false
  - name: Paper Lantern Studio
    careers_url: https://jobs.example.com/paper-lantern
    enabled: false
`,
    },
    {
      path: "modes/_profile.md",
      contents: `<!-- ${DEMO_MARKER} -->

# Profile

Quinn Hale is a fictional candidate in Riverton, Exampleland.
The demo uses this note as the narrative file the engine expects beside the profile config.
No real person is described here.
`,
    },
    {
      path: "modes/_brief.md",
      contents: `<!-- ${DEMO_MARKER} -->

# Brief

Looking for platform, analysis, and data roles.
Remote or Exampleland.
This brief is fictional demo copy.
`,
    },
    {
      path: "data/applications.md",
      contents: `<!-- ${DEMO_MARKER} -->

# Applications

| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |
|---|------|---------|-----|------|-------|--------|-----|--------|-------|
| 1 | 2026-11-03 | Northwind Labs | Direct | Platform Engineer | 4.4/5 | Applied | no | [1](../reports/001-northwind-labs-2026-11-03.md) | Fictional application. A demo recruiter sent a scheduling note. |
| 2 | 2026-11-06 | Paper Lantern Studio | Direct | Product Analyst | 4.1/5 | Interview | no | - | Screening is on the calendar. |
| 3 | 2026-11-10 | Blue Heron Analytics | Board | Data Engineer | 3.8/5 | Evaluated | no | - | Waiting on a decision in this demo. |
| 4 | 2026-11-18 | Kindling Robotics | Direct | Field Support Engineer | 3.2/5 | Rejected | no | - | Closed in the demo ledger. |
| 5 | 2026-12-01 | Harborlight Mutual | Board | Program Coordinator | 2.4/5 | SKIP | no | - | Below the demo bar. |
`,
    },
    {
      path: "data/pipeline.md",
      contents: `<!-- ${DEMO_MARKER} -->

## Pending

- [ ] https://jobs.example.com/northwind/sre | Northwind Labs | Site Reliability Engineer | Remote | posted: 2026-12-02
- [ ] https://jobs.example.com/paper-lantern/writer | Paper Lantern Studio | Content Analyst | Remote

## Processed

- [x] #1 | https://jobs.example.com/northwind/platform | Northwind Labs | Platform Engineer | 4.4/5 | PDF no
`,
    },
    {
      path: "data/status-log.tsv",
      contents: [
        "1\t2026-11-03\t-\tApplied\tset-status\tFictional submit",
        "2\t2026-11-06\t-\tApplied\tset-status\tFictional submit",
        "2\t2026-11-20\tApplied\tInterview\tweb\tFictional screening",
        "4\t2026-11-18\t-\tRejected\tset-status\tFictional close",
        "",
      ].join("\n"),
    },
    {
      path: "data/scan-history.tsv",
      contents: [
        "url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation",
        "https://jobs.example.com/northwind/sre\t2026-12-02T15:00:00.000Z\texample-board\tSite Reliability Engineer\tNorthwind Labs\tadded\tRemote",
        "https://jobs.example.com/paper-lantern/writer\t2026-12-02T15:04:00.000Z\texample-board\tContent Analyst\tPaper Lantern Studio\tadded\tRemote",
        "",
      ].join("\n"),
    },
    {
      path: "data/scan-runs.tsv",
      contents: `${scanHeader}\n${scanRunLine(scanHeader)}\n`,
    },
    {
      path: "reports/001-northwind-labs-2026-11-03.md",
      contents: `<!-- ${DEMO_MARKER} -->

# 001 Northwind Labs, Platform Engineer

Fictional evaluation for the demo dataset.

- Score: 4.4/5
- Status: Applied
- Location: Remote

The posting text is not a real job. It exists so a report link in the tracker resolves to a file.
`,
    },
  ];
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return resolve(dir);
    throw error;
  }
}

function assertNotProtectedTarget(
  dir: string,
  repoRoot: string,
  engineRoot: string,
  force: boolean,
): void {
  if (force) return;
  const target = canonicalDir(dir);
  const protectedDirs = [canonicalDir(repoRoot), canonicalDir(engineRoot)];
  if (protectedDirs.some((protectedDir) => protectedDir === target)) {
    throw new RealDataRootError(dir);
  }
}

function locateWithoutFollowingLinks(root: string, rel: string): string {
  let current = resolve(root);
  const rootStat = lstatSync(current);
  if (rootStat.isSymbolicLink()) throw new Error(`Refusing to follow a symlink: ${root}`);
  const parts = rel.split("/").filter(Boolean);
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? "";
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) throw new Error(`Refusing to follow a symlink: ${rel}`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Refusing to follow")) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return join(current, ...parts.slice(index + 1));
      throw error;
    }
  }
  return current;
}

function existingFileIsForeign(abs: string, rel: string, next: string): boolean {
  let stat;
  try {
    stat = lstatSync(abs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return false;
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error(`Refusing to follow a symlink: ${rel}`);
  if (!stat.isFile()) throw new RealDataRootError(abs);
  let current: Buffer;
  try {
    current = readFileSync(abs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return false;
    throw new RealDataRootError(abs);
  }
  if (current.equals(Buffer.from(next))) return false;
  return !current.toString("utf8").includes(DEMO_MARKER);
}

function writeFileNoFollow(abs: string, contents: string): void {
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(abs, flags, 0o644);
  try {
    writeSync(fd, contents);
  } finally {
    closeSync(fd);
  }
}

export function seedDemo(
  dir: string,
  engineRoot: string,
  options: { force?: boolean; repoRoot?: string } = {},
): string[] {
  const repoRoot = options.repoRoot ?? resolve(engineRoot, "..");
  assertNotProtectedTarget(dir, repoRoot, engineRoot, options.force === true);
  const header = scanRunsHeaderFromSource(readFileSync(resolve(engineRoot, "scan.mjs"), "utf8"));
  const files = demoFiles(header);
  const destinations = files.map((file) => ({
    file,
    abs: locateWithoutFollowingLinks(dir, file.path),
  }));
  if (!options.force) {
    for (const destination of destinations) {
      const contents = destination.file.contents.endsWith("\n")
        ? destination.file.contents
        : `${destination.file.contents}\n`;
      if (existingFileIsForeign(destination.abs, destination.file.path, contents)) {
        throw new RealDataRootError(dir);
      }
    }
  } else {
    for (const destination of destinations) {
      try {
        const stat = lstatSync(destination.abs);
        if (stat.isSymbolicLink()) {
          throw new Error(`Refusing to follow a symlink: ${destination.file.path}`);
        }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Refusing to follow")) throw error;
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") throw error;
      }
    }
  }
  for (const destination of destinations) {
    const contents = destination.file.contents.endsWith("\n")
      ? destination.file.contents
      : `${destination.file.contents}\n`;
    mkdirSync(dirname(destination.abs), { recursive: true });
    writeFileNoFollow(destination.abs, contents);
  }
  return files.map((file) => file.path);
}
