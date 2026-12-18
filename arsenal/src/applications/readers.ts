import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonical } from "../db/database.ts";
import {
  engineTracker,
  isValidIsoDate,
  MAX_STATES_BYTES,
  parseCanonicalStates,
  parseNumericScore,
  readRegularFile,
  resolveCanonicalState,
  resolveLedgerState,
  statesFilePath,
  type CanonicalState,
} from "./engine.ts";

/** Maximum report bytes read for FTS indexing and detail display (200 KB). */
export const MAX_REPORT_BYTES = 200 * 1024;
/** Largest tracker or ledger read (16 MB). */
export const MAX_TRACKER_BYTES = 16 * 1024 * 1024;
/** Bump whenever reader or sync logic changes, so old indexes rebuild once. */
export const SYNC_LOGIC_VERSION = "v2";

export interface ParsedApplicationRow {
  /** Stable public id: the tracker number, or "num~k" for the k-th duplicate. */
  key: string;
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
  pdfReady: boolean;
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
  fromId: string | null;
  toState: string;
  toId: string | null;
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

function errorCode(error: unknown): string | undefined {
  try {
    const code = Reflect.get(Object(error), "code");
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

/** True only for "not there" errors. Permission and other errors are not missing. */
export function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

interface Identity {
  dev: bigint;
  ino: bigint;
}

function identity(path: string): Identity {
  const s = statSync(path, { bigint: true });
  return { dev: s.dev, ino: s.ino };
}

function sameIdentity(a: Identity, b: Identity): boolean {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

const PARENT_PREFIX = ".." + sep;

/**
 * True when candidate (a real path) is strictly inside parent (a real path).
 * Uses path.relative for speed, then confirms by folder identity (device and
 * file number) walking up from the candidate, so a case-sensitive Windows
 * folder cannot make two different folders look like one.
 */
export function isRealPathInside(realParent: string, realCandidate: string): boolean {
  const rel = relative(realParent, realCandidate);
  if (rel === "" || rel === ".." || rel.startsWith(PARENT_PREFIX) || isAbsolute(rel)) {
    return false;
  }
  const parentId = identity(realParent);
  if (parentId.ino === 0n) return true;
  let current = dirname(realCandidate);
  for (;;) {
    const here = identity(current);
    if (here.ino === 0n) return true;
    if (sameIdentity(here, parentId)) return true;
    const above = dirname(current);
    if (above === current) return false;
    current = above;
  }
}

/** Checks a path without following a final link. Only missing is "missing". */
function isPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function isLexicallyInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== "" && rel !== ".." && !rel.startsWith(PARENT_PREFIX) && !isAbsolute(rel);
}

export type TrackerPathResolution =
  { kind: "ok"; path: string; exists: boolean } | { kind: "escaped" };

/**
 * Resolves the tracker path following engine/path-resolver.mjs precedence:
 * CAREER_OPS_TRACKER (relative to engineDir) > dataRoot/data/applications.md > dataRoot/applications.md.
 * The fallback to the root file happens only when data/applications.md is missing,
 * never when checking it fails for another reason such as a permission error.
 * A tracker is accepted when its written path is inside the data root, which
 * allows a symlinked data/ folder (a layout the engine supports). An override
 * written outside the data root is refused.
 */
export function resolveConfinedTrackerPath(options: {
  dataRoot: string;
  engineDir: string;
  env?: NodeJS.ProcessEnv;
}): TrackerPathResolution {
  const env = options.env ?? process.env;
  const override = env.CAREER_OPS_TRACKER?.trim();
  if (override) {
    const candidate = resolve(options.engineDir, override);
    if (!isLexicallyInside(options.dataRoot, candidate)) return { kind: "escaped" };
    return { kind: "ok", path: candidate, exists: isPresent(candidate) };
  }
  const nested = join(options.dataRoot, "data", "applications.md");
  if (isPresent(nested)) return { kind: "ok", path: nested, exists: true };
  const rootFile = join(options.dataRoot, "applications.md");
  return { kind: "ok", path: rootFile, exists: isPresent(rootFile) };
}

export interface ReportRead {
  relativePath: string;
  text: string;
}

export type ReportResult = ReportRead | { skipped: true } | null;

/** Decodes UTF-8, dropping an incomplete character cut by the byte cap. */
export function decodeCapped(buf: Buffer, truncated: boolean): string {
  if (!truncated) return buf.toString("utf8");
  let end = buf.length;
  let i = end - 1;
  let continuation = 0;
  while (i >= 0 && (buf[i]! & 0xc0) === 0x80 && continuation < 3) {
    i -= 1;
    continuation += 1;
  }
  if (i >= 0) {
    const lead = buf[i]!;
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (need > 1 && end - i < need) end = i;
  }
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Reads a report inside dataRoot/reports. Checks both hops: the real reports
 * folder must be inside the real data root, and the real file must be inside
 * the real reports folder. The file is read through a descriptor that is
 * confirmed to be a regular file and the same file that was checked.
 * Returns null when there is no valid report, { skipped: true } when the file
 * exists but cannot be read or is too large.
 */
function readReportSegments(
  dataRoot: string,
  segments: readonly string[],
  maxBytes: number,
): ReportResult {
  const reportsDir = resolve(dataRoot, "reports");
  let realRoot: string;
  let realReports: string;
  try {
    realRoot = canonical(dataRoot);
    realReports = canonical(reportsDir);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  if (!isRealPathInside(realRoot, realReports)) return null;

  const candidate = resolve(reportsDir, ...segments);
  let realFile: string;
  try {
    realFile = canonical(candidate);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  if (!isRealPathInside(realReports, realFile)) return null;

  let checked: Identity;
  try {
    checked = identity(realFile);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }

  let fd: number;
  try {
    fd = openSync(realFile, "r");
  } catch (error) {
    if (isMissing(error)) return null;
    // One unreadable report (locked or no permission) is skipped, not fatal.
    return { skipped: true };
  }
  try {
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile()) return null;
    if (checked.ino !== 0n && !sameIdentity({ dev: stats.dev, ino: stats.ino }, checked)) {
      return null;
    }
    if (stats.size > BigInt(MAX_TRACKER_BYTES)) return { skipped: true };
    const limit = Math.min(Number(stats.size), maxBytes);
    const buf = Buffer.allocUnsafe(limit);
    let offset = 0;
    while (offset < limit) {
      const n = readSync(fd, buf, offset, limit - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    const truncated = Number(stats.size) > offset;
    const relFromReports = relative(realReports, realFile).split(sep).join("/");
    return {
      relativePath: "reports/" + relFromReports,
      text: decodeCapped(buf.subarray(0, offset), truncated),
    };
  } finally {
    closeSync(fd);
  }
}

function safeSegments(relPath: string): string[] | null {
  if (!relPath || relPath.includes("\u0000") || relPath.includes("\\") || relPath.includes(":")) {
    return null;
  }
  const segments = relPath.split("/").filter((seg) => seg.length > 0);
  if (segments.some((seg) => seg === "." || seg === "..")) return null;
  return segments;
}

/** Reads the report a tracker Report cell links to, confined to dataRoot/reports. */
export function readConfinedReport(
  dataRoot: string,
  reportCell: string,
  maxBytes: number = MAX_REPORT_BYTES,
): ReportResult {
  const rawTarget = engineTracker.firstLinkTarget(reportCell);
  if (!rawTarget) return null;
  const trimmed = rawTarget.trim().replace(/^<|>$/g, "");
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;
  // Tracker links from data/applications.md often start with "../reports/...".
  const stripped = trimmed.replace(/^(?:\.\.\/)+/, "");
  const segments = safeSegments(stripped);
  if (!segments || segments.length < 2 || segments[0]!.toLowerCase() !== "reports") return null;
  return readReportSegments(dataRoot, segments.slice(1), maxBytes);
}

/** Reads a stored report path (for example "reports/001-demo.md"), re-checking confinement. */
export function readConfinedReportByRelativePath(
  dataRoot: string,
  relativePath: string,
  maxBytes: number = MAX_REPORT_BYTES,
): string | null {
  const segments = safeSegments(relativePath);
  if (!segments || segments.length < 2 || segments[0] !== "reports") return null;
  const result = readReportSegments(dataRoot, segments.slice(1), maxBytes);
  if (result === null || "skipped" in result) return null;
  return result.text;
}

/** Parses status-log.tsv lines following engine/funnel-velocity.mjs rules. */
export function parseStatusLogText(
  content: string,
  states: readonly CanonicalState[],
): { events: ParsedStatusEvent[]; issueCount: number } {
  const events: ParsedStatusEvent[] = [];
  let issueCount = 0;
  // The engine removes every CR, so a lone CR never starts a new line.
  const lines = content.replace(/\r/g, "").split("\n");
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
    if (!Number.isSafeInteger(num) || num < 0 || String(num) !== numRaw) {
      issueCount += 1;
      continue;
    }
    if (!isValidIsoDate(date)) {
      issueCount += 1;
      continue;
    }
    let fromState: string | null = null;
    let fromId: string | null = null;
    if (fromRaw !== "-") {
      const resolvedFrom = resolveLedgerState(fromRaw, states);
      if (!resolvedFrom) {
        issueCount += 1;
        continue;
      }
      fromState = resolvedFrom.label;
      fromId = resolvedFrom.id;
    }
    let toState: string;
    let toId: string | null;
    if (toRaw === "-") {
      toState = "-";
      toId = null;
    } else {
      const resolvedTo = resolveLedgerState(toRaw, states);
      if (!resolvedTo) {
        issueCount += 1;
        continue;
      }
      toState = resolvedTo.label;
      toId = resolvedTo.id;
    }
    events.push({ num, date, fromState, fromId, toState, toId, source, note, lineNo: i + 1 });
  }
  return { events, issueCount };
}

function pdfIsReady(cell: string): boolean {
  const clean = cell.replace(/\*\*/g, "").trim().toLowerCase();
  return !(
    clean === "" ||
    clean === "no" ||
    clean === "-" ||
    clean === "\u2014" ||
    clean === "n/a"
  );
}

/** Builds stable keys: String(num), or "num~k" for the k-th row sharing a number. */
export function assignStableKeys(
  rows: Array<{ num: number; key: string; duplicateNum: boolean }>,
): void {
  const counts = new Map<number, number>();
  for (const row of rows) counts.set(row.num, (counts.get(row.num) ?? 0) + 1);
  const seen = new Map<number, number>();
  for (const row of rows) {
    const occurrence = (seen.get(row.num) ?? 0) + 1;
    seen.set(row.num, occurrence);
    const dup = (counts.get(row.num) ?? 0) > 1;
    row.duplicateNum = dup;
    row.key = dup ? row.num + "~" + occurrence : String(row.num);
  }
}

const NUMBERED_CELL_RE = /^\d+$/;

/** Reads tracker, status ledger, states.yml, and linked reports from disk. */
export function readApplicationsWorkspace(options: {
  dataRoot: string;
  engineDir: string;
  env?: NodeJS.ProcessEnv;
}): WorkspaceApplicationsSnapshot {
  // Read states.yml once, then hash and parse those same bytes.
  const statesRaw = readRegularFile(statesFilePath(options.engineDir), MAX_STATES_BYTES).toString(
    "utf8",
  );
  const states = parseCanonicalStates(statesRaw);
  const hash = createHash("sha256");
  hash.update(SYNC_LOGIC_VERSION + "\u0000");
  hash.update(statesRaw);
  hash.update("\u0000");

  const trackerRes = resolveConfinedTrackerPath(options);
  let issueCount = 0;
  let trackerFound = false;
  const rows: ParsedApplicationRow[] = [];
  let events: ParsedStatusEvent[] = [];
  // Each report cell is read once per snapshot and shared by every row using it.
  const reportCache = new Map<string, ReportResult>();

  if (trackerRes.kind === "escaped") {
    issueCount += 1;
    hash.update("tracker:escaped\u0000");
  } else if (!trackerRes.exists) {
    hash.update("tracker:missing\u0000");
  } else {
    const trackerText = readRegularFile(trackerRes.path, MAX_TRACKER_BYTES).toString("utf8");
    trackerFound = true;
    hash.update("tracker:present\u0000");
    hash.update(trackerText);
    hash.update("\u0000");

    const lines = trackerText.split(/\r?\n/);
    const colmap = engineTracker.resolveColumns(lines);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const trimmedLine = line.trim();
      if (!trimmedLine.startsWith("|")) continue;
      if (engineTracker.isSeparatorRow(trimmedLine) || engineTracker.isHeaderRow(trimmedLine)) {
        continue;
      }
      const cells = engineTracker.splitTrackerCells(line).map((c) => c.trim());
      const numCell = cells[colmap.num ?? 1] ?? "";
      // A row counts as a data row when its mapped # cell is a whole number.
      if (!NUMBERED_CELL_RE.test(numCell)) continue;
      const parsed = engineTracker.parseTrackerRow(line, colmap);
      if (!parsed || !Number.isSafeInteger(parsed.num) || parsed.num <= 0) {
        issueCount += 1;
        continue;
      }
      const canonicalStatus = resolveCanonicalState(parsed.status, states);
      const reportNumbers = engineTracker
        .extractTrackerReportNumbers(parsed.report, parsed.notes)
        .filter((n) => Number.isSafeInteger(n) && n > 0);
      let reportFile: string | null = null;
      let reportText: string | null = null;
      if (parsed.report && parsed.report !== "-" && parsed.report !== "\u2014") {
        const cacheKey = parsed.report.trim();
        let report = reportCache.get(cacheKey);
        if (report === undefined) {
          report = readConfinedReport(options.dataRoot, parsed.report);
          reportCache.set(cacheKey, report);
        }
        if (report !== null && "skipped" in report) {
          issueCount += 1;
        } else if (report !== null) {
          reportFile = report.relativePath;
          reportText = report.text;
        }
      }
      rows.push({
        key: "",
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
        pdfReady: pdfIsReady(parsed.pdf),
        reportNumbers,
        reportFile,
        reportText,
        notes: parsed.notes,
        duplicateNum: false,
      });
    }
    assignStableKeys(rows);

    // Sibling status-log.tsv next to the active tracker file, by its real location.
    const ledgerPath = join(dirname(canonical(trackerRes.path)), "status-log.tsv");
    if (isPresent(ledgerPath)) {
      const ledgerText = readRegularFile(ledgerPath, MAX_TRACKER_BYTES).toString("utf8");
      hash.update("ledger:present\u0000");
      hash.update(ledgerText);
      hash.update("\u0000");
      const parsedLedger = parseStatusLogText(ledgerText, states);
      events = parsedLedger.events;
      issueCount += parsedLedger.issueCount;
    } else {
      hash.update("ledger:missing\u0000");
    }
  }

  const reports = new Map<string, string>();
  for (const value of reportCache.values()) {
    if (value !== null && !("skipped" in value)) reports.set(value.relativePath, value.text);
  }
  for (const [relPath, text] of [...reports.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    hash.update("report:");
    hash.update(relPath);
    hash.update("\u0000");
    hash.update(text);
    hash.update("\u0000");
  }
  hash.update("issues:" + issueCount);

  return {
    states,
    rows,
    events,
    issueCount,
    fingerprint: hash.digest("hex"),
    trackerFound,
  };
}
