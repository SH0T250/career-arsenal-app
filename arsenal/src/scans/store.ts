import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import type { Database } from "../db/database.ts";
import type {
  AiSortCounts,
  BoardKind,
  BoardRowState,
  JobBoardRow,
  ScanRun,
  ScansResponse,
  SourceHealthBasis,
  SourceHealthBoard,
  SourceHealthNote,
  SourceHealthState,
  SourceHealthSummary,
} from "./schema.ts";

const DAY_MS = 86_400_000;
const RETIRED_AFTER_DAYS = 14;
const MAX_SCAN_RUNS_BYTES = 4 * 1024 * 1024;
const MAX_PORTAL_HEALTH_BYTES = 8 * 1024 * 1024;
const MAX_LOG_TAIL_BYTES = 600 * 1024;
const MAX_NOTES_BYTES = 512 * 1024;
const MAX_PORTALS_BYTES = 2 * 1024 * 1024;
const MAX_HANDOFF_BYTES = 256 * 1024;
const MAX_TSV_HEADER_BYTES = 4096;
const MAX_URL_LEN = 2048;
const MAX_LOG_LINES = 20;
const MAX_LOG_LINE_LEN = 500;
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
const NONBLOCK_FLAG = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;

const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ZONED_ISO_TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_TEST_RE = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REPLACE_RE = /[\u0000-\u001f\u007f]/g;

export interface LedgerEntry {
  at: string;
  name: string;
  status: string;
}

export interface ParsedRunLog {
  date: string | null;
  errors: Record<string, string>;
  partial: Record<string, string>;
  tailLines: string[];
}

export interface SourceHealthOverride {
  name: string;
  status: SourceHealthState;
  error: string;
  since: string;
  lastGood: string;
  approx: boolean;
  untrustedThrough: string;
  source: string;
}

export interface SourceHealthNotes {
  updated: string;
  overrides: SourceHealthOverride[];
  notes: SourceHealthNote[];
}

export interface PortalBoardEntry {
  name: string;
  kind: BoardKind;
  provider: string;
  url: string;
  notes: string;
  enabled: boolean;
  method: string;
}

const STATE_BY_LEDGER = new Map<string, SourceHealthState>([
  ["reachable", "ok"],
  ["empty", "ok"],
  ["partial", "partial"],
]);

const WHY_BY_LEDGER = new Map<string, string>([
  ["slug_gone", "Board not found (moved, removed, or slug changed)"],
  ["auth", "Access refused (HTTP 401 or 403)"],
  ["network", "Network error"],
  ["server", "Server error"],
  ["rate_limit", "Rate limited by the board"],
  ["unverified_zero", "Zero postings with no successful HTTP response"],
  ["unknown", "No usable answer"],
  ["empty", "Answered with zero postings"],
  ["partial", "Only partly read (rate limit or page cap)"],
]);

function cap(value: unknown, max: number): string {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    return "";
  }
  return String(value)
    .replace(CONTROL_CHAR_REPLACE_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "string" && typeof value !== "number") return 0;
  if (typeof value === "string" && value.trim() === "") return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  const t = Math.trunc(n);
  return Number.isSafeInteger(t) ? t : 0;
}

export function isValidCalendarDate(dateStr: string): boolean {
  const m = CALENDAR_DATE_RE.exec(dateStr);
  if (!m?.[1] || !m[2] || !m[3]) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function parseZonedIsoTimestamp(ts: string): number {
  const m = ZONED_ISO_TS_RE.exec(ts);
  if (!m?.[1] || !m[2] || !m[3] || !m[4] || !m[5] || !m[6] || !m[7]) return Number.NaN;
  const datePart = `${m[1]}-${m[2]}-${m[3]}`;
  if (!isValidCalendarDate(datePart)) return Number.NaN;
  const hr = Number(m[4]);
  const min = Number(m[5]);
  const sec = Number(m[6]);
  if (hr > 23 || min > 59 || sec > 59) return Number.NaN;
  if (m[7] !== "Z") {
    const offHr = Number(m[7].slice(1, 3));
    const offMin = Number(m[7].slice(4, 6));
    if (offHr > 23 || offMin > 59) return Number.NaN;
  }
  return Date.parse(ts);
}

function parseUntrustedThrough(raw: string): {
  valid: boolean;
  normalized: string;
  cutoffMs: number;
} {
  if (!raw) return { valid: true, normalized: "", cutoffMs: Number.NaN };
  if (isValidCalendarDate(raw)) {
    const endOfDay = `${raw}T23:59:59.999Z`;
    return { valid: true, normalized: raw, cutoffMs: Date.parse(endOfDay) };
  }
  const ms = parseZonedIsoTimestamp(raw);
  if (!Number.isNaN(ms)) {
    return { valid: true, normalized: cap(raw, 64), cutoffMs: ms };
  }
  return { valid: false, normalized: "", cutoffMs: Number.NaN };
}

function stateOfLedgerStatus(status: string): SourceHealthState {
  return STATE_BY_LEDGER.get(status) ?? "failing";
}

function isHealthyLedgerStatus(status: string): boolean {
  return status === "reachable" || status === "empty";
}

export function safeHttpsUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LEN) return "";
  if (CONTROL_CHAR_TEST_RE.test(trimmed)) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return "";
    if (parsed.href.length > MAX_URL_LEN) return "";
    return parsed.href;
  } catch {
    return "";
  }
}

