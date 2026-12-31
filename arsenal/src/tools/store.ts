import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isMap, parseAllDocuments } from "yaml";
import {
  extractTrackerTableRows,
  readConfinedRegularFileDetails,
  resolveConfinedTrackerPath,
} from "../applications/readers.ts";
import { engineTracker } from "../applications/engine.ts";
import type { Database } from "../db/database.ts";
import {
  buildSourceHealth,
  cleanSourceHealthNotes,
  readSourceHealthInputs,
  parsePortalHealthLedger,
  parseRunLog,
  readAiSortCounts,
} from "../scans/store.ts";
import type { AiSortCounts, ScansResponse } from "../scans/schema.ts";
import {
  TOOL_IDS,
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
const RETRY_DELAYS_MS = [15, 35, 75, 150] as const;
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REPLACE_RE = /[\u0000-\u001f\u007f]/g;
// Matches plain headers and JSON-style keys. The value is a quoted span (the
// closing quote is optional so truncated values are fully redacted), a scheme
// followed by its credential, a Digest parameter list, or one bare token.
const AUTH_VALUE =
  "(?:(?:\"(?:\\\\.|[^\"\\\\])*\"?|'(?:\\\\.|[^'\\\\])*'?|\\x60[^\\x60]*\\x60?)|(?:(?:bearer|basic|token)\\s+)?(?:(?:\"(?:\\\\.|[^\"\\\\])*\"?|'(?:\\\\.|[^'\\\\])*'?|\\x60[^\\x60]*\\x60?)|digest\\s.*|[^\\s,;}\"']+))";
const AUTH_SCHEME_RE = new RegExp(
  String.raw`(["']?\b(?:authorization|proxy-authorization)\b["']?\s*[:=]\s*)` + AUTH_VALUE,
  "gi",
);
const BEARER_RE = /\b(bearer)\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_LIKE_RE =
  /\b(?:sk|pk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|fc|pplx|or)[-_][A-Za-z0-9_-]{8,}/gi;
const SECRET_FIELD_RE =
  /(["']?\b(?:api[_-]?key|token|secret|password|passwd|pwd)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\x60[^\x60]*\x60?|[^\s,;}"']{4,})/gi;

const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;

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
    purpose: "Local browser automation package for end-to-end checks and form workflows.",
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
    name: "Email Sweep",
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

/** Redact accidental credential-like strings before returning or caching diagnostics. */
const MAX_SANITIZE_INPUT = 16 * 1024;

function normalizeDiagnostic(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    return "";
  }
  // Bound very long inputs, but do not truncate before redaction so a quoted
  // secret is never cut into a partial unredacted fragment.
  return String(value)
    .slice(0, MAX_SANITIZE_INPUT)
    .replace(CONTROL_CHAR_REPLACE_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizeDiagnostic(value: unknown, max = 220): string {
  return normalizeDiagnostic(value)
    .replace(/https?:\/\/[^@\s/]+@/gi, "https://[redacted]@")
    .replace(AUTH_SCHEME_RE, "$1[redacted]")
    .replace(BEARER_RE, "$1 [redacted]")
    .replace(SECRET_FIELD_RE, "$1[redacted]")
    .replace(SECRET_LIKE_RE, "[redacted]")
    .replace(JWT_RE, "[redacted]")
    .replace(AWS_KEY_RE, "[redacted]")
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

  try {
    const details = readConfinedRegularFileDetails(realRoot, candidate, maxBytes);
    // Re-verify the original pathname has no symlink segments after open.
    if (hasSymlinkSegment(realRoot, candidate)) {
      return { kind: "invalid", reason: "Symlinks are not allowed." };
    }
    const statAfter = lstatSync(candidate, { bigint: true });
    if (statAfter.isSymbolicLink() || !statAfter.isFile()) {
      return { kind: "invalid", reason: "File changed during read." };
    }
    if (
      statAfter.ino !== 0n &&
      details.ino !== 0n &&
      (statAfter.dev !== details.dev || statAfter.ino !== details.ino)
    ) {
      return { kind: "invalid", reason: "File changed during read." };
    }
    const text = details.buffer.toString("utf8").replace(/^\uFEFF/, "");
    const mtimeMs = Number(statAfter.mtimeNs / 1_000_000n);
    return { kind: "ok", text, mtimeMs };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (code === "EFBIG") return { kind: "invalid", reason: "File exceeds maximum allowed size." };
    return { kind: "invalid", reason: "Could not read file safely." };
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

function isInsideEngine(realTarget: string, engineDir: string): boolean {
  let realEngine: string;
  try {
    realEngine = realpathSync.native(engineDir);
  } catch {
    realEngine = resolve(engineDir);
  }
  return isWithinRoot(realEngine, realTarget);
}

function assertNotInsideEngine(realTarget: string, engineDir: string): void {
  if (isInsideEngine(realTarget, engineDir)) {
    throw new ToolsStoreError(403, "protected_path", "Refusing to write inside the engine folder.");
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

async function retryTransientFs<T>(fn: () => T): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return fn();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? "";
      const delay = RETRY_DELAYS_MS[attempt];
      if (!TRANSIENT_FS_CODES.has(code) || delay === undefined) {
        throw error;
      }
      await sleep(delay);
    }
  }
}

async function writeConfinedJsonAtomic(
  dataRoot: string,
  relPath: string,
  payload: unknown,
  engineDir: string,
): Promise<void> {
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
  if (!isWithinRoot(realRoot, realDir) || hasSymlinkSegment(realRoot, dir)) {
    throw new ToolsStoreError(400, "invalid_path", "Target directory escapes the workspace root.");
  }
  assertNotInsideEngine(realDir, engineDir);
  const dirStatBefore = lstatSync(realDir, { bigint: true });
  if (dirStatBefore.isSymbolicLink() || !dirStatBefore.isDirectory()) {
    throw new ToolsStoreError(400, "symlink_refused", "Target directory is not a regular folder.");
  }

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
  let committed = false;
  let tmpCreated = false;
  type FileIdentity = {
    dev: bigint;
    ino: bigint;
    birthtimeNs: bigint;
    size: bigint;
  };
  const identityOf = (st: {
    dev: bigint;
    ino: bigint;
    birthtimeNs: bigint;
    size: bigint;
  }): FileIdentity => ({
    dev: st.dev,
    ino: st.ino,
    birthtimeNs: st.birthtimeNs,
    size: st.size,
  });
  const sameIdentity = (a: FileIdentity, b: FileIdentity): boolean => {
    if (a.ino !== 0n && b.ino !== 0n) return a.dev === b.dev && a.ino === b.ino;
    // Some filesystems report inode 0; fall back to creation time and size.
    return a.dev === b.dev && a.birthtimeNs === b.birthtimeNs && a.size === b.size;
  };
  const sameFolderIdentity = (a: FileIdentity, b: FileIdentity): boolean => {
    if (a.ino !== 0n && b.ino !== 0n) return a.dev === b.dev && a.ino === b.ino;
    // Folder size changes when entries are added, so compare creation time only.
    return a.dev === b.dev && a.birthtimeNs === b.birthtimeNs;
  };
  let tmpIdentity: FileIdentity | null = null;
  const tmpStillOwned = (): boolean => {
    if (!tmpCreated || tmpIdentity === null) return false;
    try {
      const st = lstatSync(tmpPath, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile()) return false;
      return sameIdentity(tmpIdentity, identityOf(st));
    } catch {
      return false;
    }
  };
  const parentStillVerified = (): boolean => {
    try {
      const st = lstatSync(dir, { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory() || hasSymlinkSegment(realRoot, dir)) {
        return false;
      }
      if (!sameFolderIdentity(identityOf(dirStatBefore), identityOf(st))) {
        return false;
      }
      const realNow = realpathSync.native(dir);
      return realNow === realDir && isWithinRoot(realRoot, realNow);
    } catch {
      return false;
    }
  };
  try {
    fd = openSync(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAG,
      0o600,
    );
    tmpCreated = true;
    const tmpStat = fstatSync(fd, { bigint: true });
    if (!tmpStat.isFile()) {
      throw new ToolsStoreError(500, "write_failed", "Temporary file is not a regular file.");
    }
    let offset = 0;
    while (offset < content.length) {
      offset += writeSync(fd, content, offset, content.length - offset);
    }
    // Record identity after writing so size-based fallbacks see the final size.
    tmpIdentity = identityOf(fstatSync(fd, { bigint: true }));
    closeSync(fd);
    fd = null;

    // Re-verify parent folder, temporary file, and destination before every rename
    // attempt, because a Windows retry can run after the directory changed.
    const verifyBeforeRename = (): void => {
      if (!parentStillVerified()) {
        throw new ToolsStoreError(
          400,
          "symlink_refused",
          "Target directory changed before commit.",
        );
      }
      assertNotInsideEngine(realDir, engineDir);
      if (!tmpStillOwned()) {
        throw new ToolsStoreError(400, "symlink_refused", "Temporary file changed before commit.");
      }
      try {
        const destStat = lstatSync(target);
        if (destStat.isSymbolicLink() || !destStat.isFile()) {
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
    };

    await retryTransientFs(() => {
      verifyBeforeRename();
      renameSync(tmpPath, target);
    });
    committed = true;
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    // Only remove the temp file this writer created, while the parent folder is
    // still the verified one and the path still names that same file.
    if (!committed && parentStillVerified() && tmpStillOwned()) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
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
    reason: sanitizeDiagnostic(reason, 220),
    checked,
    details: details.slice(0, 50).map((d) => ({
      name: sanitizeDiagnostic(d.name, 80),
      status: sanitizeDiagnostic(d.status, 40),
      why: sanitizeDiagnostic(d.why, 180),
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
    .map((b) => sanitizeDiagnostic(b.name.replace(/ \(Firecrawl\)$/, ""), 60))
    .join(", ");
  const boardWord = sh.counts.total === 1 ? "board" : "boards";
  const text = `${sh.counts.ok} of ${sh.counts.total} ${boardWord} OK, ${failing.length} failing, ${sh.counts.partial} partly read (latest ledger ${when})`;
  const details: ToolDetail[] = failing.map((b) => ({
    name: sanitizeDiagnostic(b.name, 80),
    status: "failing",
    why: sanitizeDiagnostic(b.lastError, 160),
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
    return makeResult(
      "green",
      `Topic is configured for ${parsed.host}. No test alert was sent.`,
      checkedIso,
    );
  } catch {
    return makeResult("yellow", "Topic is set, but ntfy_server is not a valid URL.", checkedIso);
  }
}

/**
 * True when the text holds a tracker table the applications reader recognizes:
 * a parsed tracker row, or a Markdown header row followed by a separator row.
 */
/** Markdown indented code: 4+ leading spaces, or leading whitespace containing a tab. */
function isIndentedCode(line: string): boolean {
  return /^(?: {4,}|[ \t]*\t)/.test(line);
}

/** Splits a Markdown table row on unescaped pipes, ignoring optional outer pipes. */
function splitTableCells(row: string): string[] {
  let text = row.trim();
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
}

/** Header text with escaped pipes neutralized, matching the applications reader. */
function logicalHeaderLine(row: string): string {
  return (
    "| " +
    splitTableCells(row)
      .map((c) => c.split("\\|").join("/"))
      .join(" | ") +
    " |"
  );
}

export function hasTrackerTable(text: string): boolean {
  const lines = text.split(/\r?\n/);
  if (extractTrackerTableRows(lines).rows.length > 0) return true;

  // Mark lines outside fenced code blocks so example tables do not count.
  const fenceRe = /^\s*(`{3,}|~{3,})/;
  const outside: boolean[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (const raw of lines) {
    const m = fenceRe.exec(raw);
    if (fenceChar === "") {
      if (m?.[1]) {
        fenceChar = m[1][0] ?? "";
        fenceLen = m[1].length;
        outside.push(false);
      } else {
        outside.push(true);
      }
    } else {
      outside.push(false);
      if (
        m?.[1] &&
        m[1][0] === fenceChar &&
        m[1].length >= fenceLen &&
        raw.trim().replaceAll(fenceChar, "") === ""
      ) {
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }

  // An empty tracker still counts when a tracker header row is followed by a
  // separator. Table boundaries follow the applications reader: a tracker-shaped
  // row inside an unrelated table is part of that table, and the unrelated table
  // ends at a blank line, a fence, or the start of another block.
  const separatorRe = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/;
  const startsOtherBlock = (trimmed: string): boolean =>
    /^#{1,6}(\s|$)/.test(trimmed) ||
    /^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(trimmed) ||
    trimmed.startsWith(">") ||
    /^([-*+]|\d+[.)])\s/.test(trimmed);
  let inUnrelatedTable = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (!outside[i]) {
      inUnrelatedTable = false;
      continue;
    }
    const raw = lines[i] ?? "";
    // Indented code blocks are examples, not tables.
    if (isIndentedCode(raw)) continue;
    const trimmed = raw.trim();
    const nextRaw = lines[i + 1] ?? "";
    const nextTrimmed = nextRaw.trim();
    const nextIsDelimiter =
      (outside[i + 1] ?? false) &&
      !isIndentedCode(nextRaw) &&
      nextTrimmed.includes("|") &&
      (separatorRe.test(nextTrimmed) || engineTracker.isSeparatorRow(nextTrimmed));
    if (trimmed.length === 0) {
      inUnrelatedTable = false;
      continue;
    }
    if (
      trimmed.includes("|") &&
      nextIsDelimiter &&
      splitTableCells(raw).length === splitTableCells(nextRaw).length
    ) {
      const trackerHeader =
        engineTracker.isHeaderRow(trimmed) || engineTracker.isHeaderRow(logicalHeaderLine(trimmed));
      if (trackerHeader && !inUnrelatedTable) return true;
      if (!trackerHeader) inUnrelatedTable = true;
      i += 1;
      continue;
    }
    if (!trimmed.startsWith("|")) {
      if (inUnrelatedTable && !startsOtherBlock(trimmed)) continue;
      inUnrelatedTable = false;
    }
  }
  return false;
}

export function mapTrackerStatus(
  readResult: ConfinedReadResult,
  checkedIso: string,
  label = "data/applications.md",
): CheckResult {
  if (readResult.kind === "missing") {
    return makeResult("red", `${label} is missing.`, checkedIso);
  }
  if (readResult.kind === "invalid") {
    return makeResult("red", `Tracker could not be read: ${readResult.reason}`, checkedIso);
  }
  if (!hasTrackerTable(readResult.text)) {
    return makeResult(
      "yellow",
      `${label} exists but does not contain a tracker table yet.`,
      checkedIso,
    );
  }
  const rows = extractTrackerTableRows(readResult.text.split(/\r?\n/)).rows.length;
  const when = formatShortWhen(readResult.mtimeMs);
  return makeResult(
    "green",
    `Tracker reads OK (${label}): ${rows} ${rows === 1 ? "row" : "rows"}, last saved ${when}.`,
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
  if (!readResult.text.trim()) {
    return makeResult("yellow", "portals.yml is empty.", checkedIso);
  }
  // Silent parsing keeps YAML warnings (which quote source lines) off stderr.
  // Parse the whole stream and require exactly one document.
  const docs = parseAllDocuments(readResult.text, { logLevel: "silent" });
  if (docs.some((d) => d.errors.length > 0)) {
    return makeResult("red", "portals.yml has a YAML syntax error.", checkedIso);
  }
  const meaningful = readResult.text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (docs.length === 0 || (docs.length === 1 && docs[0]!.contents === null)) {
    return makeResult(
      "yellow",
      meaningful.length === 0
        ? "portals.yml has only comments."
        : "portals.yml does not define a YAML mapping.",
      checkedIso,
    );
  }
  if (docs.length !== 1) {
    return makeResult("red", "portals.yml must contain exactly one YAML document.", checkedIso);
  }
  // The parser drops a directive that follows the document end marker without a
  // new document, so reject a %YAML directive placed after the last "...".
  const yamlLines = readResult.text.split(/\r?\n/);
  let lastDocEnd = -1;
  yamlLines.forEach((l, idx) => {
    if (/^\.\.\.(\s|$)/.test(l)) lastDocEnd = idx;
  });
  if (lastDocEnd >= 0 && yamlLines.slice(lastDocEnd + 1).some((l) => /^%YAML\b/.test(l))) {
    return makeResult("red", "portals.yml has a YAML syntax error.", checkedIso);
  }
  const doc = docs[0]!;
  if (!isMap(doc.contents)) {
    return makeResult("yellow", "portals.yml does not define a YAML mapping.", checkedIso);
  }
  try {
    doc.toJS();
  } catch {
    return makeResult("red", "portals.yml has a YAML syntax error.", checkedIso);
  }
  const lineCount = readResult.text.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  const when = formatShortWhen(readResult.mtimeMs);
  return makeResult(
    "green",
    `portals.yml is valid YAML (${lineCount} non-empty ${lineCount === 1 ? "line" : "lines"}, updated ${when}).`,
    checkedIso,
  );
}

export function mapPlaywrightStatus(pkgRaw: unknown, checkedIso: string): CheckResult {
  if (!pkgRaw || typeof pkgRaw !== "object" || Array.isArray(pkgRaw)) {
    return makeResult("yellow", "Playwright package is not installed in node_modules.", checkedIso);
  }
  const rec = pkgRaw as Record<string, unknown>;
  const version = typeof rec.version === "string" ? cap(rec.version, 40) : "";
  if (!version) {
    return makeResult("yellow", "Playwright package manifest is missing a version.", checkedIso);
  }
  return makeResult("green", `Playwright v${version} package is installed locally.`, checkedIso);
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
      name: sanitizeDiagnostic(obj.name, 60),
      status,
      reason: sanitizeDiagnostic(obj.reason, 220),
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
      const cleaned = sanitizeDiagnostic(obj.note, MAX_NOTE_LEN);
      if (cleaned) entry.note = cleaned;
    }
    if (entry.hidden || entry.note) rows[id] = entry;
  }
  return { version: 1, rows };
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
    const reason = sanitizeDiagnostic(obj.reason, 220);
    const checked = toIsoOrNull(obj.checked);
    const rawDetails = Array.isArray(obj.details) ? obj.details : [];
    const details: ToolDetail[] = [];
    for (const d of rawDetails) {
      if (!d || typeof d !== "object" || Array.isArray(d)) continue;
      const dObj = d as Record<string, unknown>;
      if (typeof dObj.name !== "string" || !dObj.name.trim()) continue;
      details.push({
        name: sanitizeDiagnostic(dObj.name, 80),
        status: sanitizeDiagnostic(dObj.status, 40),
        why: sanitizeDiagnostic(dObj.why, 180),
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
  recheck(target: "all" | ToolId): Promise<ToolsResponse>;
  isRunning(): boolean;
}

export function createToolsStore(options: ToolsStoreOptions): ToolsStore {
  const nowFn = options.now ?? (() => Date.now());
  const engineDir = options.engineDir ?? resolve(options.repoRoot, "engine");
  let running = false;
  const runningIds = new Set<ToolId>();

  /**
   * Source health from the scan ledger, run log, and notes, using the same
   * confined tail-preserving readers as the Scans page, without touching SQLite.
   */
  function readSourceHealth(nowMs: number): ScansResponse["sourceHealth"] {
    const { ledgerText, logText, notesRaw } = readSourceHealthInputs(options.dataRoot);
    return buildSourceHealth({
      ledger: parsePortalHealthLedger(ledgerText),
      runLog: parseRunLog(logText),
      notes: cleanSourceHealthNotes(notesRaw),
      now: nowMs,
    });
  }

  function runSingleCheckSafe(id: ToolId, nowMs: number, checkedIso: string): CheckResult {
    try {
      return runSingleCheck(id, nowMs, checkedIso);
    } catch {
      return makeResult("red", "Check failed due to a local workspace read error.", checkedIso);
    }
  }

  function runSingleCheck(id: ToolId, nowMs: number, checkedIso: string): CheckResult {
    switch (id) {
      case "node":
        return makeResult("green", `Running on Node ${process.version} on 127.0.0.1.`, checkedIso);
      case "database": {
        if (!options.db.isOpen) {
          return makeResult("red", "SQLite workspace database is closed.", checkedIso);
        }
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
      }
      case "tracker": {
        const resolved = resolveConfinedTrackerPath({
          dataRoot: options.dataRoot,
          engineDir,
        });
        if (resolved.kind !== "ok") {
          return makeResult(
            "red",
            "Application tracker path is outside the workspace.",
            checkedIso,
          );
        }
        const rel = relative(resolve(options.dataRoot), resolved.path);
        const label = rel.split(sep).join("/") || "data/applications.md";
        if (!resolved.exists) {
          return makeResult("red", `${label} is missing.`, checkedIso);
        }
        const read = readConfinedFile(options.dataRoot, rel, MAX_TRACKER_BYTES);
        if (read.kind === "invalid") {
          return makeResult("red", `${label} could not be read: ${read.reason}`, checkedIso);
        }
        return mapTrackerStatus(read, checkedIso, label);
      }
      case "scan": {
        // Read source-health inputs directly so an unrelated job_leads query
        // failure cannot turn the Daily job scan row red.
        const scans: ScansResponse = {
          schedule: null,
          runs: [],
          sourceHealth: readSourceHealth(nowMs),
          boards: [],
          scanLog: [],
          aiSort: { careerTrack: 0, offTarget: 0, unsorted: 0, total: 0 },
        };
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
      case "calendar":
        return makeResult("gray", "Reads status from data/connector-status.json.", checkedIso);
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

    // Last full check is only the persisted full-recheck timestamp; never "now".
    const effectiveUpdated = cache.updated;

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
        result = runSingleCheckSafe(meta.id, nowMs, checkedIso);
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
        reason = sanitizeDiagnostic(`Stale check: ${reason}`, 220);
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

  async function recheck(target: "all" | ToolId): Promise<ToolsResponse> {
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
    let nextCache: ToolsCache | undefined;
    try {
      const existing = cleanCache(readConfinedJson(options.dataRoot, CACHE_REL_PATH));
      const results: Partial<Record<ToolId, CheckResult>> = { ...existing.results };
      let wroteLocal = false;

      for (const id of targets) {
        const meta = CATALOG_BY_ID.get(id);
        if (!meta || meta.connector) continue;
        results[id] = runSingleCheckSafe(id, nowMs, checkedIso);
        wroteLocal = true;
      }

      // Only advance Last full check when rechecking all tools.
      nextCache = {
        version: 1,
        updated: target === "all" ? checkedIso : existing.updated,
        results,
      };
      if (wroteLocal) {
        await writeConfinedJsonAtomic(options.dataRoot, CACHE_REL_PATH, nextCache, engineDir);
      }
    } finally {
      for (const id of targets) runningIds.delete(id);
      running = false;
    }
    // Build view AFTER clearing running/runningIds so the response reflects the idle finished state.
    return buildView(nextCache);
  }

  return {
    view,
    recheck,
    isRunning: () => running,
  };
}
