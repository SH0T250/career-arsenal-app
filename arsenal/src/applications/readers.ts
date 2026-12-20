import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonical, DatabasePathError } from "../db/database.ts";
import {
  engineTracker,
  isValidIsoDate,
  MAX_STATES_BYTES,
  notRegularFileError,
  openForRead,
  parseCanonicalStates,
  readBoundedFromFd,
  tooLargeError,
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
export const SYNC_LOGIC_VERSION = "v12-cols";

/** Matches a disambiguated tie-breaker alias like "10~abcdef012345~2", never an all-digit 12-hex hash. */
export const TIE_BREAKER_ID_RE = /^\d+~[0-9a-f]{12}~\d+$/;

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
  hasStatusColumn: boolean;
  hasNotesColumn: boolean;
  uneditableRow: boolean;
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
  /** True when status-log.tsv exists (or escaped) but could not be read; keep stored events. */
  ledgerReadFailed: boolean;
  /** True only for transient/I/O ledger read failures (not permanent escaped links) that should trigger retry. */
  ledgerTransientError: boolean;
  /** Resolved path of the sibling status ledger, or null when no tracker exists. */
  ledgerSource: string | null;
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

export interface ConfinedFileDetails {
  buffer: Buffer;
  realPath: string;
  dev: bigint;
  ino: bigint;
  mode: number;
  parentRealPath: string;
  parentDev: bigint;
  parentIno: bigint;
}

/**
 * True when realCandidate is realDirectory itself or strictly inside it,
 * verified by folder identity.
 */
export function isInsideRealDirectory(realDirectory: string, realCandidate: string): boolean {
  if (sameRealPath(realDirectory, realCandidate)) return true;
  return isRealPathInside(realDirectory, realCandidate);
}

/**
 * Reads a tracker or ledger that must really live inside the data root. The
 * real path is checked, opened once without following a final link and without
 * blocking on a named pipe, then confirmed on the opened descriptor: the real
 * path is unchanged, the file is still inside the data root, and the descriptor
 * is the same file as the path. A swap between the check and the open is refused.
 */
export function readConfinedRegularFileDetails(
  dataRoot: string,
  filePath: string,
  maxBytes: number,
): ConfinedFileDetails {
  const outside = (): NodeJS.ErrnoException =>
    Object.assign(new Error("File is outside the data root or changed while opening"), {
      code: "EOUTSIDE",
    });
  const realRoot = canonical(dataRoot);
  const realFile = canonical(filePath);
  const inside = (real: string): boolean =>
    !sameRealPath(real, realRoot) && isRealPathInside(realRoot, real);
  if (!inside(realFile)) throw outside();
  const fd = openForRead(realFile, true);
  try {
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile()) throw notRegularFileError();
    const openedReal = realpathSync.native(realFile);
    if (!sameRealPath(openedReal, realFile) || !inside(openedReal)) throw outside();
    const pathId = identity(openedReal);
    const fdId = { dev: stats.dev, ino: stats.ino };
    if (pathId.ino !== 0n && fdId.ino !== 0n) {
      if (!sameIdentity(pathId, fdId)) throw outside();
    } else if (process.platform !== "win32") {
      throw outside();
    }
    if (stats.size > BigInt(maxBytes)) throw tooLargeError();
    const parentRealPath = realpathSync.native(dirname(openedReal));
    const parentId = identity(parentRealPath);
    return {
      buffer: readBoundedFromFd(fd, maxBytes),
      realPath: openedReal,
      dev: stats.dev,
      ino: stats.ino,
      mode: Number(stats.mode) & 0o777,
      parentRealPath,
      parentDev: parentId.dev,
      parentIno: parentId.ino,
    };
  } finally {
    closeSync(fd);
  }
}

export function readConfinedRegularFile(
  dataRoot: string,
  filePath: string,
  maxBytes: number,
): Buffer {
  return readConfinedRegularFileDetails(dataRoot, filePath, maxBytes).buffer;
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
  try {
    if (!isRealPathInside(realReports, realFile)) return null;
  } catch (error) {
    if (isMissing(error)) return null;
    return { unreadable: true };
  }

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
    return readOpenedReport(fd, realFile, reportsDir, reportsId, maxBytes);
  } catch (error) {
    if (isMissing(error)) return null;
    // A permission or I/O error while confirming the opened report keeps the stored copy.
    return { unreadable: true };
  } finally {
    closeSync(fd);
  }
}