function isUnderRoot(realRoot: string, child: string): boolean {
  const rel = relative(realRoot, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

function verifyNoSymlinkPath(realRoot: string, relParts: readonly string[]): string | null {
  let current = realRoot;
  for (let i = 0; i < relParts.length; i++) {
    const part = relParts[i];
    if (!part || part === "." || part === ".." || part.includes("/") || part.includes("\\")) {
      return null;
    }
    current = join(current, part);
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) return null;
      if (i < relParts.length - 1 && !st.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  return isUnderRoot(realRoot, current) ? current : null;
}

/**
 * Verify every path segment below realRoot is not a symlink, open with
 * O_NOFOLLOW | O_NONBLOCK, then re-verify realpath confinement and descriptor
 * identity so a swapped parent directory or FIFO cannot escape or stall.
 */
function openConfinedFile(dataRoot: string, relParts: readonly string[]): number | null {
  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(dataRoot));
  } catch {
    return null;
  }

  const current = verifyNoSymlinkPath(realRoot, relParts);
  if (!current) return null;

  let fd: number;
  try {
    fd = openSync(current, constants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG);
  } catch {
    return null;
  }

  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) {
      closeSync(fd);
      return null;
    }
    const rechecked = verifyNoSymlinkPath(realRoot, relParts);
    if (!rechecked) {
      closeSync(fd);
      return null;
    }
    const realParent = realpathSync(dirname(rechecked));
    const realTarget = realpathSync(rechecked);
    if (!isUnderRoot(realRoot, realParent) || !isUnderRoot(realRoot, realTarget)) {
      closeSync(fd);
      return null;
    }
    const expected = lstatSync(realTarget);
    if (!expected.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino) {
      closeSync(fd);
      return null;
    }
    return fd;
  } catch {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error on cleanup.
    }
    return null;
  }
}

function readConfinedText(
  dataRoot: string,
  relParts: readonly string[],
  maxBytes: number,
): string | null {
  const fd = openConfinedFile(dataRoot, relParts);
  if (fd === null) return null;
  try {
    const stat = fstatSync(fd);
    if (stat.size > maxBytes) return null;
    const chunks: Buffer[] = [];
    const bufSize = Math.min(Math.max(stat.size, 1), 64 * 1024);
    const buf = Buffer.allocUnsafe(bufSize);
    let total = 0;
    for (;;) {
      const remaining = maxBytes - total + 1;
      const toRead = Math.min(buf.length, remaining);
      const n = readSync(fd, buf, 0, toRead, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error on cleanup.
    }
  }
}

function readTailFromFd(fd: number, size: number, maxTailBytes: number): string {
  if (size <= 0) return "";
  const len = Math.min(size, maxTailBytes);
  const offset = size - len;
  const readStart = offset > 0 ? offset - 1 : 0;
  const readLen = size - readStart;
  const buf = Buffer.allocUnsafe(readLen);
  let readTotal = 0;
  while (readTotal < readLen) {
    const n = readSync(fd, buf, readTotal, readLen - readTotal, readStart + readTotal);
    if (n === 0) break;
    readTotal += n;
  }
  if (offset === 0) {
    return buf.subarray(0, readTotal).toString("utf8");
  }
  const precededByNewline = readTotal > 0 && buf[0] === 0x0a;
  let text = buf.subarray(1, readTotal).toString("utf8");
  if (!precededByNewline) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline < 0) return "";
    text = text.slice(firstNewline + 1);
  }
  return text;
}

