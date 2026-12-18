import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonical } from "../db/database.ts";
import {
  engineTracker,
  isValidIsoDate,
  loadCanonicalStates,
  parseNumericScore,
  resolveCanonicalState,
  statesFilePath,
  type CanonicalState,
} from "./engine.ts";

/** Maximum report bytes read for FTS indexing and detail display (200 KB). */
export const MAX_REPORT_BYTES = 200 * 1024;

export interface ParsedApplicationRow {
  num: number;
  lineNo: number;
  date: string;
  company: string;
  via: string;
  role: string;
  location: string;
  url: string;
  scoreText: string;
  score: number | null;
  statusRaw: string;
  statusId: string | null;
  statusLabel: string | null;
  pdf: string;
  reportNumbers: number[];
  reportFile: string | null;
  reportText: string | null;
  notes: string;
  duplicateNum: boolean;
}

export interface ParsedStatusEvent {
  num: number;
  date: string;
  fromState: string | null;
  toState: string;
  source: string;
  note: string;
  lineNo: number;
}

export interface WorkspaceApplicationsSnapshot {
  states: CanonicalState[];
  rows: ParsedApplicationRow[];
  events: ParsedStatusEvent[];
  issueCount: number;
  fingerprint: string;
  trackerFound: boolean;
}

function normalizeForCompare(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

/** True when candidate resolves strictly inside parent (symlink- and Windows-safe). */
export function isCanonicalInside(parentDir: string, candidatePath: string): boolean {
  const realParent = normalizeForCompare(canonical(parentDir));
  const realCandidate = normalizeForCompare(canonical(candidatePath));
  const rel = relative(realParent, realCandidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Reads up to maxBytes of a regular file as UTF-8. */
function readFileCapped(filePath: string, maxBytes: number): string {
  const fd = openSync(filePath, "r");
  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) {
      throw Object.assign(new Error("Not a regular file"), { code: "EISDIR" });
    }
    const size = Math.min(stats.size, maxBytes);
    if (size === 0) return "";
    const buf = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const n = readSync(fd, buf, offset, size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export type TrackerPathResolution =
  { kind: "ok"; path: string; exists: boolean } | { kind: "escaped" };

/**
 * Resolves the tracker path following engine/path-resolver.mjs precedence:
 * CAREER_OPS_TRACKER (relative to engineDir) > dataRoot/data/applications.md > dataRoot/applications.md.
 * Refuses any target that escapes dataRoot after symlink/junction resolution.
 */
export function resolveConfinedTrackerPath(options: {
  dataRoot: string;
  engineDir: string;
  env?: NodeJS.ProcessEnv;
}): TrackerPathResolution {
  const env = options.env ?? process.env;
  const override = env.CAREER_OPS_TRACKER?.trim();
  let candidate: string;
  if (override) {
    candidate = resolve(options.engineDir, override);
  } else {
    const nested = join(options.dataRoot, "data", "applications.md");
    candidate = existsSync(nested) ? nested : join(options.dataRoot, "applications.md");
  }
  if (!isCanonicalInside(options.dataRoot, candidate)) {
    return { kind: "escaped" };
  }
  return { kind: "ok", path: candidate, exists: existsSync(candidate) };
}

/**
 * Resolves and reads a report file referenced by a tracker Report cell,
 * strictly confined inside dataRoot/reports/. Returns null when no valid
 * report file exists or the link attempts to escape reports/.
 */
export function readConfinedReport(
  dataRoot: string,
  reportCell: string,
  maxBytes: number = MAX_REPORT_BYTES,
): { relativePath: string; text: string } | null {
  const rawTarget = engineTracker.firstLinkTarget(reportCell);
  if (!rawTarget) return null;
  const trimmed = rawTarget.trim().replace(/^<|>$/g, "");
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;
  if (trimmed.includes("\0") || trimmed.includes("\\") || trimmed.includes(":")) return null;

  // Tracker links from data/applications.md often start with "../reports/...".
  const stripped = trimmed.replace(/^(?:\.\.\/)+/, "");
  const segments = stripped.split("/").filter((seg) => seg.length > 0);
  if (segments.length < 2 || segments[0] !== "reports") return null;
  if (segments.some((seg) => seg === "." || seg === "..")) return null;

  const reportsDir = resolve(dataRoot, "reports");
  const candidate = resolve(dataRoot, ...segments);
  if (!isCanonicalInside(reportsDir, candidate)) return null;
  if (!existsSync(candidate)) return null;
  const stats = statSync(candidate);
  if (!stats.isFile()) return null;

  const relFromRoot = relative(canonical(dataRoot), canonical(candidate)).split(sep).join("/");
  return {
    relativePath: relFromRoot,
    text: readFileCapped(canonical(candidate), maxBytes),
  };
}

/**
 * Reads a report file by its stored relative path (e.g. "reports/001-demo.md"),
 * re-verifying confinement inside dataRoot/reports/.
 */
export function readConfinedReportByRelativePath(
  dataRoot: string,
  relativePath: string,
  maxBytes: number = MAX_REPORT_BYTES,
): string | null {
  if (
    !relativePath ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    relativePath.includes(":")
  ) {
    return null;
  }
  const segments = relativePath.split("/").filter((seg) => seg.length > 0);
  if (segments.length < 2 || segments[0] !== "reports") return null;
  if (segments.some((seg) => seg === "." || seg === "..")) return null;

  const reportsDir = resolve(dataRoot, "reports");
  const candidate = resolve(dataRoot, ...segments);
  if (!isCanonicalInside(reportsDir, candidate)) return null;
  if (!existsSync(candidate)) return null;
  const stats = statSync(candidate);
  if (!stats.isFile()) return null;
  return readFileCapped(canonical(candidate), maxBytes);
}

/** Parses status-log.tsv lines following engine/funnel-velocity.mjs rules. */
export function parseStatusLogText(
  content: string,
  states: readonly CanonicalState[],
): { events: ParsedStatusEvent[]; issueCount: number } {
  const events: ParsedStatusEvent[] = [];
  let issueCount = 0;
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const cells = trimmed.split("\t").map((cell) => cell.trim());
    if (cells.length < 5) {
      issueCount += 1;
      continue;
    }
    const [numRaw = "", date = "", fromRaw = "", toRaw = "", source = "", note = ""] = cells;
    const num = Number.parseInt(numRaw, 10);
    if (!Number.isInteger(num) || num <= 0 || String(num) !== numRaw) {
      issueCount += 1;
      continue;
    }
    if (!isValidIsoDate(date)) {
      issueCount += 1;
      continue;
    }
    let fromState: string | null = null;
    if (fromRaw !== "-") {
      const resolvedFrom = resolveCanonicalState(fromRaw, states);
      if (!resolvedFrom) {
        issueCount += 1;
        continue;
      }
      fromState = resolvedFrom.label;
    }
    let toState: string;
    if (toRaw === "-") {
      toState = "-";
    } else {
      const resolvedTo = resolveCanonicalState(toRaw, states);
      if (!resolvedTo) {
        issueCount += 1;
        continue;
      }
      toState = resolvedTo.label;
    }
    events.push({
      num,
      date,
      fromState,
      toState,
      source,
      note,
      lineNo: i + 1,
    });
  }
  return { events, issueCount };
}

/** Reads tracker, status ledger, states.yml, and linked reports from disk. */
export function readApplicationsWorkspace(options: {
  dataRoot: string;
  engineDir: string;
  env?: NodeJS.ProcessEnv;
}): WorkspaceApplicationsSnapshot {
  const statesRaw = readFileSync(statesFilePath(options.engineDir), "utf8");
  const states = loadCanonicalStates(options.engineDir);
  const hash = createHash("sha256");
  hash.update("v1\0");
  hash.update(statesRaw);
  hash.update("\0");

  const trackerRes = resolveConfinedTrackerPath(options);
  let issueCount = 0;
  let trackerFound = false;
  const rows: ParsedApplicationRow[] = [];
  let events: ParsedStatusEvent[] = [];
  const reportFingerprints = new Map<string, string>();

  if (trackerRes.kind === "escaped") {
    issueCount += 1;
    hash.update("tracker:escaped\0");
  } else if (!trackerRes.exists) {
    hash.update("tracker:missing\0");
  } else {
    trackerFound = true;
    const trackerText = readFileSync(canonical(trackerRes.path), "utf8");
    hash.update("tracker:present\0");
    hash.update(trackerText);
    hash.update("\0");

    const lines = trackerText.split(/\r?\n/);
    const colmap = engineTracker.resolveColumns(lines);
    const numCounts = new Map<number, number>();

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (!/^\|\s*\d+\s*\|/.test(line)) continue;
      const parsed = engineTracker.parseTrackerRow(line, colmap);
      if (!parsed) {
        issueCount += 1;
        continue;
      }
      const canonicalStatus = resolveCanonicalState(parsed.status, states);
      const reportNumbers = engineTracker.extractTrackerReportNumbers(parsed.report, parsed.notes);
      let reportFile: string | null = null;
      let reportText: string | null = null;
      if (parsed.report && parsed.report !== "-" && parsed.report !== "\u2014") {
        const report = readConfinedReport(options.dataRoot, parsed.report);
        if (report) {
          reportFile = report.relativePath;
          reportText = report.text;
          reportFingerprints.set(report.relativePath, report.text);
        }
      }
      numCounts.set(parsed.num, (numCounts.get(parsed.num) ?? 0) + 1);
      rows.push({
        num: parsed.num,
        lineNo: i + 1,
        date: parsed.date,
        company: parsed.company,
        via: parsed.via ?? "",
        role: parsed.role,
        location: parsed.location ?? "",
        url: parsed.url,
        scoreText: parsed.score,
        score: parseNumericScore(parsed.score),
        statusRaw: parsed.status,
        statusId: canonicalStatus?.id ?? null,
        statusLabel: canonicalStatus?.label ?? null,
        pdf: parsed.pdf,
        reportNumbers,
        reportFile,
        reportText,
        notes: parsed.notes,
        duplicateNum: false,
      });
    }

    for (const row of rows) {
      if ((numCounts.get(row.num) ?? 0) > 1) {
        row.duplicateNum = true;
      }
    }

    // Sibling status-log.tsv next to the active tracker file.
    const ledgerPath = join(dirname(trackerRes.path), "status-log.tsv");
    if (isCanonicalInside(options.dataRoot, ledgerPath) && existsSync(ledgerPath)) {
      const ledgerText = readFileSync(canonical(ledgerPath), "utf8");
      hash.update("ledger:present\0");
      hash.update(ledgerText);
      hash.update("\0");
      const parsedLedger = parseStatusLogText(ledgerText, states);
      events = parsedLedger.events;
      issueCount += parsedLedger.issueCount;
    } else {
      hash.update("ledger:missing\0");
    }
  }

  for (const [relPath, text] of [...reportFingerprints.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    hash.update("report:");
    hash.update(relPath);
    hash.update("\0");
    hash.update(text);
    hash.update("\0");
  }
  hash.update(`issues:${issueCount}`);

  return {
    states,
    rows,
    events,
    issueCount,
    fingerprint: hash.digest("hex"),
    trackerFound,
  };
}