function readOpenedReport(
  fd: number,
  realFile: string,
  reportsDir: string,
  reportsId: Identity,
  maxBytes: number,
): ReportResult {
  {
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
 * Content fingerprint of a row, used to tell rows that share a tracker number
 * apart. It uses only fields that rarely change (company, role, date, source,
 * location, link), so editing status, notes, score, or the report link never
 * changes a duplicate row's id. Values are compared exactly, apart from
 * surrounding spaces, so rows that differ only by inner spacing stay distinct.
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
  const content = JSON.stringify(
    [row.company, row.role, row.date, row.via, row.location, row.url].map((part) => part.trim()),
  );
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
  extraNums: readonly number[] = [],
): void {
  const counts = new Map<number, number>();
  for (const row of rows) counts.set(row.num, (counts.get(row.num) ?? 0) + 1);
  for (const num of extraNums) counts.set(num, (counts.get(num) ?? 0) + 1);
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

/**
 * Resolves the sibling status-log.tsv path in the folder the tracker path
 * names, shared by both readers.ts and writer.ts so reads and writes always
 * target the exact same ledger (matching tests/applications-round4.test.ts).
 */
export function resolveStatusLogPath(trackerPath: string): string {
  return join(dirname(resolve(trackerPath)), "status-log.tsv");
}

/**
 * Bounded 24-hex revision token bound to a row's stable content identity
 * (alias) plus its current raw Status and Notes cells. Used for optimistic
 * concurrency without echoing arbitrarily large baseline text in HTTP payloads.
 */
export function computeRowRevision(alias: string, statusRaw: string, notes: string): string {
  return createHash("sha256")
    .update(alias + "\u0000" + statusRaw.trim() + "\u0000" + notes.trim())
    .digest("hex")
    .slice(0, 24);
}

export interface ExtractedTrackerRow {
  lineIdx: number;
  lineNo: number;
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
  pdfRaw: string;
  pdfReady: boolean;
  reportRaw: string;
  reportLink: string | null;
  notes: string;
  colmap: Record<string, number>;
  uneditableRow: boolean;
}

/**
 * Extracts all valid tracker rows using the exact same rules for both indexing
 * (readers.ts) and file-first editing (writer.ts), so row ids, duplicate flags,
 * and header/number handling can never diverge.
 */
export function extractTrackerTableRows(lines: readonly string[]): {
  colmap: Record<string, number>;
  rows: ExtractedTrackerRow[];
  issueCount: number;
} {
  // Strip a leading UTF-8 BOM on line 0 for header/row parsing only so BOM-prefixed
  // trackers parse identically in reader and writer while preserving BOM bytes on write.
  const normalizedLines =
    lines.length > 0 && (lines[0] ?? "").startsWith("\uFEFF")
      ? [(lines[0] ?? "").slice(1), ...lines.slice(1)]
      : lines;
  const fenceRe = /^\s*(`{3,}|~{3,})/;
  const isOutsideFences = (input: readonly string[]): boolean[] => {
    const outside: boolean[] = [];
    let fenceChar = "";
    let fenceLen = 0;
    for (const rawLine of input) {
      const m = fenceRe.exec(rawLine);
      if (fenceChar === "") {
        if (m?.[1]) {
          fenceChar = m[1][0]!;
          fenceLen = m[1].length;
          outside.push(false);
          continue;
        }
        outside.push(true);
      } else {
        outside.push(false);
        if (
          m?.[1] &&
          m[1][0] === fenceChar &&
          m[1].length >= fenceLen &&
          rawLine.trim().replaceAll(fenceChar, "") === ""
        ) {
          fenceChar = "";
          fenceLen = 0;
        }
      }
    }
    return outside;
  };

  const outsideFences = isOutsideFences(normalizedLines);
  const unfencedLines = normalizedLines.filter((_, idx) => outsideFences[idx]);
  const gfmSeparatorRe = /^\|?\s*:?-+?:?\s*(?:\|\s*:?-+?:?\s*)*\|?$/;
  const startsOtherBlock = (trimmed: string): boolean =>
    /^#{1,6}(\s|$)/.test(trimmed) ||
    /^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(trimmed) ||
    trimmed.startsWith(">") ||
    /^([-*+]|\d+[.)])\s/.test(trimmed);
  const isDelimiterLine = (trimmed: string): boolean =>
    engineTracker.isSeparatorRow(trimmed) || gfmSeparatorRe.test(trimmed);
  // Count unescaped pipes only, so an escaped pipe inside a cell is not a column.
  const logicalHeaderLine = (trimmed: string): string =>
    "| " +
    splitLogicalCells(trimmed)
      .map((c) => c.split("\\|").join("/"))
      .join(" | ") +
    " |";
  const splitLogicalCells = (rawLine: string): string[] => {
    let text = rawLine.trim();
    if (text.startsWith("|")) text = text.slice(1);
    if (text.endsWith("|")) {
      let backslashes = 0;
      for (let k = text.length - 2; k >= 0 && text[k] === "\\"; k -= 1) backslashes += 1;
      if (backslashes % 2 === 0) text = text.slice(0, -1);
    }
    const cells: string[] = [];
    let current = "";
    for (let k = 0; k < text.length; k += 1) {
      const ch = text[k] ?? "";
      if (ch === "\\" && k + 1 < text.length) {
        current += ch + (text[k + 1] ?? "");
        k += 1;
        continue;
      }
      if (ch === "|") {
        cells.push(current);
        current = "";
        continue;
      }
      current += ch;
    }
    cells.push(current);
    return cells;
  };
  const logicalCellCount = (rawLine: string): number => splitLogicalCells(rawLine).length;
  // Resolve the default column map from logical header cells so an escaped pipe
  // in an unrelated summary header cannot shift a headerless tracker's columns.
  const cliExtractCellUrl =
    (engineTracker as unknown as { extractCellUrl?: (cell: string) => string }).extractCellUrl ??
    ((cell: string): string => cell);
  // Only a tracker header that appears before the first numbered pipe row may
  // set the default map. A later reference table with tracker labels in another
  // order must not remap the columns of headerless rows that come before it.
  const defaultColmapLines: string[] = [];
  for (let idx = 0; idx < normalizedLines.length; idx += 1) {
    if (!outsideFences[idx]) continue;
    const l = normalizedLines[idx] ?? "";
    if (/^(?: {4,}|[ \t]*\t)/.test(l)) continue;
    const t = l.trim();
    if (!t.startsWith("|")) continue;
    if (engineTracker.isHeaderRow(logicalHeaderLine(t))) {
      defaultColmapLines.push(logicalHeaderLine(t));
      break;
    }
    const firstCell = (splitLogicalCells(t)[0] ?? "").trim();
    if (NUMBERED_CELL_RE.test(firstCell)) break;
  }
  const defaultColmap = engineTracker.resolveColumns(defaultColmapLines);
  let activeColmap: Record<string, number> = defaultColmap;
  // The raw engine split treats an escaped pipe as a column delimiter, so a row
  // such as "| Beta \| Team | 1 |" shifts every later raw cell. When a row
  // holds an escaped pipe, take its tracker number from the logical cells so a
  // hidden duplicate number is still counted and status writes stay blocked.
  const logicalEscapedNum = (rawLine: string): number | null => {
    // A tab is ordinary whitespace inside a Markdown pipe table. Only legacy
    // tab-separated rows use a different cell layout.
    if (!rawLine.includes("\\|") || (rawLine.includes("\t") && rawLine.split("|").length <= 3)) {
      return null;
    }
    const logical = splitLogicalCells(rawLine);
    const idx = (activeColmap.num ?? 1) - 1;
    const cell = (logical[idx] ?? "").trim();
    if (!NUMBERED_CELL_RE.test(cell)) return null;
    const n = Number.parseInt(cell, 10);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };
  let activeHeaderCellCount: number | null = null;
  let activeHeaderUnmapped = false;
  const indentedNums: number[] = [];
  const indentedExtraEntries: Array<{ lineIdx: number; num: number }> = [];
  // The CLI (set-status.mjs) reads the whole file with the FIRST header's column
  // map and accepts legacy tab-separated and indented rows. Count the number it
  // would see for each physical line as well, so a status write keyed by that
  // number is refused when the CLI considers the number duplicated.
  const cliParser = engineTracker as unknown as {
    resolveColumns(
      lines: readonly string[],
      options?: { allowTabs?: boolean; allowIndentation?: boolean },
    ): Record<string, number>;
    parseTrackerRow(
      line: string,
      colmap?: Record<string, number>,
      options?: { allowTabs?: boolean; allowIndentation?: boolean },
    ): { num: number } | null;
  };
  const cliOptions = { allowTabs: true, allowIndentation: true };
  const cliColmap = cliParser.resolveColumns(normalizedLines, cliOptions);
  const cliNumsByLine = new Map<number, number>();
  normalizedLines.forEach((cliLine, idx) => {
    const cliRow = cliParser.parseTrackerRow(cliLine, cliColmap, cliOptions);
    // parseInt accepts "3a" as 3, but the reader ignores malformed number cells,
    // so only count CLI rows whose number cell is all digits.
    const cliCells =
      cliLine.includes("\t") && cliLine.split("|").length <= 3
        ? engineTracker.splitTrackerCells(cliLine)
        : cliLine.split("|");
    const cliNumCell = (cliCells[cliColmap.num ?? 1] ?? "").trim();
    if (
      cliRow &&
      Number.isSafeInteger(cliRow.num) &&
      cliRow.num > 0 &&
      NUMBERED_CELL_RE.test(cliNumCell)
    ) {
      cliNumsByLine.set(idx, cliRow.num);
    }
  });
  const emittedLines = new Set<number>();
  // Recognize headers on logical cells only, so an escaped pipe such as
  // "Contact \| Status" never creates a phantom Status column.
  const isLogicalHeaderRow = (trimmed: string): boolean =>
    engineTracker.isHeaderRow(logicalHeaderLine(trimmed));
  // Four or more leading spaces (or a tab) make an indented code block, not a table.
  const isIndentedCodeLine = (l: string): boolean => /^(?: {4,}|[ \t]*\t)/.test(l);
  const hasTrackerHeader = unfencedLines.some(
    (l) => !isIndentedCodeLine(l) && isLogicalHeaderRow(l.trim()),
  );
  let inTrackerTable = !hasTrackerHeader;
  let inUnrelatedTable = false;
  let issueCount = 0;
  const rows: ExtractedTrackerRow[] = [];

  for (let i = 0; i < normalizedLines.length; i += 1) {
    if (!outsideFences[i]) {
      if (hasTrackerHeader) inTrackerTable = false;
      inUnrelatedTable = false;
      continue;
    }
    const line = normalizedLines[i] ?? "";
    const trimmedLine = line.trim();
    const nextLine = normalizedLines[i + 1] ?? "";
    const nextTrimmed = nextLine.trim();
    const nextOutside = outsideFences[i + 1] ?? false;
    // A GFM delimiter row always contains at least one pipe; a bare "---" is a
    // horizontal rule or setext underline, never a table delimiter.
    // An indented code example is never a table delimiter.
    const nextIsDelimiter =
      nextOutside &&
      !isIndentedCodeLine(nextLine) &&
      nextTrimmed.includes("|") &&
      isDelimiterLine(nextTrimmed);
    if (/^[ \t]+\|/.test(line) && !inUnrelatedTable) {
      // The CLI recognizes indented tracker rows. Count them for duplicate
      // numbers even though the browser never edits them.
      const indentedLine = line.trimStart();
      const indented = engineTracker.parseTrackerRow(indentedLine, activeColmap);
      const indentedLogical = logicalEscapedNum(indentedLine);
      const indentedRawCell = (indentedLine.split("|")[activeColmap.num ?? 1] ?? "").trim();
      const indentedRawValid = NUMBERED_CELL_RE.test(indentedRawCell);
      const indentedNum = indentedLogical ?? (indented && indentedRawValid ? indented.num : NaN);
      if (Number.isSafeInteger(indentedNum) && indentedNum > 0) {
        indentedExtraEntries.push({ lineIdx: i, num: indentedNum });
      }
      // Also count the number the engine's raw split sees, so a row the CLI
      // reads under a different number still blocks ambiguous status writes.
      if (
        indented &&
        Number.isSafeInteger(indented.num) &&
        indented.num > 0 &&
        indented.num !== indentedNum &&
        (indentedRawValid || indentedLogical !== null)
      ) {
        indentedExtraEntries.push({ lineIdx: i, num: indented.num });
      }
    }
    if (isIndentedCodeLine(line) && trimmedLine.includes("|")) {
      // An indented code example is never a table header, delimiter, or row,
      // and never starts an unrelated table.
      continue;
    }
    if (!trimmedLine.startsWith("|")) {
      // A GFM table header may omit the leading pipe, for example "Metric | Count".
      if (
        trimmedLine.includes("|") &&
        nextIsDelimiter &&
        logicalCellCount(line) === logicalCellCount(nextLine)
      ) {
        inTrackerTable = false;
        inUnrelatedTable = true;
        continue;
      }
      // A GFM table ends at a blank line or at the start of another block,
      // such as a heading, a horizontal rule, or a blockquote. Any other
      // non-blank line without a leading pipe (including a one-cell body row)
      // stays inside the unrelated table.
      if (inUnrelatedTable && trimmedLine.length > 0 && !startsOtherBlock(trimmedLine)) {
        continue;
      }
      if (hasTrackerHeader) inTrackerTable = false;
      inUnrelatedTable = false;
      continue;
    }
    // Inside an unrelated table, a body row that happens to contain tracker
    // column labels is still part of that table, not a new tracker header.
    // GFM tables are separated by a blank line or another block, so a header
    // shaped body row inside an unrelated table never starts the tracker.
    const logicalLabels = splitLogicalCells(trimmedLine).map((c) =>
      c.split("\\|").join("|").trim().toLowerCase(),
    );
    const aliasTable = (
      engineTracker as unknown as { HEADER_ALIASES: Record<string, string | undefined> }
    ).HEADER_ALIASES;
    const knownLabelCount = logicalLabels.filter((l) => Object.hasOwn(aliasTable, l)).length;
    // A GFM header with unknown labels is treated as an unverified tracker
    // header only when it has >= 6 columns and >= 5 known tracker labels
    // (catching renamed Status or extra columns without pulling 4- or 5-column
    // summary tables into the tracker).
    const looseHeader = nextIsDelimiter && logicalLabels.length >= 6 && knownLabelCount >= 5;
    if (
      (isLogicalHeaderRow(trimmedLine) || looseHeader) &&
      !inUnrelatedTable &&
      !isIndentedCodeLine(line)
    ) {
      inTrackerTable = true;
      inUnrelatedTable = false;
      // Map columns from logical cells, checking for duplicate canonical labels
      // (e.g. both Status and Statut) and avoiding legacy-position fallback when
      // the engine does not recognize the header.
      activeHeaderCellCount = logicalCellCount(line);
      // Recognize only on logical cells so an escaped pipe like "Contact \| Status"
      // cannot trick the raw engine splitter into falling back to legacy positions.
      const recognizedHeader = engineTracker.isHeaderRow(logicalHeaderLine(trimmedLine));
      const seenCanonical = new Set<string>();
      let hasDuplicateCanonical = false;
      let hasUnknownLabel = false;
      const strictMap: Record<string, number> = {};
      const headerCells = splitLogicalCells(trimmedLine);
      for (let ci = 0; ci < headerCells.length; ci += 1) {
        const label = (headerCells[ci] ?? "").split("\\|").join("|").trim().toLowerCase();
        if (label.length === 0) continue;
        if (!Object.hasOwn(aliasTable, label)) {
          hasUnknownLabel = true;
          continue;
        }
        const canonicalKey = aliasTable[label]!;
        if (seenCanonical.has(canonicalKey)) {
          hasDuplicateCanonical = true;
        } else {
          seenCanonical.add(canonicalKey);
          // splitTrackerCells includes leading empty cell at index 0 for "| ... |" rows.
          strictMap[canonicalKey] = ci + 1;
        }
      }
      activeColmap = recognizedHeader
        ? engineTracker.resolveColumns([logicalHeaderLine(trimmedLine)])
        : (strictMap as ReturnType<typeof engineTracker.resolveColumns>);
      activeHeaderUnmapped =
        !recognizedHeader ||
        hasDuplicateCanonical ||
        hasUnknownLabel ||
        trimmedLine.includes("\\|");
      continue;
    }
    if (
      isDelimiterLine(trimmedLine) &&
      (inUnrelatedTable ||
        activeHeaderCellCount === null ||
        logicalCellCount(line) === activeHeaderCellCount)
    ) {
      continue;
    }
    if (
      (!inTrackerTable || !hasTrackerHeader) &&
      nextIsDelimiter &&
      logicalCellCount(line) === logicalCellCount(nextLine)
    ) {
      inTrackerTable = false;
      inUnrelatedTable = true;
      continue;
    }
    if (inUnrelatedTable) {
      continue;
    }
    const cells = engineTracker.splitTrackerCells(line).map((c) => c.trim());
    const numCell = cells[activeColmap.num ?? 1] ?? "";
    const logicalNum = logicalEscapedNum(line);
    if (!NUMBERED_CELL_RE.test(numCell) && logicalNum === null) {
      if (inTrackerTable) issueCount += 1;
      continue;
    }
    const parsed = engineTracker.parseTrackerRow(line, activeColmap);
    // An escaped-pipe row whose logical number cell is not a valid number is not
    // an application. Count only the number the raw split sees, for duplicates.
    if (
      logicalNum === null &&
      line.includes("\\|") &&
      !(line.includes("\t") && line.split("|").length <= 3)
    ) {
      if (parsed && Number.isSafeInteger(parsed.num) && parsed.num > 0) {
        indentedNums.push(parsed.num);
      }
      if (inTrackerTable) issueCount += 1;
      continue;
    }
    if ((!parsed || !Number.isSafeInteger(parsed.num) || parsed.num <= 0) && logicalNum === null) {
      if (inTrackerTable) issueCount += 1;
      continue;
    }
    // Raw parsing failed or read a shifted cell: recover identity from logical
    // cells and keep the row read-only so it still counts toward duplicates.
    // Any escaped-pipe pipe-table row is read from logical cells, so an escaped
    // pipe never shifts displayed fields or the row alias, even when the numbers agree.
    const recoveredFromLogical =
      logicalNum !== null && (!parsed || parsed.num !== logicalNum || line.includes("\\|"));
    const rowNum = recoveredFromLogical && logicalNum !== null ? logicalNum : parsed!.num;
    // Compare against the active table width: a header's logical cell count, or
    // the highest mapped column for a headerless tracker. A shorter escaped-pipe
    // fragment is not a tracker row, matching the engine's width guard.
    const expectedLogicalWidth = activeHeaderCellCount ?? Math.max(...Object.values(activeColmap));
    if (recoveredFromLogical && logicalCellCount(line) < expectedLogicalWidth) {
      // A short escaped-pipe fragment is not a tracker row.
      if (parsed && Number.isSafeInteger(parsed.num) && parsed.num > 0) {
        indentedNums.push(parsed.num);
      }
      if (inTrackerTable) issueCount += 1;
      continue;
    }
    if (parsed && Number.isSafeInteger(parsed.num) && parsed.num > 0 && parsed.num !== rowNum) {
      // The engine's raw split reads a different number for this row; count it too.
      indentedNums.push(parsed.num);
    }
    const logicalCells = recoveredFromLogical ? splitLogicalCells(line) : [];
    const logicalAt = (key: string): string => {
      const idx = activeColmap[key];
      if (idx === undefined) return "";
      return (logicalCells[idx - 1] ?? "").split("\\|").join("|").trim();
    };
    const field = (key: string, parsedValue: string | undefined): string =>
      recoveredFromLogical ? logicalAt(key) : (parsedValue ?? "");
    const reportRaw = field("report", parsed?.report);
    const pdfRaw = field("pdf", parsed?.pdf);
    const reportLink =
      reportRaw && reportRaw !== "-" && reportRaw !== "\u2014" ? reportRaw.trim() : null;
    emittedLines.add(i);
    rows.push({
      lineIdx: i,
      lineNo: i + 1,
      num: rowNum,
      key: "",
      alias: "",
      duplicateNum: false,
      date: field("date", parsed?.date),
      company: field("company", parsed?.company),
      via: field("via", parsed?.via),
      role: field("role", parsed?.role),
      location: field("location", parsed?.location),
      url: recoveredFromLogical ? cliExtractCellUrl(logicalAt("url")) : (parsed?.url ?? ""),
      scoreText: field("score", parsed?.score),
      statusRaw: field("status", parsed?.status),
      pdfRaw,
      pdfReady: pdfIsReady(pdfRaw),
      reportRaw,
      reportLink,
      notes: field("notes", parsed?.notes),
      colmap: { ...activeColmap },
      uneditableRow:
        recoveredFromLogical ||
        line.includes("\\|") ||
        activeHeaderUnmapped ||
        (activeHeaderCellCount !== null
          ? logicalCellCount(line) !== activeHeaderCellCount
          : logicalCellCount(line) !== Object.keys(activeColmap).length),
    });
  }
  const rowLines = new Set(rows.map((row) => row.lineIdx));
  for (const entry of indentedExtraEntries) {
    // An indented row that was also indexed as a row is already counted once.
    if (!rowLines.has(entry.lineIdx)) indentedNums.push(entry.num);
  }
  const ownNums = new Map<number, Set<number>>();
  for (const row of rows) {
    const set = ownNums.get(row.lineIdx) ?? new Set<number>();
    set.add(row.num);
    ownNums.set(row.lineIdx, set);
  }
  for (const entry of indentedExtraEntries) {
    if (rowLines.has(entry.lineIdx)) ownNums.get(entry.lineIdx)?.add(entry.num);
  }
  for (const [lineIdx, cliNum] of cliNumsByLine) {
    const own = ownNums.get(lineIdx);
    if (own !== undefined) {
      if (!own.has(cliNum)) indentedNums.push(cliNum);
    } else if (!rowLines.has(lineIdx)) {
      // Legacy tab-separated rows the browser never indexes still count.
      const alreadyIndented = indentedExtraEntries.some(
        (entry) => entry.lineIdx === lineIdx && entry.num === cliNum,
      );
      if (!alreadyIndented) indentedNums.push(cliNum);
    }
  }
  assignStableKeys(rows, indentedNums);
  return { colmap: defaultColmap, rows, issueCount };
}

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
  let ledgerReadFailed = false;
  let ledgerTransientError = false;
  let ledgerSource: string | null = null;
  // Each report cell is read once per snapshot and shared by every row using it.
  const reportCache = new Map<string, ReportResult>();

  if (trackerRes.kind === "escaped") {
    issueCount += 1;
    hash.update("tracker:escaped\u0000");
  } else if (!trackerRes.exists) {
    hash.update("tracker:missing\u0000");
  } else {
    const trackerText = readConfinedRegularFile(
      options.dataRoot,
      trackerRes.path,
      MAX_TRACKER_BYTES,
    ).toString("utf8");
    trackerFound = true;
    hash.update("tracker:present\u0000");
    hash.update(trackerText);
    hash.update("\u0000");

    const lines = trackerText.split(/\r?\n/);
    const extracted = extractTrackerTableRows(lines);
    issueCount += extracted.issueCount;

    for (const row of extracted.rows) {
      const canonicalStatus = resolveCanonicalState(row.statusRaw, states);
      const reportNumbers = engineTracker
        .extractTrackerReportNumbers(row.reportRaw, row.notes)
        .filter((n) => Number.isSafeInteger(n) && n > 0);
      let reportFile: string | null = null;
      let reportText: string | null = null;
      let reportReadFailed = false;
      const reportTarget =
        row.reportLink === null
          ? null
          : (engineTracker.firstLinkTarget(row.reportLink) ?? row.reportLink).trim();
      if (row.reportLink !== null) {
        const cacheKey =
          (engineTracker.firstLinkTarget(row.reportRaw) === null ? "bare:" : "link:") +
          (reportTarget ?? row.reportRaw.trim());
        let report = reportCache.get(cacheKey);
        if (report === undefined) {
          report = readConfinedReport(options.dataRoot, row.reportRaw);
          reportCache.set(cacheKey, report);
        }
        if (report !== null && "unreadable" in report) {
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
        key: row.key,
        alias: row.alias,
        num: row.num,
        lineNo: row.lineNo,
        date: row.date,
        company: row.company,
        via: row.via,
        role: row.role,
        location: row.location,
        url: row.url,
        scoreText: row.scoreText,
        score: parseNumericScore(row.scoreText),
        statusRaw: row.statusRaw,
        statusId: canonicalStatus?.id ?? null,
        statusLabel: canonicalStatus?.label ?? null,
        pdfReady: row.pdfReady,
        reportNumbers,
        reportFile,
        reportLink: row.reportLink,
        reportTarget,
        reportText,
        reportReadFailed,
        notes: row.notes,
        duplicateNum: row.duplicateNum,
        hasStatusColumn: row.colmap.status !== undefined,
        hasNotesColumn: row.colmap.notes !== undefined,
        uneditableRow: row.uneditableRow,
      });
    }

    // Sibling status-log.tsv in the folder the tracker path names, as the engine does.
    const ledgerPath = resolveStatusLogPath(trackerRes.path);
    try {
      ledgerSource = realpathSync.native(ledgerPath);
    } catch (sourceErr) {
      // A missing ledger still has a stable location beside the tracker. Any
      // other failure leaves the source unknown, so cached events are not reused.
      ledgerSource = isMissing(sourceErr) ? resolve(ledgerPath) : null;
    }
    // Only genuine transient I/O errors should trigger backoff retries; permanent
    // conditions (escaped link, oversized file, directory/non-regular file, ELOOP)
    // must not spin a retry loop.
    const TRANSIENT_LEDGER_CODES = new Set([
      "EBUSY",
      "EAGAIN",
      "EIO",
      "EACCES",
      "EPERM",
      "EMFILE",
      "ENFILE",
    ]);
    const isTransientLedgerErr = (err: unknown): boolean => {
      const code = errorCode(err);
      return code !== undefined && TRANSIENT_LEDGER_CODES.has(code);
    };

    // Wrap both ledger metadata/confinement probes and the file read in one
    // ledger-specific try/catch so an EIO/EACCES on status-log.tsv never aborts
    // tracker/notes reconciliation.
    let ledgerState: "missing" | "escaped" | "unreadable" | "present" = "missing";
    let ledgerText: string | null = null;
    try {
      const present = isPresent(ledgerPath);
      if (present) {
        if (!isReallyInsideDataRoot(options.dataRoot, ledgerPath)) {
          ledgerState = "escaped";
          // The path may have been retargeted since the earlier lookup, so the
          // earlier source is not trusted. Cached events from it are not reused.
          ledgerSource = null;
          ledgerReadFailed = true;
          issueCount += 1;
        } else {
          try {
            const ledgerDetails = readConfinedRegularFileDetails(
              options.dataRoot,
              ledgerPath,
              MAX_TRACKER_BYTES,
            );
            ledgerText = ledgerDetails.buffer.toString("utf8");
            // Provenance comes from the verified read itself, not an earlier lookup.
            ledgerSource = ledgerDetails.realPath;
            ledgerState = "present";
          } catch (readErr) {
            // A dangling status-log.tsv link is an absent ledger, like the engine.
            if (isMissing(readErr)) {
              ledgerState = "missing";
            } else {
              ledgerState = "unreadable";
              // Re-resolve after the failed read: if the alias was retargeted, the
              // source changes and cached events from the old ledger are not reused.
              try {
                const afterFailure = realpathSync.native(ledgerPath);
                ledgerSource = afterFailure;
              } catch {
                ledgerSource = null;
              }
              ledgerReadFailed = true;
              if (isTransientLedgerErr(readErr)) ledgerTransientError = true;
              issueCount += 1;
            }
          }
        }
      }
    } catch (probeErr) {
      ledgerState = "unreadable";
      // The current ledger source cannot be established after a failed read.
      ledgerSource = null;
      ledgerReadFailed = true;
      if (isTransientLedgerErr(probeErr)) ledgerTransientError = true;
      issueCount += 1;
    }

    // Include the ledger location so switching trackers changes the fingerprint
    // even while the new ledger is unreadable.
    hash.update("ledger-source:" + (ledgerSource ?? "unknown") + "\u0000");
    if (ledgerState === "escaped") {
      hash.update("ledger:escaped\u0000");
    } else if (ledgerState === "unreadable") {
      hash.update("ledger:unreadable\u0000");
    } else if (ledgerState === "present" && ledgerText !== null) {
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
    ledgerReadFailed,
    ledgerTransientError,
    ledgerSource,
    issueCount,
    fingerprint: hash.digest("hex"),
    trackerFound,
  };
}