function readConfinedTail(
  dataRoot: string,
  relParts: readonly string[],
  maxTailBytes: number,
): string {
  const fd = openConfinedFile(dataRoot, relParts);
  if (fd === null) return "";
  try {
    const stat = fstatSync(fd);
    return readTailFromFd(fd, stat.size, maxTailBytes);
  } catch {
    return "";
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error on cleanup.
    }
  }
}

/**
 * Reads a TSV ledger in full when within maxBytes. If an append-only ledger
 * exceeds maxBytes, preserves the header line plus the bounded recent tail so
 * the workspace never looks empty.
 */
function readConfinedTsv(
  dataRoot: string,
  relParts: readonly string[],
  maxBytes: number,
  includeHeader: boolean,
): string {
  const fd = openConfinedFile(dataRoot, relParts);
  if (fd === null) return "";
  try {
    const stat = fstatSync(fd);
    if (stat.size <= 0) return "";
    if (stat.size <= maxBytes) {
      const chunks: Buffer[] = [];
      const buf = Buffer.allocUnsafe(Math.min(stat.size, 64 * 1024));
      let total = 0;
      for (;;) {
        const remaining = maxBytes - total + 1;
        const n = readSync(fd, buf, 0, Math.min(buf.length, remaining), null);
        if (n === 0) break;
        total += n;
        if (total > maxBytes) break;
        chunks.push(Buffer.from(buf.subarray(0, n)));
      }
      if (total <= maxBytes) {
        return Buffer.concat(chunks, total).toString("utf8");
      }
    }

    const currentSize = fstatSync(fd).size;
    const tail = readTailFromFd(fd, currentSize, maxBytes);
    if (!includeHeader) return tail;

    const headerBuf = Buffer.allocUnsafe(Math.min(stat.size, MAX_TSV_HEADER_BYTES));
    const headerBytes = readSync(fd, headerBuf, 0, headerBuf.length, 0);
    const headerChunk = headerBuf.subarray(0, headerBytes).toString("utf8");
    const nl = headerChunk.indexOf("\n");
    const headerLine = (nl >= 0 ? headerChunk.slice(0, nl) : headerChunk).replace(/\r$/, "");
    if (!headerLine) return "";
    return `${headerLine}\n${tail}`;
  } catch {
    return "";
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error on cleanup.
    }
  }
}

export function parseScanRuns(text: string): ScanRun[] {
  const lines = String(text || "")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  if (lines.length < 2) return [];
  const headers = (lines[0] ?? "").split("\t").map((h) => h.trim());
  const indexOf = (name: string): number => headers.indexOf(name);

  const idxTs = indexOf("timestamp");
  const idxFound = indexOf("found");
  const idxStatus = indexOf("status");
  if (idxTs < 0 || idxFound < 0) return [];

  const idxCompanies = indexOf("companies");
  const idxBoards = indexOf("boards");
  const idxTitle = indexOf("filtered_title");
  const idxLoc = indexOf("filtered_location");
  const idxDupes = indexOf("dupes");
  const idxNew = indexOf("new_added");
  const idxErrors = indexOf("errors");

  const parsed: { run: ScanRun; ms: number; order: number }[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = (lines[i] ?? "").split("\t");
    // Match engine/stats.mjs: reject both torn rows and wider drifted rows.
    if (cols.length !== headers.length) continue;
    const ts = cap(cols[idxTs], 64);
    const ms = parseZonedIsoTimestamp(ts);
    if (!ts || Number.isNaN(ms)) continue;
    const status = idxStatus >= 0 ? cap(cols[idxStatus], 40) : "completed";
    if (!status) continue;
    parsed.push({
      ms,
      order: i,
      run: {
        timestamp: ts,
        status,
        companies: idxCompanies >= 0 ? nonNegInt(cols[idxCompanies]) : 0,
        boards: idxBoards >= 0 ? nonNegInt(cols[idxBoards]) : 0,
        found: nonNegInt(cols[idxFound]),
        filteredTitle: idxTitle >= 0 ? nonNegInt(cols[idxTitle]) : 0,
        filteredLocation: idxLoc >= 0 ? nonNegInt(cols[idxLoc]) : 0,
        dupes: idxDupes >= 0 ? nonNegInt(cols[idxDupes]) : 0,
        newAdded: idxNew >= 0 ? nonNegInt(cols[idxNew]) : 0,
        errors: idxErrors >= 0 ? nonNegInt(cols[idxErrors]) : 0,
      },
    });
  }
  parsed.sort((a, b) => a.ms - b.ms || a.order - b.order);
  return parsed.map((item) => item.run);
}

