import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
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
const MAX_URL_LEN = 2048;
const MAX_LOG_LINES = 20;
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T/;
const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g;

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

const STATE_BY_LEDGER: Readonly<Record<string, SourceHealthState>> = {
  reachable: "ok",
  partial: "partial",
  empty: "partial",
};

const WHY_BY_LEDGER: Readonly<Record<string, string>> = {
  slug_gone: "Board not found (moved, removed, or slug changed)",
  auth: "Access refused (HTTP 401 or 403)",
  network: "Network error",
  server: "Server error",
  unknown: "No usable answer",
  empty: "Answered with zero postings",
  partial: "Only partly read (rate limit or page cap)",
};

function cap(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(CONTROL_CHAR_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function nonNegInt(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.trunc(n);
}

function stateOfLedgerStatus(status: string): SourceHealthState {
  return STATE_BY_LEDGER[status] ?? "failing";
}

export function safeHttpsUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LEN) return "";
  if (CONTROL_CHAR_RE.test(trimmed)) return "";
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.href : "";
  } catch {
    return "";
  }
}

function isUnderRoot(realRoot: string, child: string): boolean {
  const rel = relative(realRoot, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

/**
 * Verify every path segment below realRoot is not a symlink, then open with
 * O_NOFOLLOW and confirm the opened descriptor matches the expected path.
 */
function openConfinedFile(dataRoot: string, relParts: readonly string[]): number | null {
  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(dataRoot));
  } catch {
    return null;
  }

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

  if (!isUnderRoot(realRoot, current)) return null;

  let fd: number;
  try {
    fd = openSync(current, constants.O_RDONLY | NOFOLLOW_FLAG);
  } catch {
    return null;
  }

  try {
    const expected = lstatSync(current);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino) {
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
    const buf = Buffer.allocUnsafe(Math.min(Math.max(stat.size, 1), 64 * 1024));
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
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

function readConfinedTail(
  dataRoot: string,
  relParts: readonly string[],
  maxTailBytes: number,
): string {
  const fd = openConfinedFile(dataRoot, relParts);
  if (fd === null) return "";
  try {
    const stat = fstatSync(fd);
    if (stat.size <= 0) return "";
    const len = Math.min(stat.size, maxTailBytes);
    const offset = stat.size - len;
    const buf = Buffer.allocUnsafe(len);
    let readTotal = 0;
    while (readTotal < len) {
      const n = readSync(fd, buf, readTotal, len - readTotal, offset + readTotal);
      if (n === 0) break;
      readTotal += n;
    }
    let text = buf.subarray(0, readTotal).toString("utf8");
    if (offset > 0) {
      const firstNewline = text.indexOf("\n");
      if (firstNewline >= 0) text = text.slice(firstNewline + 1);
    }
    return text;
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
  const idxStatus = indexOf("status");
  if (idxTs < 0 || idxStatus < 0) return [];

  const idxCompanies = indexOf("companies");
  const idxBoards = indexOf("boards");
  const idxFound = indexOf("found");
  const idxTitle = indexOf("filtered_title");
  const idxLoc = indexOf("filtered_location");
  const idxDupes = indexOf("dupes");
  const idxNew = indexOf("new_added");
  const idxErrors = indexOf("errors");

  const runs: ScanRun[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = (lines[i] ?? "").split("\t");
    const ts = cap(cols[idxTs], 64);
    const status = cap(cols[idxStatus], 40);
    if (!ts || !status || !ISO_TIMESTAMP_RE.test(ts) || Number.isNaN(Date.parse(ts))) continue;
    runs.push({
      timestamp: ts,
      status,
      companies: idxCompanies >= 0 ? nonNegInt(cols[idxCompanies]) : 0,
      boards: idxBoards >= 0 ? nonNegInt(cols[idxBoards]) : 0,
      found: idxFound >= 0 ? nonNegInt(cols[idxFound]) : 0,
      filteredTitle: idxTitle >= 0 ? nonNegInt(cols[idxTitle]) : 0,
      filteredLocation: idxLoc >= 0 ? nonNegInt(cols[idxLoc]) : 0,
      dupes: idxDupes >= 0 ? nonNegInt(cols[idxDupes]) : 0,
      newAdded: idxNew >= 0 ? nonNegInt(cols[idxNew]) : 0,
      errors: idxErrors >= 0 ? nonNegInt(cols[idxErrors]) : 0,
    });
  }
  return runs;
}

export function parsePortalHealthLedger(text: string): LedgerEntry[] {
  const out: LedgerEntry[] = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cols = line.split("\t");
    const at = cap(cols[0], 64);
    const name = cap(cols[1], 160);
    const status = cap(cols[2], 60);
    if (!at || !name || !status || !ISO_TIMESTAMP_RE.test(at) || Number.isNaN(Date.parse(at))) {
      continue;
    }
    out.push({ at, name, status });
  }
  return out;
}

export function parseRunLog(text: string): ParsedRunLog {
  const rawLines = String(text || "").split(/\r?\n/);
  const nonEmpty = rawLines
    .map((l) => l.replace(CONTROL_CHAR_RE, " ").trimEnd())
    .filter((l) => l.trim().length > 0);
  const tailLines = nonEmpty.slice(-MAX_LOG_LINES).map((l) => l.slice(0, 500));

  let start = -1;
  for (let i = 0; i < rawLines.length; i++) {
    if (/^===== \w+ \d+\/\d+\/\d+/.test(rawLines[i] ?? "")) {
      start = i;
    }
  }

  const run: ParsedRunLog = { date: null, errors: {}, partial: {}, tailLines };
  if (start < 0) return run;

  const headerMatch = /^===== \w+ (\d+)\/(\d+)\/(\d+)/.exec(rawLines[start] ?? "");
  if (headerMatch?.[1] && headerMatch[2] && headerMatch[3]) {
    run.date = `${headerMatch[3]}-${headerMatch[1].padStart(2, "0")}-${headerMatch[2].padStart(2, "0")}`;
  }

  for (const line of rawLines.slice(start)) {
    const errMatch = /^\s*[✗xX]\s+(.+?):\s+(.+)$/.exec(line);
    if (errMatch?.[1] && errMatch[2]) {
      const key = cap(errMatch[1], 160);
      if (key) run.errors[key] = cap(errMatch[2], 200);
      continue;
    }
    const partialMatch = /^\s*[•*]\s+(.+?)\s+\((.+)\)\s*$/.exec(line);
    if (partialMatch?.[1] && partialMatch[2]) {
      const key = cap(partialMatch[1], 160);
      if (key) run.partial[key] = cap(partialMatch[2], 120);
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
      const rawUntrusted =
        typeof o["untrustedThrough"] === "string" ? o["untrustedThrough"].trim() : "";
      out.overrides.push({
        name,
        status: status as SourceHealthState,
        error: cap(o["error"], 200),
        since: ISO_DATE_PREFIX_RE.test(rawSince) ? rawSince.slice(0, 10) : "",
        lastGood: ISO_DATE_PREFIX_RE.test(rawLastGood) ? rawLastGood.slice(0, 10) : "",
        approx: o["approx"] === true,
        untrustedThrough:
          rawUntrusted && !Number.isNaN(Date.parse(rawUntrusted)) ? cap(rawUntrusted, 64) : "",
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
  const now = options.now ?? Date.now();

  if (ledger.length === 0 && notes.notes.length === 0) return null;

  const byBoard = new Map<string, LedgerEntry[]>();
  for (const row of ledger) {
    const list = byBoard.get(row.name);
    if (list) list.push(row);
    else byBoard.set(row.name, [row]);
  }

  const boards: SourceHealthBoard[] = [];
  for (const [name, rows] of byBoard) {
    rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const last = rows[rows.length - 1];
    if (!last) continue;
    if (now - Date.parse(last.at) > RETIRED_AFTER_DAYS * DAY_MS) continue;

    let streak = 0;
    while (streak < rows.length) {
      const entry = rows[rows.length - 1 - streak];
      if (!entry || stateOfLedgerStatus(entry.status) === "ok") break;
      streak++;
    }

    let good: LedgerEntry | undefined;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i]?.status === "reachable") {
        good = rows[i];
        break;
      }
    }

    let state: SourceHealthState = stateOfLedgerStatus(last.status);
    let lastError = "";
    let basis: SourceHealthBasis = "ledger";
    let source = "";
    let since: string | null =
      streak > 0 ? (rows[rows.length - streak]?.at.slice(0, 10) ?? null) : null;
    let sinceFloor = streak > 0 && streak === rows.length;
    let lastGood: string | null = good ? good.at : null;
    let lastGoodApprox = false;
    let runsInARow = streak;

    if (state === "ok") {
      since = null;
    } else if (runLog.errors[name]) {
      lastError = runLog.errors[name] ?? "";
      basis = "ledger + scan log";
    } else if (last.status === "partial" && runLog.partial[name]) {
      lastError = `${WHY_BY_LEDGER["partial"]}: ${runLog.partial[name]}`;
      basis = "ledger + scan log";
    } else {
      lastError = WHY_BY_LEDGER[last.status] ?? "";
    }

    const override = notes.overrides.find((item) => item.name.toLowerCase() === name.toLowerCase());
    if (
      override &&
      (!override.untrustedThrough || Date.parse(last.at) <= Date.parse(override.untrustedThrough))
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

  let asOf: string | null = null;
  for (const row of ledger) {
    if (asOf === null || row.at > asOf) asOf = row.at;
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

function readBoardList(rawList: unknown, kind: BoardKind): PortalBoardEntry[] {
  if (!Array.isArray(rawList)) return [];
  const out: PortalBoardEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = cap(obj["name"], 160);
    if (!name) continue;
    const enabled = obj["enabled"] !== false;
    const method = cap(obj["method"] ?? obj["type"], 40).toLowerCase();
    const provider = cap(obj["provider"] ?? obj["ats"] ?? obj["api"], 80);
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
  return [
    ...readBoardList(doc["companies"], "company"),
    ...readBoardList(doc["tracked_companies"], "company"),
    ...readBoardList(doc["boards"], "board"),
    ...readBoardList(doc["job_boards"], "board"),
  ];
}

export function buildJobBoards(
  portals: readonly PortalBoardEntry[],
  ledger: readonly LedgerEntry[],
): JobBoardRow[] {
  const latestByName = new Map<string, LedgerEntry>();
  const latestByLower = new Map<string, LedgerEntry>();
  for (const entry of ledger) {
    const existing = latestByName.get(entry.name);
    if (!existing || entry.at >= existing.at) {
      latestByName.set(entry.name, entry);
    }
    const lower = entry.name.toLowerCase();
    const existingLower = latestByLower.get(lower);
    if (!existingLower || entry.at >= existingLower.at) {
      latestByLower.set(lower, entry);
    }
  }

  const rows: JobBoardRow[] = portals.map((portal) => {
    const hit =
      latestByName.get(portal.name) ?? latestByLower.get(portal.name.toLowerCase()) ?? null;
    let state: BoardRowState;
    if (!portal.enabled) state = "off";
    else if (portal.method === "websearch") state = "search";
    else if (!hit) state = "new";
    else if (hit.status === "reachable") state = "ok";
    else state = "bad";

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

export function buildScansPayload(
  db: Database,
  dataRoot: string,
  options: { now?: number } = {},
): ScansResponse {
  const now = options.now ?? Date.now();
  const runsText = readConfinedText(dataRoot, ["data", "scan-runs.tsv"], MAX_SCAN_RUNS_BYTES) ?? "";
  const ledgerText =
    readConfinedText(dataRoot, ["data", "portal-health.tsv"], MAX_PORTAL_HEALTH_BYTES) ?? "";
  const logText = readConfinedTail(dataRoot, ["data", "scheduled-scan.log"], MAX_LOG_TAIL_BYTES);
  const notesRawText = readConfinedText(
    dataRoot,
    ["data", "source-health-notes.json"],
    MAX_NOTES_BYTES,
  );
  const portalsText = readConfinedText(dataRoot, ["portals.yml"], MAX_PORTALS_BYTES) ?? "";

  let notesRaw: unknown = null;
  if (notesRawText) {
    try {
      notesRaw = JSON.parse(notesRawText);
    } catch {
      notesRaw = null;
    }
  }

  const runs = parseScanRuns(runsText);
  const ledger = parsePortalHealthLedger(ledgerText);
  const runLog = parseRunLog(logText);
  const notes = cleanSourceHealthNotes(notesRaw);
  const sourceHealth = buildSourceHealth({ ledger, runLog, notes, now });
  const portals = parsePortalsBoards(portalsText);
  const boards = buildJobBoards(portals, ledger);
  const aiSort = readAiSortCounts(db);
  const schedule = readSchedule(dataRoot);

  return {
    schedule,
    runs,
    sourceHealth,
    boards,
    scanLog: runLog.tailLines,
    aiSort,
  };
}
