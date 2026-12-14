import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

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
| 1 | 2026-11-03 | Northwind Labs | Direct | Platform Engineer | 4.4/5 | Applied | yes | [1](../reports/001-northwind-labs-2026-11-03.md) | Fictional application. A demo recruiter sent a scheduling note. |
| 2 | 2026-11-06 | Paper Lantern Studio | Direct | Product Analyst | 4.1/5 | Interview | yes | - | Screening is on the calendar. |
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

function assertInside(root: string, rel: string): string {
  const abs = resolve(root, rel);
  const relToRoot = relative(resolve(root), abs);
  if (relToRoot.startsWith("..") || isAbsolute(relToRoot)) {
    throw new Error(`Refusing to write outside the demo target: ${rel}`);
  }
  return abs;
}

export function isForeignDataRoot(dir: string): boolean {
  const checks = ["data/applications.md", "config/profile.yml"];
  return checks.some((rel) => {
    try {
      return !readFileSync(resolve(dir, rel), "utf8").includes(DEMO_MARKER);
    } catch {
      return false;
    }
  });
}

export function seedDemo(
  dir: string,
  engineRoot: string,
  options: { force?: boolean } = {},
): string[] {
  if (!options.force && isForeignDataRoot(dir)) throw new RealDataRootError(dir);
  const header = scanRunsHeaderFromSource(readFileSync(resolve(engineRoot, "scan.mjs"), "utf8"));
  const files = demoFiles(header);
  for (const file of files) {
    const abs = assertInside(dir, file.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, file.contents.endsWith("\n") ? file.contents : `${file.contents}\n`, "utf8");
  }
  return files.map((file) => file.path);
}
