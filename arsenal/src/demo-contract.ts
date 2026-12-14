import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
// The engine is plain JavaScript and ships no types. These imports are the real modules.
// @ts-expect-error engine JavaScript has no declaration file
import * as trackerParse from "../../engine/tracker-parse.mjs";
// @ts-expect-error engine JavaScript has no declaration file
import * as pipelineSections from "../../engine/lib/pipeline-sections.mjs";
// @ts-expect-error engine JavaScript has no declaration file
import * as scanHistory from "../../engine/lib/scan-history-columns.mjs";

interface TrackerRow {
  num: number;
  date: string;
  company: string;
  role: string;
  score: string;
  status: string;
  pdf: string;
}

const engineTracker = trackerParse as {
  resolveColumns(lines: readonly string[]): Record<string, number>;
  parseTrackerRow(line: string, colmap?: Record<string, number>): TrackerRow | null;
  looksLikeScoreCell(value: string): boolean;
};

const enginePipeline = pipelineSections as {
  sectionKind(line: string): "pending" | "processed" | null;
};

const engineHistory = scanHistory as {
  parsedScanHistory(text: string): Array<Record<string, string>>;
};

const profileSchema = z.object({
  name: z.string().min(1),
  email: z.string().regex(/^[^\s@]+@example\.(com|org|net)$/),
  location: z.string().min(1),
  target_roles: z.array(z.string().min(1)).min(1),
  salary_target: z.object({
    min: z.number().positive(),
    max: z.number().positive(),
    currency: z.string().regex(/^[A-Z]{3}$/),
  }),
});

const portalSchema = z.object({
  tracked_companies: z
    .array(
      z.object({
        name: z.string().min(1),
        careers_url: z.string().url(),
        enabled: z.literal(false),
      }),
    )
    .min(1),
});

export interface DemoIssue {
  file: string;
  detail: string;
}

function read(dir: string, rel: string): string {
  return readFileSync(resolve(dir, rel), "utf8");
}

export function ledgerSourcesFromEngine(sourceText: string): Set<string> {
  const match = /const VALID_SOURCES = new Set\(\[([^\]]+)\]\)/.exec(sourceText);
  const body = match?.[1];
  if (!body) throw new Error("Could not read the ledger source list from the engine.");
  const sources = [...body.matchAll(/'([^']+)'/g)]
    .map((item) => item[1])
    .filter((item): item is string => Boolean(item));
  if (sources.length === 0) throw new Error("The engine ledger source list was empty.");
  return new Set(sources);
}

export function stateNamesFromTemplate(templateText: string): Set<string> {
  const parsed: unknown = parseYaml(templateText);
  const doc = z
    .object({
      states: z.array(
        z.object({
          label: z.string().min(1),
          aliases: z.array(z.string()).optional(),
        }),
      ),
    })
    .parse(parsed);
  const names = new Set<string>();
  for (const state of doc.states) {
    names.add(state.label.toLowerCase());
    for (const alias of state.aliases ?? []) names.add(alias.toLowerCase());
  }
  return names;
}

function exampleHost(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "example.com" || host.endsWith(".example.com");
  } catch {
    return false;
  }
}