export function parsePortalHealthLedger(text: string): LedgerEntry[] {
  const out: LedgerEntry[] = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cols = line.split("\t");
    const at = cap(cols[0], 64);
    const name = cap(cols[1], 160);
    const status = cap(cols[2], 60);
    if (!at || !name || !status || Number.isNaN(parseZonedIsoTimestamp(at))) {
      continue;
    }
    out.push({ at, name, status });
  }
  return out;
}

function parseLogHeaderDate(boundedLine: string): string | null {
  const headerMatch = /^===== [A-Za-z]{1,12} (\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(boundedLine);
  if (!headerMatch?.[1] || !headerMatch[2] || !headerMatch[3]) return null;
  const candidate = `${headerMatch[3]}-${headerMatch[1].padStart(2, "0")}-${headerMatch[2].padStart(2, "0")}`;
  return isValidCalendarDate(candidate) ? candidate : null;
}

export function parseRunLog(text: string): ParsedRunLog {
  const rawLines = String(text || "").split(/\r?\n/);
  const boundedLines = rawLines.map((l) => l.slice(0, MAX_LOG_LINE_LEN));
  const nonEmpty = boundedLines
    .map((l) => l.replace(CONTROL_CHAR_REPLACE_RE, " ").trimEnd())
    .filter((l) => l.trim().length > 0);
  const tailLines = nonEmpty.slice(-MAX_LOG_LINES).map((l) => l.slice(0, MAX_LOG_LINE_LEN));

  let start = -1;
  let runDate: string | null = null;
  for (let i = 0; i < boundedLines.length; i++) {
    const line = boundedLines[i] ?? "";
    if (line.startsWith("===== ")) {
      const candidate = parseLogHeaderDate(line);
      if (candidate) {
        start = i;
        runDate = candidate;
      } else {
        start = -1;
        runDate = null;
      }
    }
  }

  const errors: Record<string, string> = Object.create(null) as Record<string, string>;
  const partial: Record<string, string> = Object.create(null) as Record<string, string>;
  const run: ParsedRunLog = { date: runDate, errors, partial, tailLines };
  if (start < 0) return run;

  for (const line of boundedLines.slice(start)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const first = trimmed[0];
    if (first === "✗" || first === "x" || first === "X") {
      const rest = trimmed.slice(1);
      if (!rest || !/^[ \t]/.test(rest)) continue;
      const body = rest.trimStart();
      const colonIdx = body.indexOf(":");
      if (colonIdx > 0) {
        const key = cap(body.slice(0, colonIdx), 160);
        const val = cap(body.slice(colonIdx + 1), 200);
        if (key && val) run.errors[key] = val;
      }
      continue;
    }
    if (first === "•" || first === "*") {
      const rest = trimmed.slice(1);
      if (!rest || !/^[ \t]/.test(rest)) continue;
      const body = rest.trim();
      if (!body.endsWith(")")) continue;
      const openIdx = body.lastIndexOf(" (");
      if (openIdx > 0) {
        const key = cap(body.slice(0, openIdx), 160);
        const val = cap(body.slice(openIdx + 2, -1), 120);
        if (key && val) run.partial[key] = val;
      }
    }
  }

  return run;
}

const VALID_OVERRIDE_STATES = new Set<SourceHealthState>(["failing", "partial", "ok"]);

export function cleanSourceHealthNotes(raw: unknown): SourceHealthNotes {
  const out: SourceHealthNotes = { updated: "", overrides: [], notes: [] };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  out.updated = cap(obj["updated"], 40);

  if (Array.isArray(obj["overrides"])) {
    for (const item of obj["overrides"].slice(0, 60)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const o = item as Record<string, unknown>;
      const name = cap(o["name"], 160);
      const status = typeof o["status"] === "string" ? o["status"] : "";
      if (!name || !VALID_OVERRIDE_STATES.has(status as SourceHealthState)) continue;

      const rawSince = typeof o["since"] === "string" ? o["since"].trim() : "";
      const rawLastGood = typeof o["lastGood"] === "string" ? o["lastGood"].trim() : "";
      const hasUntrusted =
        o["untrustedThrough"] !== undefined &&
        o["untrustedThrough"] !== null &&
        o["untrustedThrough"] !== "";
      const rawUntrusted =
        typeof o["untrustedThrough"] === "string" ? o["untrustedThrough"].trim() : "";
      if (hasUntrusted && !rawUntrusted) continue;
      const untrusted = parseUntrustedThrough(rawUntrusted);
      if (hasUntrusted && !untrusted.valid) continue;

      const sincePrefix = rawSince.slice(0, 10);
      const lastGoodPrefix = rawLastGood.slice(0, 10);
      out.overrides.push({
        name,
        status: status as SourceHealthState,
        error: cap(o["error"], 200),
        since: isValidCalendarDate(sincePrefix) ? sincePrefix : "",
        lastGood: isValidCalendarDate(lastGoodPrefix) ? lastGoodPrefix : "",
        approx: o["approx"] === true,
        untrustedThrough: untrusted.normalized,
        source: cap(o["source"], 160),
      });
    }
  }

  if (Array.isArray(obj["notes"])) {
    for (const item of obj["notes"].slice(0, 20)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const n = item as Record<string, unknown>;
      const text = cap(n["text"], 320);
      if (!text) continue;
      out.notes.push({ text, source: cap(n["source"], 160) });
    }
  }

  return out;
}

function indexLogMap(map: Record<string, string>): Map<string, string> {
  const indexed = new Map<string, string>();
  for (const [k, v] of Object.entries(map)) {
    if (v) indexed.set(k.toLowerCase(), v);
  }
  return indexed;
}

function logMatchesLastRun(logDate: string | null, lastMs: number): boolean {
  if (!logDate || !isValidCalendarDate(logDate)) return false;
  const logStart = Date.parse(`${logDate}T00:00:00.000Z`);
  if (Number.isNaN(logStart)) return false;
  // Cover any timezone offset (-12h to +14h) around the log's calendar day without bleeding into adjacent days.
  return lastMs >= logStart - 14 * 3_600_000 && lastMs <= logStart + DAY_MS + 14 * 3_600_000;
}

export function buildSourceHealth(
  options: {
    ledger?: readonly LedgerEntry[];
    runLog?: Pick<ParsedRunLog, "date" | "errors" | "partial">;
    notes?: SourceHealthNotes;
    now?: number;
  } = {},
): SourceHealthSummary | null {
  const ledger = options.ledger ?? [];
  const runLog = options.runLog ?? { date: null, errors: {}, partial: {} };
  const notes = options.notes ?? cleanSourceHealthNotes(null);

  if (ledger.length === 0 && notes.notes.length === 0) return null;

  let asOf: string | null = null;
  let asOfMs = Number.NEGATIVE_INFINITY;
  const byBoard = new Map<
    string,
    { displayName: string; rows: { entry: LedgerEntry; ms: number; order: number }[] }
  >();

  for (let i = 0; i < ledger.length; i++) {
    const row = ledger[i];
    if (!row) continue;
    const ms = parseZonedIsoTimestamp(row.at);
    if (Number.isNaN(ms)) continue;
    if (ms > asOfMs) {
      asOfMs = ms;
      asOf = row.at;
    }
    const key = row.name.toLowerCase();
    const bucket = byBoard.get(key);
    if (bucket) {
      bucket.rows.push({ entry: row, ms, order: i });
    } else {
      byBoard.set(key, { displayName: row.name, rows: [{ entry: row, ms, order: i }] });
    }
  }

  const logErrorsByLower = indexLogMap(runLog.errors);
  const logPartialByLower = indexLogMap(runLog.partial);

  const boards: SourceHealthBoard[] = [];
  for (const [, bucket] of byBoard) {
    bucket.rows.sort((a, b) => a.ms - b.ms || a.order - b.order);

    // Dedupe multiple rows for the same board within the same run timestamp (keep latest row).
    const deduped: { entry: LedgerEntry; ms: number }[] = [];
    for (const item of bucket.rows) {
      const prev = deduped[deduped.length - 1];
      if (prev && prev.ms === item.ms) {
        deduped[deduped.length - 1] = { entry: item.entry, ms: item.ms };
      } else {
        deduped.push({ entry: item.entry, ms: item.ms });
      }
    }

    const lastItem = deduped[deduped.length - 1];
    if (!lastItem) continue;
    const last = lastItem.entry;
    const name = last.name;

    // Retire relative to newest ledger timestamp (asOfMs) so a paused scanner
    // never erases the last known failing boards.
    if (Number.isFinite(asOfMs) && asOfMs - lastItem.ms > RETIRED_AFTER_DAYS * DAY_MS) continue;

    const latestState = stateOfLedgerStatus(last.status);

    // Match engine/scan.mjs: failing streak resets on ok/partial; partial streak resets on any non-partial.
    let streak = 0;
    if (latestState === "failing") {
      while (streak < deduped.length) {
        const entry = deduped[deduped.length - 1 - streak]?.entry;
        if (!entry || stateOfLedgerStatus(entry.status) !== "failing") break;
        streak++;
      }
    } else if (latestState === "partial") {
      while (streak < deduped.length) {
        const entry = deduped[deduped.length - 1 - streak]?.entry;
        if (!entry || stateOfLedgerStatus(entry.status) !== "partial") break;
        streak++;
      }
    }

    let good: LedgerEntry | undefined;
    for (let i = deduped.length - 1; i >= 0; i--) {
      const entry = deduped[i]?.entry;
      if (entry && isHealthyLedgerStatus(entry.status)) {
        good = entry;
        break;
      }
    }

    let state: SourceHealthState = latestState;
    let lastError = "";
    let basis: SourceHealthBasis = "ledger";
    let source = "";
    let since: string | null =
      streak > 0 ? (deduped[deduped.length - streak]?.entry.at ?? null) : null;
    let sinceFloor = streak > 0 && streak === deduped.length;
    let lastGood: string | null = good ? good.at : null;
    let lastGoodApprox = false;
    let runsInARow = streak;

    const logMatches = logMatchesLastRun(runLog.date, lastItem.ms);
    const nameLower = name.toLowerCase();
    const logErr = logMatches ? (logErrorsByLower.get(nameLower) ?? "") : "";
    const logPart = logMatches ? (logPartialByLower.get(nameLower) ?? "") : "";
    if (state === "ok") {
      since = null;
      sinceFloor = false;
      runsInARow = 0;
    } else if (logErr) {
      lastError = logErr;
      basis = "ledger + scan log";
    } else if (last.status === "partial" && logPart) {
      lastError = `${WHY_BY_LEDGER.get("partial") ?? "Only partly read"}: ${logPart}`;
      basis = "ledger + scan log";
    } else {
      lastError = WHY_BY_LEDGER.get(last.status) ?? "";
    }

    const override = notes.overrides.find((item) => item.name.toLowerCase() === name.toLowerCase());
    const overrideCutoff = override ? parseUntrustedThrough(override.untrustedThrough) : null;
    if (
      override &&
      overrideCutoff?.valid &&
      (!override.untrustedThrough || lastItem.ms <= overrideCutoff.cutoffMs)
    ) {
      state = override.status;
      lastError = override.error || lastError;
      basis = "note";
      source = override.source;
      if (override.since) {
        since = override.since;
        sinceFloor = false;
        runsInARow = Math.max(runsInARow, 1);
      }
      if (override.lastGood) {
        lastGood = override.lastGood;
      }
      lastGoodApprox = override.approx;
      if (override.status === "ok") {
        since = null;
        sinceFloor = false;
        runsInARow = 0;
        lastError = "";
      }
    }

    boards.push({
      name,
      state,
      ledgerStatus: last.status,
      checkedAt: last.at,
      lastGood,
      lastGoodApprox,
      lastError: cap(lastError, 300),
      since,
      runsInARow,
      basis,
      source,
      sinceFloor,
    });
  }

  const rank: Record<SourceHealthState, number> = { failing: 0, partial: 1, ok: 2 };
  boards.sort(
    (a, b) =>
      rank[a.state] - rank[b.state] ||
      (a.since ?? "9").localeCompare(b.since ?? "9") ||
      a.name.localeCompare(b.name),
  );

  const counts = { failing: 0, partial: 0, ok: 0, total: boards.length };
  for (const board of boards) {
    counts[board.state]++;
  }

  return {
    asOf,
    logDate: runLog.date,
    counts,
    boards,
    notes: notes.notes,
    notesUpdated: notes.updated,
  };
}

function readBoardList(rawList: unknown, kind: BoardKind, seen: Set<string>): PortalBoardEntry[] {
  if (!Array.isArray(rawList)) return [];
  const out: PortalBoardEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = cap(obj["name"], 160);
    if (!name) continue;
    const key = `${kind}:${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const enabled = obj["enabled"] !== false;
    const method = cap(obj["scan_method"] ?? obj["method"] ?? obj["type"], 40).toLowerCase();
    const provider = cap(obj["provider"] ?? obj["ats"], 80);
    const url = safeHttpsUrl(obj["careers_url"] ?? obj["url"]);
    const notes = cap(obj["notes"], 400);
    out.push({ name, kind, provider, url, notes, enabled, method });
  }
  return out;
}

export function parsePortalsBoards(yamlText: string): PortalBoardEntry[] {
  if (!yamlText.trim()) return [];
  let parsed: unknown;
  try {
    parsed = parseYaml(yamlText);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const doc = parsed as Record<string, unknown>;
  const seen = new Set<string>();
  return [
    ...readBoardList(doc["companies"], "company", seen),
    ...readBoardList(doc["tracked_companies"], "company", seen),
    ...readBoardList(doc["boards"], "board", seen),
    ...readBoardList(doc["job_boards"], "board", seen),
  ];
}

export function buildJobBoards(
  portals: readonly PortalBoardEntry[],
  ledger: readonly LedgerEntry[],
): JobBoardRow[] {
  const latestByLower = new Map<string, { entry: LedgerEntry; ms: number }>();
  for (const entry of ledger) {
    const ms = parseZonedIsoTimestamp(entry.at);
    if (Number.isNaN(ms)) continue;
    const lower = entry.name.toLowerCase();
    const existing = latestByLower.get(lower);
    if (!existing || ms >= existing.ms) {
      latestByLower.set(lower, { entry, ms });
    }
  }

  const rows: JobBoardRow[] = portals.map((portal) => {
    const hit = latestByLower.get(portal.name.toLowerCase())?.entry ?? null;
    let state: BoardRowState;
    if (!portal.enabled) state = "off";
    else if (hit) state = isHealthyLedgerStatus(hit.status) ? "ok" : "bad";
    else if (portal.method === "websearch") state = "search";
    else state = "new";

    return {
      name: portal.name,
      kind: portal.kind,
      provider: portal.provider,
      url: portal.url,
      notes: portal.notes,
      enabled: portal.enabled,
      method: portal.method,
      state,
      lastStatus: hit ? hit.status : null,
      checkedAt: hit ? hit.at : null,
    };
  });

  const rank: Record<BoardRowState, number> = { bad: 0, new: 1, ok: 2, search: 3, off: 4 };
  rows.sort((a, b) => rank[a.state] - rank[b.state] || a.name.localeCompare(b.name));
  return rows;
}

interface LaneCountRow {
  lane: string;
  count: number;
}

export function readAiSortCounts(db: Database): AiSortCounts {
  const rows = db
    .prepare(
      `SELECT lane, COUNT(*) AS count
       FROM job_leads
       WHERE kind = 'posting' AND status != 'dismissed'
       GROUP BY lane`,
    )
    .all() as unknown as LaneCountRow[];

  let careerTrack = 0;
  let offTarget = 0;
  let unsorted = 0;
  for (const row of rows) {
    const n = nonNegInt(row.count);
    if (row.lane === "career_track") careerTrack = n;
    else if (row.lane === "off_target") offTarget = n;
    else if (row.lane === "unsorted") unsorted = n;
  }

  return {
    careerTrack,
    offTarget,
    unsorted,
    total: careerTrack + offTarget + unsorted,
  };
}

function readSchedule(dataRoot: string): string | null {
  const raw = readConfinedText(dataRoot, ["data", "handoff.json"], MAX_HANDOFF_BYTES);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const sched = cap((parsed as Record<string, unknown>)["scanSchedule"], 80);
    return sched || null;
  } catch {
    return null;
  }
}

/**
 * Reads the source-health inputs (portal ledger, scheduled scan log tail, and
 * notes) with the confined Scans readers, which keep the bounded recent tail of
 * large append-only files. Shared by the Scans page and the Tools page.
 */
export function readSourceHealthInputs(dataRoot: string): {
  ledgerText: string;
  logText: string;
  notesRaw: unknown;
} {
  const ledgerText = readConfinedTsv(
    dataRoot,
    ["data", "portal-health.tsv"],
    MAX_PORTAL_HEALTH_BYTES,
    false,
  );
  const logText = readConfinedTail(dataRoot, ["data", "scheduled-scan.log"], MAX_LOG_TAIL_BYTES);
  const notesRawText = readConfinedText(
    dataRoot,
    ["data", "source-health-notes.json"],
    MAX_NOTES_BYTES,
  );

  let notesRaw: unknown = null;
  if (notesRawText) {
    try {
      notesRaw = JSON.parse(notesRawText);
    } catch {
      notesRaw = null;
    }
  }
  return { ledgerText, logText, notesRaw };
}

export function buildScansPayload(
  db: Database,
  dataRoot: string,
  options: { now?: number } = {},
): ScansResponse {
  const now = options.now ?? Date.now();
  const runsText = readConfinedTsv(dataRoot, ["data", "scan-runs.tsv"], MAX_SCAN_RUNS_BYTES, true);
  const { ledgerText, logText, notesRaw } = readSourceHealthInputs(dataRoot);
  const portalsText = readConfinedText(dataRoot, ["portals.yml"], MAX_PORTALS_BYTES) ?? "";

  const runs = parseScanRuns(runsText);
  const ledger = parsePortalHealthLedger(ledgerText);
  const runLog = parseRunLog(logText);
  const notes = cleanSourceHealthNotes(notesRaw);
  const portals = parsePortalsBoards(portalsText);

  return {
    schedule: readSchedule(dataRoot),
    runs,
    sourceHealth: buildSourceHealth({ ledger, runLog, notes, now }),
    boards: buildJobBoards(portals, ledger),
    scanLog: runLog.tailLines,
    aiSort: readAiSortCounts(db),
  };
}

export function readLatestScanTimestamp(dataRoot: string): string | null {
  const runsText = readConfinedTsv(dataRoot, ["data", "scan-runs.tsv"], MAX_SCAN_RUNS_BYTES, true);
  const runs = parseScanRuns(runsText);
  if (runs.length === 0) return null;
  let bestTs: string | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    const ts = run.timestamp.trim();
    if (!ts) continue;
    const ms = parseZonedIsoTimestamp(ts);
    if (Number.isFinite(ms)) {
      if (ms > bestMs) {
        bestMs = ms;
        bestTs = ts;
      }
    } else if (bestTs === null) {
      bestTs = ts;
    }
  }
  return bestTs;
}

/**
 * Latest scan run (timestamp and status) from data/scan-runs.tsv, read through
 * the same confined, size-bounded reader the Scans page uses. Returns null when
 * the log is missing or has no valid runs.
 */
export function readLatestScanRun(
  dataRoot: string,
): { timestamp: string; status: string; latestRowInvalid: boolean } | null {
  const runsText = readConfinedTsv(dataRoot, ["data", "scan-runs.tsv"], MAX_SCAN_RUNS_BYTES, true);
  const runs = parseScanRuns(runsText);
  const last = runs.at(-1);
  const latestRowInvalid = lastScanRowIsInvalid(runsText);
  if (!last && !latestRowInvalid) return null;
  if (!last) return { timestamp: "", status: "", latestRowInvalid: true };
  return { timestamp: last.timestamp, status: last.status, latestRowInvalid };
}

/**
 * True when the last non-empty data row of the scan log cannot be parsed as a
 * run. parseScanRuns drops those rows, so the Overview uses this to warn
 * instead of showing an older run as the latest.
 */
function lastScanRowIsInvalid(text: string): boolean {
  const lines = String(text || "")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  if (lines.length < 2) return false;
  const headers = (lines[0] ?? "").split("\t").map((h) => h.trim());
  const idxTs = headers.indexOf("timestamp");
  const idxFound = headers.indexOf("found");
  if (idxTs < 0 || idxFound < 0) return true;
  const cols = (lines[lines.length - 1] ?? "").split("\t");
  if (cols.length !== headers.length) return true;
  const ts = cap(cols[idxTs], 64);
  if (!ts || Number.isNaN(parseZonedIsoTimestamp(ts))) return true;
  const idxStatus = headers.indexOf("status");
  if (idxStatus >= 0 && !cap(cols[idxStatus], 40)) return true;
  return false;
}
