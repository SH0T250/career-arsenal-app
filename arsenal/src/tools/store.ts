import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveConfinedTrackerPath } from "../applications/readers.ts";
import type { Database } from "../db/database.ts";
import { buildScansPayload, readAiSortCounts } from "../scans/store.ts";
import type { AiSortCounts, ScansResponse } from "../scans/schema.ts";
import {
  TOOL_IDS,
  type PrefsOpBody,
  type ToolDetail,
  type ToolId,
  type ToolItem,
  type ToolsCounts,
  type ToolsResponse,
  type ToolStatus,
} from "./schema.ts";

export const CACHE_REL_PATH = "data/tools-connectors.json";
export const PREFS_REL_PATH = "data/tools-panel.json";
export const CONNECTOR_REL_PATH = "data/connector-status.json";
export const ALERTS_REL_PATH = "config/alerts.local.json";
export const PRESORT_STATUS_REL_PATH = "data/presort-status.json";

export const REFRESH_MINUTES = 30;
export const STALE_RESULT_MS = 2 * 60 * 60 * 1000;
const HOUR_MS = 3_600_000;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_TRACKER_BYTES = 4 * 1024 * 1024;
const MAX_PORTALS_BYTES = 2 * 1024 * 1024;
const MAX_NOTE_LEN = 200;

const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
const NONBLOCK_FLAG = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REPLACE_RE = /[\u0000-\u001f\u007f]/g;

const LIGHTS = new Set<ToolStatus>(["green", "yellow", "red", "gray"]);

export interface ToolCatalogEntry {
  readonly id: ToolId;
  readonly name: string;
  readonly where: string;
  readonly purpose: string;
  readonly connector: boolean;
}

export const TOOLS_CATALOG: readonly ToolCatalogEntry[] = Object.freeze([
  Object.freeze({
    id: "node",
    name: "Node server",
    where: "This PC",
    purpose: "Runs this local dashboard and answers every page on 127.0.0.1.",
    connector: false,
  }),
  Object.freeze({
    id: "database",
    name: "SQLite workspace",
    where: "This PC",
    purpose: "Stores indexed applications, job leads, interviews, and full-text search.",
    connector: false,
  }),
  Object.freeze({
    id: "tracker",
    name: "Application tracker",
    where: "This PC",
    purpose: "data/applications.md: every application, its status, and notes.",
    connector: false,
  }),
  Object.freeze({
    id: "scan",
    name: "Daily job scan",
    where: "This PC",
    purpose: "Reads job boards and records run history and source health.",
    connector: false,
  }),
  Object.freeze({
    id: "ai-sort",
    name: "AI lead sort",
    where: "This PC",
    purpose:
      "Sorts job postings into Career Track and Off-Target lanes so strong fits surface first.",
    connector: false,
  }),
  Object.freeze({
    id: "targeting",
    name: "Targeting rules",
    where: "This PC",
    purpose: "portals.yml and saved presets that guide job scans and scoring.",
    connector: false,
  }),
  Object.freeze({
    id: "playwright",
    name: "Playwright",
    where: "This PC",
    purpose: "Local browser automation used for end-to-end checks and form workflows.",
    connector: false,
  }),
  Object.freeze({
    id: "alerts",
    name: "Alert channel (ntfy)",
    where: "This PC",
    purpose: "Optional local alert configuration in config/alerts.local.json.",
    connector: false,
  }),
  Object.freeze({
    id: "email-sweep",
    name: "Email sweep",
    where: "Connector",
    purpose: "External mail connector that files replies, rejections, and interview invites.",
    connector: true,
  }),
  Object.freeze({
    id: "calendar",
    name: "Calendar sync",
    where: "Connector",
    purpose: "External calendar connector that keeps interviews and follow-ups in sync.",
    connector: true,
  }),
]);

const CATALOG_BY_ID = new Map<ToolId, ToolCatalogEntry>(
  TOOLS_CATALOG.map((entry) => [entry.id, entry]),
);

