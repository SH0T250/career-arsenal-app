import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonical, DatabasePathError } from "../db/database.ts";
import {
  engineTracker,
  isValidIsoDate,
  MAX_STATES_BYTES,
  openForRead,
  parseCanonicalStates,
  readPrefixFromFd,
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
export const SYNC_LOGIC_VERSION = "v4";

export interface ParsedApplicationRow {
  /** Stable public id: the tracker number, or "num~hash" for a row sharing its number. */
  key: string;
  /** Content alias "num~hash", stable when a duplicate becomes unique. */
  alias: string;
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
  /** The report link as written in the tracker, used to match a stored copy. */
  reportLink: string | null;
  /** Link target of the report cell (without the label), for matching a stored copy. */
  reportTarget: string | null;
  reportText: string | null;
  /** True when the linked report exists but could not be read this time (keep the stored copy). */
  reportReadFailed: boolean;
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

/**
 * Same file or folder. A zero file number means the filesystem does not report
 * one, so identity cannot be proven and the answer is no (fail closed).
 */
function sameIdentity(a: Identity, b: Identity): boolean {
  return a.ino !== 0n && b.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function isDanglingOrUnsafeLink(error: unknown): boolean {
  return error instanceof DatabasePathError;
}

/** Real path equality that ignores letter case only where the filesystem does. */
function sameRealPath(a: string, b: string): boolean {
  if (process.platform === "win32") return a.toLowerCase() === b.toLowerCase();
  return a === b;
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
  let parentId: Identity;
  try {
    parentId = identity(realParent);
  } catch (error) {
    // A parent folder that does not exist cannot contain anything.
    if (isMissing(error)) return false;
    throw error;
  }
  if (parentId.ino === 0n) return false;
  let current = dirname(realCandidate);
  for (;;) {
    let here: Identity;
    try {
      here = identity(current);
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
    if (here.ino === 0n) return false;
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
 * True when the real location of path is the real data root or inside it.
 * A missing path is judged by its nearest existing parent. A dangling or
 * unsafe link counts as outside.
 */
export function isReallyInsideDataRoot(dataRoot: string, path: string): boolean {
  let realRoot: string;
  let real: string;
  try {
    realRoot = canonical(dataRoot);
    real = canonical(path);
  } catch (error) {
    if (isDanglingOrUnsafeLink(error)) return false;
    throw error;
  }
  if (sameRealPath(real, realRoot)) return true;
  return isRealPathInside(realRoot, real);
}

/**
 * Resolves the tracker path following engine/path-resolver.mjs precedence:
 * CAREER_OPS_TRACKER (relative to engineDir) > dataRoot/data/applications.md > dataRoot/applications.md.
 * The fallback to the root file happens only when data/applications.md is missing,
 * never when checking it fails for another reason such as a permission error.
 * A tracker is accepted when both its written path and its real location are
 * inside the data root. A symlinked data/ folder is allowed only when it points
 * inside the data root; a link that leads outside is refused.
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
    if (!isReallyInsideDataRoot(options.dataRoot, candidate)) return { kind: "escaped" };
    return { kind: "ok", path: candidate, exists: isPresent(candidate) };
  }
  const nested = join(options.dataRoot, "data", "applications.md");
  if (isPresent(nested)) {
    if (!isReallyInsideDataRoot(options.dataRoot, nested)) return { kind: "escaped" };
    return { kind: "ok", path: nested, exists: true };
  }
  const rootFile = join(options.dataRoot, "applications.md");
  if (isPresent(rootFile) && !isReallyInsideDataRoot(options.dataRoot, rootFile)) {
    return { kind: "escaped" };
  }
  return { kind: "ok", path: rootFile, exists: isPresent(rootFile) };
}

export interface ReportRead {
  relativePath: string;
  text: string;
}

export type ReportResult = ReportRead | { skipped: true } | { unreadable: true } | null;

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
 * is too large, and { unreadable: true } when it exists but cannot be read.
 */
function readReportSegments(
  dataRoot: string,
  segments: readonly string[],
  maxBytes: number,
): ReportResult {
  const reportsDir = resolve(dataRoot, "reports");
  let realRoot: string;
  let realReports: string;
  let reportsId: Identity;
  try {
    realRoot = canonical(dataRoot);
    realReports = canonical(reportsDir);
    reportsId = identity(realReports);
  } catch (error) {
    // No reports folder yet means no report is available.
    if (isMissing(error) || isDanglingOrUnsafeLink(error)) return null;
    // The folder exists but cannot be checked now (for example no permission).
    return { unreadable: true };
  }
  try {
    if (!statSync(realReports).isDirectory()) return null;
  } catch (error) {
    if (isMissing(error)) return null;
    return { unreadable: true };
  }
  try {
    if (!isRealPathInside(realRoot, realReports)) return null;
  } catch (error) {
    if (isMissing(error)) return null;
    return { unreadable: true };
  }

  const candidate = resolve(reportsDir, ...segments);
  let realFile: string;
  try {
    realFile = canonical(candidate);
  } catch (error) {
    if (isMissing(error) || isDanglingOrUnsafeLink(error)) return null;
    // A report subfolder that cannot be read now keeps its stored copy.
    return { unreadable: true };
  }
  if (!isRealPathInside(realReports, realFile)) return null;

  let fd: number;
  try {
    // Open the resolved path without following a final link, so a link swapped
    // in after the check is refused instead of followed.
    fd = openForRead(realFile, true);
  } catch (error) {
    if (isMissing(error)) return null;
    // Exists but cannot be read now (no permission, locked, or swapped to a link).
    return { unreadable: true };
  }
  try {
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile()) return null;
    // Confirm on the opened descriptor that this is still the checked file and
    // that it still sits inside the same reports folder. Any swap in between
    // changes the real path or the identity, and the read is refused.
    let openedReal: string;
    let openedReports: string;
    try {
      openedReal = realpathSync.native(realFile);
      openedReports = canonical(reportsDir);
    } catch (error) {
      if (isMissing(error) || isDanglingOrUnsafeLink(error)) return null;
      throw error;
    }
    if (!sameRealPath(openedReal, realFile)) return null;
    if (!sameIdentity(identity(openedReports), reportsId)) return null;
    if (!isRealPathInside(openedReports, openedReal)) return null;
    const pathId = identity(openedReal);
    const fdId = { dev: stats.dev, ino: stats.ino };
    if (pathId.ino !== 0n && fdId.ino !== 0n) {
      if (!sameIdentity(pathId, fdId)) return null;
    } else if (process.platform !== "win32") {
      // Identity cannot be proven on this filesystem.
      return null;
    }
    let prefix: { buf: Buffer; truncated: boolean };
    try {
      // Reads at most maxBytes + 1 bytes, so a large or growing report never
      // pulls more than the stored report budget into memory.
      prefix = readPrefixFromFd(fd, maxBytes);
    } catch {
      return { unreadable: true };
    }
    const { truncated } = prefix;
    const buf = prefix.buf;
    const relFromReports = relative(openedReports, openedReal).split(sep).join("/");
    return {
      relativePath: "reports/" + relFromReports,
      text: decodeCapped(buf, truncated),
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

/**
 * Content fingerprint of a row: every stored field except its position in the
 * file and its report text. Used to tell rows that share a tracker number apart.
 */
export function rowContentDigest(row: {
  num: number;
  date: string;
  company: string;
  via: string;
  role: string;
  location: string;
  url: string;
  scoreText: string;
  statusRaw: string;
  pdfReady: boolean;
  reportLink: string | null;
  notes: string;
}): string {
  const norm = (part: string): string => part.trim().replace(/\s+/g, " ");
  const content = [
    row.date,
    row.company,
    row.via,
    row.role,
    row.location,
    row.url,
    row.scoreText,
    row.statusRaw,
    row.pdfReady ? "1" : "0",
    row.reportLink ?? "",
    row.notes,
  ]
    .map(norm)
    .join("\u0000");
  return createHash("sha256")
    .update(String(row.num) + "\u0000" + content)
    .digest("hex")
    .slice(0, 12);
}

/**
 * Builds stable keys and aliases.
 *
 * - A row whose tracker number is unique uses that number as text, so the
 *   normal link `#applications/3` keeps working.
 * - A row that shares its number gets "num~" plus its content fingerprint, so
 *   deleting or reordering other rows never changes it. Rows with identical
 *   content get "~2", "~3" in file order; they are indistinguishable.
 * - Every row also gets alias = "num~" plus its fingerprint (with the same
 *   tie-breaker). When a duplicate later becomes the only row with its number,
 *   its id goes back to the plain number, but its old "num~hash" link still
 *   finds it through the alias. A plain number that is now shared is ambiguous
 *   and is not resolved.
 */
export function assignStableKeys(
  rows: Array<{
    num: number;
    key: string;
    alias: string;
    duplicateNum: boolean;
    date: string;
    company: string;
    via: string;
    role: string;
    location: string;
    url: string;
    scoreText: string;
    statusRaw: string;
    pdfReady: boolean;
    reportLink: string | null;
    notes: string;
  }>,
): void {
  const counts = new Map<number, number>();
  for (const row of rows) counts.set(row.num, (counts.get(row.num) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const row of rows) {
    const dup = (counts.get(row.num) ?? 0) > 1;
    row.duplicateNum = dup;
    const base = row.num + "~" + rowContentDigest(row);
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    row.alias = occurrence === 1 ? base : base + "~" + occurrence;
    row.key = dup ? row.alias : String(row.num);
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
      // A cell that starts with a digit, minus, or plus but is not a plain
      // whole number ("-1", "1.5", "3a") is a malformed number and an issue.
      if (!NUMBERED_CELL_RE.test(numCell)) {
        // Any other table row with a blank, letter, negative, or malformed #
        // cell is a data row with a bad number, and is counted as an issue.
        issueCount += 1;
        continue;
      }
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
      let reportReadFailed = false;
      const reportLink =
        parsed.report && parsed.report !== "-" && parsed.report !== "\u2014"
          ? parsed.report.trim()
          : null;
      const reportTarget =
        reportLink === null
          ? null
          : (engineTracker.firstLinkTarget(reportLink) ?? reportLink).trim();
      if (parsed.report && parsed.report !== "-" && parsed.report !== "\u2014") {
        const cacheKey = parsed.report.trim();
        let report = reportCache.get(cacheKey);
        if (report === undefined) {
          report = readConfinedReport(options.dataRoot, parsed.report);
          reportCache.set(cacheKey, report);
        }
        if (report !== null && "unreadable" in report) {
          // Keep whatever was stored for this row before; sync decides.
          reportReadFailed = true;
          issueCount += 1;
        } else if (report !== null && "skipped" in report) {
          issueCount += 1;
        } else if (report !== null) {
          reportFile = report.relativePath;
          reportText = report.text;
        }
      }
      rows.push({
        key: "",
        alias: "",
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
        reportLink,
        reportTarget,
        reportText,
        reportReadFailed,
        notes: parsed.notes,
        duplicateNum: false,
      });
    }
    assignStableKeys(rows);

    // Sibling status-log.tsv next to the active tracker file, by its real location.
    const ledgerPath = join(dirname(canonical(trackerRes.path)), "status-log.tsv");
    // The ledger must also really live inside the data root, so a link cannot
    // bring in a file from outside the workspace.
    if (isPresent(ledgerPath) && !isReallyInsideDataRoot(options.dataRoot, ledgerPath)) {
      issueCount += 1;
      hash.update("ledger:escaped\u0000");
    } else if (isPresent(ledgerPath)) {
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

  // Hash each row's own report association, so pointing a row at a different
  // report changes the fingerprint even when the set of report files is the same.
  for (const row of rows) {
    hash.update("row-report:");
    hash.update(row.key);
    hash.update("\u0000");
    hash.update(row.reportLink ?? "");
    hash.update("\u0000");
    hash.update(
      row.reportReadFailed
        ? "unreadable"
        : row.reportFile === null
          ? "none"
          : row.reportFile + "\u0000" + (row.reportText ?? ""),
    );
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