export function validateDemoWorkspace(dir: string, engineRoot: string): DemoIssue[] {
  const issues: DemoIssue[] = [];
  const states = stateNamesFromTemplate(read(engineRoot, "templates/states.yml"));
  const sources = ledgerSourcesFromEngine(read(engineRoot, "funnel-velocity.mjs"));

  const profileParsed = profileSchema.safeParse(parseYaml(read(dir, "config/profile.yml")));
  if (!profileParsed.success) {
    issues.push({ file: "config/profile.yml", detail: profileParsed.error.message });
  }

  const portalsParsed = portalSchema.safeParse(parseYaml(read(dir, "portals.yml")));
  if (!portalsParsed.success) {
    issues.push({ file: "portals.yml", detail: portalsParsed.error.message });
  } else {
    for (const company of portalsParsed.data.tracked_companies) {
      if (!exampleHost(company.careers_url)) {
        issues.push({
          file: "portals.yml",
          detail: `${company.name} does not use an example.com careers URL`,
        });
      }
    }
  }

  const trackerText = read(dir, "data/applications.md");
  const trackerLines = trackerText.split(/\r?\n/);
  const columns = engineTracker.resolveColumns(trackerLines);
  const rows: TrackerRow[] = [];
  const rowCounts = new Map<number, number>();
  for (const line of trackerLines) {
    if (!/^\|\s*\d+\s*\|/.test(line)) continue;
    const row = engineTracker.parseTrackerRow(line, columns);
    if (!row) {
      issues.push({ file: "data/applications.md", detail: "a numbered tracker row did not parse" });
      continue;
    }
    rows.push(row);
    rowCounts.set(row.num, (rowCounts.get(row.num) ?? 0) + 1);
  }
  if (rows.length < 3) {
    issues.push({ file: "data/applications.md", detail: "expected at least 3 tracker rows" });
  }
  for (const [num, count] of rowCounts) {
    if (count > 1) {
      issues.push({ file: "data/applications.md", detail: `row ${num} is duplicated` });
    }
  }
  const rowNumbers = new Set<number>();
  for (const row of rows) {
    rowNumbers.add(row.num);
    if (row.pdf.trim().toLowerCase() === "yes") {
      issues.push({
        file: "data/applications.md",
        detail: `row ${row.num} claims a PDF, and this demo does not ship one`,
      });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date)) {
      issues.push({ file: "data/applications.md", detail: `row ${row.num} has a bad date` });
    }
    if (!row.company || !row.role) {
      issues.push({
        file: "data/applications.md",
        detail: `row ${row.num} is missing company or role`,
      });
    }
    if (!engineTracker.looksLikeScoreCell(row.score)) {
      issues.push({ file: "data/applications.md", detail: `row ${row.num} has a bad score` });
    }
    if (!states.has(row.status.toLowerCase())) {
      issues.push({
        file: "data/applications.md",
        detail: `row ${row.num} status is not in the engine state list`,
      });
    }
  }

  let section: "pending" | "processed" | null = null;
  let pending = 0;
  let processed = 0;
  for (const line of read(dir, "data/pipeline.md").split(/\r?\n/)) {
    const kind = enginePipeline.sectionKind(line);
    if (kind) {
      section = kind;
      continue;
    }
    if (!/^- \[[ x!]\]/.test(line)) continue;
    const url = /https:\/\/[^\s|]+/.exec(line)?.[0] ?? "";
    if (!url.startsWith("https://") || !exampleHost(url)) {
      issues.push({ file: "data/pipeline.md", detail: `item is not an https example URL: ${url}` });
    }
    if (section === "pending") pending += 1;
    if (section === "processed") processed += 1;
  }
  if (pending < 1 || processed < 1) {
    issues.push({
      file: "data/pipeline.md",
      detail: "need at least one pending and one processed item",
    });
  }

  for (const [index, line] of read(dir, "data/status-log.tsv").split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const cells = line.split("\t");
    const num = cells[0] ?? "";
    const date = cells[1] ?? "";
    const from = cells[2] ?? "";
    const to = cells[3] ?? "";
    const source = cells[4] ?? "";
    if (cells.length < 6) {
      issues.push({ file: "data/status-log.tsv", detail: `line ${index + 1} is short` });
      continue;
    }
    if (!rowNumbers.has(Number(num))) {
      issues.push({
        file: "data/status-log.tsv",
        detail: `line ${index + 1} points at a missing row`,
      });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      issues.push({ file: "data/status-log.tsv", detail: `line ${index + 1} has a bad date` });
    }
    if (from !== "-" && !states.has(from.toLowerCase())) {
      issues.push({
        file: "data/status-log.tsv",
        detail: `line ${index + 1} has an unknown from state`,
      });
    }
    if (to !== "-" && !states.has(to.toLowerCase())) {
      issues.push({
        file: "data/status-log.tsv",
        detail: `line ${index + 1} has an unknown to state`,
      });
    }
    if (!sources.has(source)) {
      issues.push({
        file: "data/status-log.tsv",
        detail: `line ${index + 1} has an unknown source`,
      });
    }
  }

  const postings = engineHistory.parsedScanHistory(read(dir, "data/scan-history.tsv"));
  if (postings.length < 1) {
    issues.push({ file: "data/scan-history.tsv", detail: "expected at least one posting" });
  }
  for (const row of postings) {
    const url = row.url ?? "";
    if (!url.startsWith("https://") || !exampleHost(url)) {
      issues.push({
        file: "data/scan-history.tsv",
        detail: "posting URL must be https on example.com",
      });
    }
    if (!row.title || !row.company) {
      issues.push({
        file: "data/scan-history.tsv",
        detail: "posting is missing a title or company",
      });
    }
  }

  const header = read(engineRoot, "scan.mjs").match(/export const SCAN_RUNS_HEADER = '([^']*)'/);
  const expectedHeader = header?.[1]?.replace(/\\t/g, "\t").replace(/\\n/g, "");
  const runLines = read(dir, "data/scan-runs.tsv").trim().split(/\r?\n/);
  const runHeader = runLines[0] ?? "";
  if (!expectedHeader || runHeader !== expectedHeader) {
    issues.push({ file: "data/scan-runs.tsv", detail: "header does not match the engine" });
  } else if (runLines.length < 2) {
    issues.push({ file: "data/scan-runs.tsv", detail: "expected at least one run row" });
  } else {
    for (const [index, runRow] of runLines.slice(1).entries()) {
      if (runRow.split("\t").length !== expectedHeader.split("\t").length) {
        issues.push({
          file: "data/scan-runs.tsv",
          detail: `row ${index + 1} width does not match the header`,
        });
      }
    }
  }

  return issues;
}