export const CONNECTOR_NAMES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "email-sweep": ["email sweep", "gmail", "gmail sweep", "mail"],
  calendar: ["calendar", "calendar sync", "google calendar"],
});

export interface CheckResult {
  status: ToolStatus;
  reason: string;
  checked: string | null;
  details: ToolDetail[];
}

export interface ConnectorItem {
  name: string;
  status: ToolStatus;
  reason: string;
  checked: string | null;
}

export interface ToolPrefRow {
  hidden?: boolean;
  note?: string;
}

export interface ToolsPrefs {
  version: 1;
  rows: Partial<Record<ToolId, ToolPrefRow>>;
}

interface ToolsCache {
  version: 1;
  updated: string | null;
  results: Partial<Record<ToolId, CheckResult>>;
}

export class ToolsStoreError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ToolsStoreError";
    this.status = status;
    this.code = code;
  }
}

function cap(value: unknown, max = 220): string {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    return "";
  }
  return String(value)
    .replace(CONTROL_CHAR_REPLACE_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function formatShortWhen(ms: number): string {
  return new Date(ms).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function parseIsoMs(value: unknown): number {
  if (typeof value !== "string" || !value.trim()) return Number.NaN;
  return Date.parse(value);
}

function toIsoOrNull(value: unknown): string | null {
  const ms = parseIsoMs(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function isWithinRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return true;
}

function hasSymlinkSegment(realRoot: string, targetPath: string): boolean {
  const rel = relative(realRoot, targetPath);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return true;
  }
  const parts = rel.split(sep).filter(Boolean);
  let cur = realRoot;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

type ConfinedReadResult =
  | { kind: "ok"; text: string; mtimeMs: number }
  | { kind: "missing" }
  | { kind: "invalid"; reason: string };

function readConfinedFile(rootDir: string, relPath: string, maxBytes: number): ConfinedReadResult {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(rootDir);
  } catch {
    return { kind: "missing" };
  }

  const candidate = resolve(realRoot, relPath);
  if (!isWithinRoot(realRoot, candidate)) {
    return { kind: "invalid", reason: "Path escapes the workspace root." };
  }
  if (hasSymlinkSegment(realRoot, candidate)) {
    return { kind: "invalid", reason: "Symlinks are not allowed." };
  }

  let lstatBefore;
  try {
    lstatBefore = lstatSync(candidate, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "invalid", reason: "Could not inspect file." };
  }
  if (lstatBefore.isSymbolicLink() || !lstatBefore.isFile()) {
    return { kind: "invalid", reason: "Target is not a regular file." };
  }

  let fd: number | null = null;
  try {
    fd = openSync(candidate, constants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG);
    const fstat = fstatSync(fd, { bigint: true });
    if (!fstat.isFile()) {
      return { kind: "invalid", reason: "Target is not a regular file." };
    }
    if (fstat.dev !== lstatBefore.dev || fstat.ino !== lstatBefore.ino) {
      return { kind: "invalid", reason: "File changed during open." };
    }

    let realCandidate: string;
    try {
      realCandidate = realpathSync.native(candidate);
    } catch {
      return { kind: "invalid", reason: "Could not resolve file path." };
    }
    if (!isWithinRoot(realRoot, realCandidate)) {
      return { kind: "invalid", reason: "Path escapes the workspace root." };
    }
    const statAfter = lstatSync(realCandidate, { bigint: true });
    if (statAfter.isSymbolicLink() || statAfter.dev !== fstat.dev || statAfter.ino !== fstat.ino) {
      return { kind: "invalid", reason: "File changed during verification." };
    }

    if (fstat.size > BigInt(maxBytes)) {
      return { kind: "invalid", reason: "File exceeds maximum allowed size." };
    }

    const expected = Number(fstat.size);
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(4096, expected + 1)));
    for (;;) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        return { kind: "invalid", reason: "File exceeds maximum allowed size." };
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    const text = Buffer.concat(chunks, total)
      .toString("utf8")
      .replace(/^\uFEFF/, "");
    const mtimeMs = Number(fstat.mtimeNs / 1_000_000n);
    return { kind: "ok", text, mtimeMs };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "invalid", reason: "Could not read file." };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function readConfinedJson(rootDir: string, relPath: string): unknown {
  const read = readConfinedFile(rootDir, relPath, MAX_JSON_BYTES);
  if (read.kind !== "ok") return null;
  try {
    return JSON.parse(read.text) as unknown;
  } catch {
    return null;
  }
}

function assertNotInsideEngine(realTarget: string, engineDir?: string): void {
  if (!engineDir) return;
  let realEngine: string;
  try {
    realEngine = realpathSync.native(engineDir);
  } catch {
    realEngine = resolve(engineDir);
  }
  if (isWithinRoot(realEngine, realTarget)) {
    throw new ToolsStoreError(403, "protected_path", "Refusing to write inside the engine folder.");
  }
}

function writeConfinedJsonAtomic(
  dataRoot: string,
  relPath: string,
  payload: unknown,
  engineDir?: string,
): void {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(dataRoot);
  } catch {
    throw new ToolsStoreError(
      500,
      "workspace_unavailable",
      "Workspace directory is not available.",
    );
  }

  const target = resolve(realRoot, relPath);
  if (!isWithinRoot(realRoot, target)) {
    throw new ToolsStoreError(400, "invalid_path", "Target path escapes the workspace root.");
  }
  assertNotInsideEngine(target, engineDir);

  const dir = dirname(target);
  if (hasSymlinkSegment(realRoot, dir)) {
    throw new ToolsStoreError(400, "symlink_refused", "Refusing to write through a symlink.");
  }
  mkdirSync(dir, { recursive: true });

  const realDir = realpathSync.native(dir);
  if (!isWithinRoot(realRoot, realDir)) {
    throw new ToolsStoreError(400, "invalid_path", "Target directory escapes the workspace root.");
  }
  assertNotInsideEngine(realDir, engineDir);

  // Refuse replacing a symlink at the destination path.
  try {
    const existing = lstatSync(target);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new ToolsStoreError(
        400,
        "symlink_refused",
        "Refusing to overwrite a non-regular file.",
      );
    }
  } catch (error) {
    if (error instanceof ToolsStoreError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      throw new ToolsStoreError(500, "write_failed", "Could not verify destination file.");
    }
  }

  const content = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
  const tmpName = `.${relPath.replace(/[\\/]/g, "_")}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = join(realDir, tmpName);

  let fd: number | null = null;
  try {
    fd = openSync(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAG,
      0o600,
    );
    let offset = 0;
    while (offset < content.length) {
      offset += writeSync(fd, content, offset, content.length - offset);
    }
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, target);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    if (error instanceof ToolsStoreError) throw error;
    throw new ToolsStoreError(500, "write_failed", "Could not save tools state.");
  }
}

// ---------------------------------------------------------------- pure mappers

function makeResult(
  status: ToolStatus,
  reason: string,
  checked: string | null,
  details: ToolDetail[] = [],
): CheckResult {
  return {
    status,
    reason: cap(reason, 220),
    checked,
    details: details.slice(0, 50).map((d) => ({
      name: cap(d.name, 80),
      status: cap(d.status, 40),
      why: cap(d.why, 180),
    })),
  };
}

export function mapScanStatus(
  scans: ScansResponse | null,
  nowMs: number,
  checkedIso: string,
): CheckResult {
  const sh = scans?.sourceHealth;
  if (!sh || !sh.asOf) {
    return makeResult("gray", "No scan ledger yet (data/portal-health.tsv).", checkedIso);
  }
  const asOfMs = parseIsoMs(sh.asOf);
  const ageMs = Number.isNaN(asOfMs) ? Number.POSITIVE_INFINITY : nowMs - asOfMs;
  const failing = sh.boards.filter((b) => b.state === "failing");
  const when = Number.isNaN(asOfMs) ? sh.asOf : formatShortWhen(asOfMs);
  const names = failing
    .slice(0, 4)
    .map((b) => b.name.replace(/ \(Firecrawl\)$/, ""))
    .join(", ");
  const text = `${sh.counts.ok} of ${sh.counts.total} boards OK, ${failing.length} failing, ${sh.counts.partial} partly read (latest ledger ${when})`;
  const details: ToolDetail[] = failing.map((b) => ({
    name: b.name,
    status: "failing",
    why: cap(b.lastError, 160),
  }));

  if (ageMs > 36 * HOUR_MS) {
    return makeResult("yellow", `Stale: ${text}.`, checkedIso, details);
  }
  if (failing.length > 10) {
    return makeResult(
      "red",
      names ? `${text}. Failing: ${names}${failing.length > 4 ? " and others" : ""}.` : `${text}.`,
      checkedIso,
      details,
    );
  }
  if (failing.length > 0 || sh.counts.partial > 0) {
    return makeResult(
      "yellow",
      names ? `${text}. Failing: ${names}${failing.length > 4 ? " and others" : ""}.` : `${text}.`,
      checkedIso,
      details,
    );
  }
  return makeResult("green", `${text}.`, checkedIso, details);
}

export function mapAiSortStatus(
  aiSort: AiSortCounts,
  presortRaw: unknown,
  nowMs: number,
  checkedIso: string,
): CheckResult {
  const rec =
    presortRaw && typeof presortRaw === "object" ? (presortRaw as Record<string, unknown>) : null;
  const updatedIso = toIsoOrNull(rec?.updated);
  const updatedMs = updatedIso ? Date.parse(updatedIso) : Number.NaN;
  const sorted = aiSort.careerTrack + aiSort.offTarget;
  const total = sorted + aiSort.unsorted;

  if (total === 0 && !updatedIso) {
    return makeResult("gray", "No active job leads to sort yet.", checkedIso);
  }
  if (sorted === 0 && aiSort.unsorted > 0) {
    return makeResult(
      "yellow",
      `${aiSort.unsorted} active job ${aiSort.unsorted === 1 ? "lead is" : "leads are"} waiting for AI sort.`,
      checkedIso,
    );
  }
  if (!Number.isNaN(updatedMs) && nowMs - updatedMs > 36 * HOUR_MS) {
    return makeResult(
      "yellow",
      `Stale: last AI sort ${formatShortWhen(updatedMs)}. ${aiSort.careerTrack} Career Track, ${aiSort.offTarget} Off-Target, ${aiSort.unsorted} not sorted.`,
      checkedIso,
    );
  }
  if (aiSort.unsorted > 0) {
    return makeResult(
      "yellow",
      `${sorted} sorted (${aiSort.careerTrack} Career Track, ${aiSort.offTarget} Off-Target) and ${aiSort.unsorted} not sorted yet.`,
      checkedIso,
    );
  }
  const whenSuffix = !Number.isNaN(updatedMs) ? ` Last sort ${formatShortWhen(updatedMs)}.` : "";
  return makeResult(
    "green",
    `All ${sorted} active job ${sorted === 1 ? "lead is" : "leads are"} sorted (${aiSort.careerTrack} Career Track, ${aiSort.offTarget} Off-Target).${whenSuffix}`,
    checkedIso,
  );
}

export function mapAlertsStatus(alertsRaw: unknown, checkedIso: string): CheckResult {
  if (!alertsRaw || typeof alertsRaw !== "object" || Array.isArray(alertsRaw)) {
    return makeResult(
      "gray",
      "Optional: no config/alerts.local.json found. Add one when you want phone alerts.",
      checkedIso,
    );
  }
  const rec = alertsRaw as Record<string, unknown>;
  const topic = typeof rec.ntfy_topic === "string" ? rec.ntfy_topic.trim() : "";
  if (!topic) {
    return makeResult("red", "Not set up: no ntfy topic in config/alerts.local.json.", checkedIso);
  }
  const rawServer =
    typeof rec.ntfy_server === "string" && rec.ntfy_server.trim()
      ? rec.ntfy_server.trim()
      : "https://ntfy.sh";
  try {
    const parsed = new URL(rawServer);
    if (parsed.protocol !== "https:") {
      return makeResult("yellow", "Topic is set, but ntfy_server must use https://.", checkedIso);
    }
    // Never expose the topic secret string; only report the server host.
    return makeResult(
      "green",
      `Topic is configured for ${parsed.host}. No test alert was sent.`,
      checkedIso,
    );
  } catch {
    return makeResult("yellow", "Topic is set, but ntfy_server is not a valid URL.", checkedIso);
  }
}

export function mapTrackerStatus(readResult: ConfinedReadResult, checkedIso: string): CheckResult {
  if (readResult.kind === "missing") {
    return makeResult("red", "data/applications.md is missing.", checkedIso);
  }
  if (readResult.kind === "invalid") {
    return makeResult("red", `Tracker could not be read: ${readResult.reason}`, checkedIso);
  }
  const rows = (readResult.text.match(/^\|\s*\d+\s*\|/gm) ?? []).length;
  const when = formatShortWhen(readResult.mtimeMs);
  return makeResult(
    "green",
    `Tracker reads OK: ${rows} ${rows === 1 ? "row" : "rows"}, last saved ${when}.`,
    checkedIso,
  );
}

export function mapTargetingStatus(
  readResult: ConfinedReadResult,
  checkedIso: string,
): CheckResult {
  if (readResult.kind === "missing") {
    return makeResult("yellow", "No portals.yml found in workspace yet.", checkedIso);
  }
  if (readResult.kind === "invalid") {
    return makeResult("red", `portals.yml could not be read: ${readResult.reason}`, checkedIso);
  }
  const lineCount = readResult.text.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  if (lineCount === 0) {
    return makeResult("yellow", "portals.yml is empty.", checkedIso);
  }
  const when = formatShortWhen(readResult.mtimeMs);
  return makeResult(
    "green",
    `portals.yml reads OK (${lineCount} non-empty ${lineCount === 1 ? "line" : "lines"}, updated ${when}).`,
    checkedIso,
  );
}

export function mapPlaywrightStatus(pkgRaw: unknown, checkedIso: string): CheckResult {
  if (!pkgRaw || typeof pkgRaw !== "object" || Array.isArray(pkgRaw)) {
    return makeResult("yellow", "Playwright package is not installed in node_modules.", checkedIso);
  }
  const rec = pkgRaw as Record<string, unknown>;
  const version = typeof rec.version === "string" ? cap(rec.version, 40) : "";
  return makeResult(
    "green",
    version ? `Playwright v${version} is installed locally.` : "Playwright is installed locally.",
    checkedIso,
  );
}

// ---------------------------------------------------------------- connector file & prefs

export function readConnectorItems(raw: unknown): ConnectorItem[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.items)) return [];
  const out: ConnectorItem[] = [];
  for (const item of rec.items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.name !== "string" || !obj.name.trim()) continue;
    const rawStatus = typeof obj.status === "string" ? (obj.status as ToolStatus) : "gray";
    const status: ToolStatus = LIGHTS.has(rawStatus) ? rawStatus : "gray";
    out.push({
      name: cap(obj.name, 60),
      status,
      reason: cap(obj.reason, 220),
      checked: toIsoOrNull(obj.checked),
    });
  }
  return out;
}

export function connectorFor(
  toolId: ToolId,
  items: readonly ConnectorItem[],
): ConnectorItem | null {
  const names = CONNECTOR_NAMES[toolId] ?? [];
  return items.find((item) => names.includes(item.name.toLowerCase())) ?? null;
}

export function cleanPrefs(raw: unknown): ToolsPrefs {
  const rows: Partial<Record<ToolId, ToolPrefRow>> = {};
  const rec =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const src =
    rec?.rows && typeof rec.rows === "object" && !Array.isArray(rec.rows)
      ? (rec.rows as Record<string, unknown>)
      : {};
  for (const id of TOOL_IDS) {
    const val = src[id];
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const obj = val as Record<string, unknown>;
    const entry: ToolPrefRow = {};
    if (obj.hidden === true) entry.hidden = true;
    if (typeof obj.note === "string") {
      const cleaned = cap(obj.note, MAX_NOTE_LEN);
      if (cleaned) entry.note = cleaned;
    }
    if (entry.hidden || entry.note) rows[id] = entry;
  }
  return { version: 1, rows };
}

export function applyPrefsOp(
  saved: unknown,
  op: PrefsOpBody,
): { ok: true; prefs: ToolsPrefs; label: string } | { ok: false; error: string } {
  const cur = cleanPrefs(saved);
  const meta = CATALOG_BY_ID.get(op.id);
  if (!meta) return { ok: false, error: "That tool is not in the list." };
  const row: ToolPrefRow = { ...(cur.rows[meta.id] ?? {}) };
  let label: string;
  if (op.op === "hide") {
    row.hidden = true;
    label = `Hid the ${meta.name} row in Tools and connectors.`;
  } else if (op.op === "show") {
    delete row.hidden;
    label = `Showed the ${meta.name} row in Tools and connectors.`;
  } else {
    const cleaned = cap(op.note, MAX_NOTE_LEN + 1);
    if (cleaned.length > MAX_NOTE_LEN) {
      return { ok: false, error: `Keep the note under ${MAX_NOTE_LEN} characters.` };
    }
    if (cleaned) row.note = cleaned;
    else delete row.note;
    label = cleaned ? `Saved note on ${meta.name}.` : `Cleared note on ${meta.name}.`;
  }
  const rows: Partial<Record<ToolId, ToolPrefRow>> = { ...cur.rows };
  if (row.hidden || row.note) rows[meta.id] = row;
  else delete rows[meta.id];
  return { ok: true, prefs: { version: 1, rows }, label };
}

function cleanCache(raw: unknown): ToolsCache {
  const results: Partial<Record<ToolId, CheckResult>> = {};
  const rec =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const src =
    rec?.results && typeof rec.results === "object" && !Array.isArray(rec.results)
      ? (rec.results as Record<string, unknown>)
      : {};
  for (const id of TOOL_IDS) {
    const val = src[id];
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const obj = val as Record<string, unknown>;
    const status =
      typeof obj.status === "string" && LIGHTS.has(obj.status as ToolStatus)
        ? (obj.status as ToolStatus)
        : "gray";
    const reason = cap(obj.reason, 220);
    const checked = toIsoOrNull(obj.checked);
    const rawDetails = Array.isArray(obj.details) ? obj.details : [];
    const details: ToolDetail[] = [];
    for (const d of rawDetails) {
      if (!d || typeof d !== "object" || Array.isArray(d)) continue;
      const dObj = d as Record<string, unknown>;
      if (typeof dObj.name !== "string" || !dObj.name.trim()) continue;
      details.push({
        name: cap(dObj.name, 80),
        status: cap(dObj.status, 40),
        why: cap(dObj.why, 180),
      });
    }
    results[id] = { status, reason, checked, details: details.slice(0, 50) };
  }
  return {
    version: 1,
    updated: toIsoOrNull(rec?.updated),
    results,
  };
}

// ---------------------------------------------------------------- store

export interface ToolsStoreOptions {
  dataRoot: string;
  repoRoot: string;
  engineDir?: string;
  db: Database;
  now?: () => number;
}

export interface ToolsStore {
  view(): ToolsResponse;
  recheck(target: "all" | ToolId): ToolsResponse;
  updatePrefs(op: PrefsOpBody): { label: string; data: ToolsResponse };
  isRunning(): boolean;
}

export function createToolsStore(options: ToolsStoreOptions): ToolsStore {
  const nowFn = options.now ?? (() => Date.now());
  let running = false;
  const runningIds = new Set<ToolId>();

  function runSingleCheck(id: ToolId, nowMs: number, checkedIso: string): CheckResult {
    switch (id) {
      case "node":
        return makeResult("green", `Running on Node ${process.version} on 127.0.0.1.`, checkedIso);
      case "database": {
        if (!options.db.isOpen) {
          return makeResult("red", "SQLite workspace database is closed.", checkedIso);
        }
        try {
          const appsRow = options.db.prepare("SELECT COUNT(*) AS count FROM applications").get() as
            { count?: number } | undefined;
          const leadsRow = options.db.prepare("SELECT COUNT(*) AS count FROM job_leads").get() as
            { count?: number } | undefined;
          const apps = Number(appsRow?.count ?? 0);
          const leads = Number(leadsRow?.count ?? 0);
          return makeResult(
            "green",
            `SQLite index is open and ready (${apps} ${apps === 1 ? "application" : "applications"}, ${leads} job ${leads === 1 ? "lead" : "leads"}).`,
            checkedIso,
          );
        } catch {
          return makeResult("red", "SQLite workspace query failed.", checkedIso);
        }
      }
      case "tracker": {
        const resolved = resolveConfinedTrackerPath({
          dataRoot: options.dataRoot,
          engineDir: options.engineDir ?? join(options.repoRoot, "engine"),
        });
        if (resolved.kind !== "ok") {
          return makeResult(
            "red",
            "Application tracker path is outside the workspace.",
            checkedIso,
          );
        }
        if (!resolved.exists) {
          return makeResult("red", "data/applications.md is missing.", checkedIso);
        }
        const rel = relative(resolve(options.dataRoot), resolved.path);
        const read = readConfinedFile(options.dataRoot, rel, MAX_TRACKER_BYTES);
        return mapTrackerStatus(read, checkedIso);
      }
      case "scan": {
        const scans = buildScansPayload(options.db, options.dataRoot, {
          now: nowMs,
        });
        return mapScanStatus(scans, nowMs, checkedIso);
      }
      case "ai-sort": {
        const counts = readAiSortCounts(options.db);
        const presortRaw = readConfinedJson(options.dataRoot, PRESORT_STATUS_REL_PATH);
        return mapAiSortStatus(counts, presortRaw, nowMs, checkedIso);
      }
      case "targeting": {
        const read = readConfinedFile(options.dataRoot, "portals.yml", MAX_PORTALS_BYTES);
        return mapTargetingStatus(read, checkedIso);
      }
      case "playwright": {
        const pkg =
          readConfinedJson(options.repoRoot, "node_modules/@playwright/test/package.json") ??
          readConfinedJson(options.repoRoot, "node_modules/playwright/package.json");
        return mapPlaywrightStatus(pkg, checkedIso);
      }
      case "alerts": {
        const cfg = readConfinedJson(options.dataRoot, ALERTS_REL_PATH);
        return mapAlertsStatus(cfg, checkedIso);
      }
      case "email-sweep":
      case "calendar": {
        // Connectors are read from data/connector-status.json in buildView().
        return makeResult("gray", "Reads status from data/connector-status.json.", checkedIso);
      }
    }
  }

  function buildView(cacheOverride?: ToolsCache): ToolsResponse {
    const nowMs = nowFn();
    const checkedIso = new Date(nowMs).toISOString();
    const cache = cacheOverride ?? cleanCache(readConfinedJson(options.dataRoot, CACHE_REL_PATH));
    const prefs = cleanPrefs(readConfinedJson(options.dataRoot, PREFS_REL_PATH));
    const connRaw = readConfinedJson(options.dataRoot, CONNECTOR_REL_PATH);
    const connItems = readConnectorItems(connRaw);
    const connUpdated =
      connRaw && typeof connRaw === "object" && !Array.isArray(connRaw)
        ? toIsoOrNull((connRaw as Record<string, unknown>).updated)
        : null;

    let effectiveUpdated = cache.updated;

    const tools: ToolItem[] = TOOLS_CATALOG.map((meta) => {
      const pref = prefs.rows[meta.id] ?? {};
      let result: CheckResult | null = cache.results[meta.id] ?? null;
      let source: "check" | "connector-status.json" = "check";

      if (meta.connector) {
        source = "connector-status.json";
        const found = connectorFor(meta.id, connItems);
        result = found
          ? makeResult(
              found.status,
              found.reason ||
                (found.status === "gray"
                  ? "Not checked yet by connector."
                  : "Status reported by connector."),
              found.checked,
            )
          : makeResult(
              "gray",
              "Not connected yet. External connectors write status to data/connector-status.json.",
              null,
            );
      } else if (!result) {
        // Compute fresh read-only local check without mutating disk on GET.
        result = runSingleCheck(meta.id, nowMs, checkedIso);
        if (!effectiveUpdated) effectiveUpdated = checkedIso;
      }

      let status = result.status;
      let reason = result.reason || "Not checked yet.";
      const checked = result.checked;
      const checkedMs = checked ? Date.parse(checked) : Number.NaN;
      const isStale =
        !meta.connector &&
        !Number.isNaN(checkedMs) &&
        nowMs - checkedMs > STALE_RESULT_MS &&
        !runningIds.has(meta.id);
      if (isStale && status === "green") {
        status = "yellow";
        reason = cap(`Stale check: ${reason}`, 220);
      }

      return {
        id: meta.id,
        name: meta.name,
        purpose: meta.purpose,
        where: meta.where,
        connector: meta.connector,
        source,
        status,
        reason,
        checked,
        details: result.details,
        hidden: pref.hidden === true,
        note: pref.note ?? "",
        checking: runningIds.has(meta.id),
      };
    });

    const counts: ToolsCounts = { green: 0, yellow: 0, red: 0, gray: 0 };
    for (const item of tools) {
      if (!item.hidden) counts[item.status] += 1;
    }

    return {
      updated: effectiveUpdated,
      nextRefreshMinutes: REFRESH_MINUTES,
      running,
      connectorUpdated: connUpdated,
      counts,
      tools,
    };
  }

  function view(): ToolsResponse {
    return buildView();
  }

  function recheck(target: "all" | ToolId): ToolsResponse {
    if (running) {
      throw new ToolsStoreError(
        409,
        "check_in_progress",
        "A check is already running. Give it a few seconds.",
      );
    }
    running = true;
    const nowMs = nowFn();
    const checkedIso = new Date(nowMs).toISOString();
    const targets: ToolId[] =
      target === "all" ? TOOLS_CATALOG.filter((t) => !t.connector).map((t) => t.id) : [target];

    for (const id of targets) runningIds.add(id);
    try {
      const existing = cleanCache(readConfinedJson(options.dataRoot, CACHE_REL_PATH));
      const results: Partial<Record<ToolId, CheckResult>> = { ...existing.results };
      let wroteLocal = false;

      for (const id of targets) {
        const meta = CATALOG_BY_ID.get(id);
        if (!meta || meta.connector) continue;
        results[id] = runSingleCheck(id, nowMs, checkedIso);
        wroteLocal = true;
      }

      const nextCache: ToolsCache = {
        version: 1,
        updated: wroteLocal ? checkedIso : existing.updated,
        results,
      };
      if (wroteLocal) {
        writeConfinedJsonAtomic(options.dataRoot, CACHE_REL_PATH, nextCache, options.engineDir);
      }
      return buildView(nextCache);
    } finally {
      for (const id of targets) runningIds.delete(id);
      running = false;
    }
  }

  function updatePrefs(op: PrefsOpBody): { label: string; data: ToolsResponse } {
    const saved = readConfinedJson(options.dataRoot, PREFS_REL_PATH);
    const applied = applyPrefsOp(saved, op);
    if (!applied.ok) {
      throw new ToolsStoreError(400, "invalid_pref", applied.error);
    }
    writeConfinedJsonAtomic(options.dataRoot, PREFS_REL_PATH, applied.prefs, options.engineDir);
    return {
      label: applied.label,
      data: buildView(),
    };
  }

  return {
    view,
    recheck,
    updatePrefs,
    isRunning: () => running,
  };
}
