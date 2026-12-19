import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { Database } from "../db/database.ts";
import type { LiveHub } from "../server/events.ts";
import {
  engineDirLock,
  enginePathResolver,
  engineTracker,
  hasNoteEntry,
  loadCanonicalStates,
  prependNote,
  resolveCanonicalState,
  statusTextAfterDate,
  type CanonicalState,
} from "./engine.ts";
import {
  APPLICATION_ID_RE,
  queryApplicationDetail,
  type ApplicationDetailResponse,
} from "./query.ts";
import {
  computeRowRevision,
  extractTrackerTableRows,
  isInsideRealDirectory,
  isMissing,
  isReallyInsideDataRoot,
  MAX_TRACKER_BYTES,
  readConfinedRegularFileDetails,
  resolveConfinedTrackerPath,
  resolveStatusLogPath,
} from "./readers.ts";
import { syncApplications } from "./sync.ts";

/** Hard cap on notes length accepted by the write API (both raw and sanitized). */
export const MAX_NOTES_LENGTH = 2000;

/**
 * Control characters stripped from tracker cells, matching
 * engine/tracker-utils.mjs CONTROL_CHARS.
 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;

/** Characters forbidden inside any canonical status label written to Markdown or TSV. */
// eslint-disable-next-line no-control-regex
const UNSAFE_STATUS_LABEL_RE = /[\r\n\t|\x00-\x1F\x7F-\x9F]/;

const BARE_NUMBER_RE = /^\d+$/;
/** Matches an order-dependent duplicate tie-breaker like "9~abcdef123456~2". */
const TIE_BREAKER_ID_RE = /^\d+~[0-9a-f]{12}~\d+$/;

/** Strict UTF-8 decoder that preserves any leading BOM (\uFEFF) intact. */
const utf8StrictPreserveBom = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const applicationUpdateBodySchema = z
  .object({
    id: z.string().max(40).regex(APPLICATION_ID_RE, "must be a valid application id"),
    status: z.string().trim().min(1).max(64).optional(),
    notes: z
      .string()
      .max(MAX_NOTES_LENGTH, `notes must be at most ${MAX_NOTES_LENGTH} characters`)
      .optional(),
    expectedRevision: z
      .string()
      .regex(/^[0-9a-f]{24}$/, "must be a valid revision token")
      .optional(),
    expectedStatus: z.string().max(256).optional(),
    expectedNotes: z
      .string()
      .max(16 * 1024)
      .optional(),
  })
  .strict()
  .refine((data) => data.status !== undefined || data.notes !== undefined, {
    message: "Provide at least status or notes to update.",
  })
  .refine(
    (data) =>
      data.expectedRevision !== undefined ||
      (data.expectedStatus !== undefined && data.expectedNotes !== undefined),
    {
      message:
        "Provide expectedRevision (or both expectedStatus and expectedNotes) to update safely.",
    },
  );

export type ApplicationUpdateInput = z.infer<typeof applicationUpdateBodySchema>;

export class ApplicationWriteError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApplicationWriteError";
    this.status = status;
    this.code = code;
  }
}

export interface WriteQueue {
  enqueue<T>(task: () => Promise<T> | T): Promise<T>;
}

/**
 * Serializes file-first writes in-process so concurrent HTTP requests never
 * interleave read-modify-write cycles on applications.md or status-log.tsv.
 */
export function createWriteQueue(): WriteQueue {
  let tail: Promise<void> = Promise.resolve();
  return {
    enqueue<T>(task: () => Promise<T> | T): Promise<T> {
      const next = tail.then(() => task());
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}

/**
 * Sanitizes free text headed for an applications.md pipe-table cell so
 * newlines, control bytes, and pipe delimiters can never corrupt the Markdown
 * table. Mirrors engine/tracker-utils.mjs cell().
 */
export function sanitizeTrackerCell(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(CONTROL_CHARS, "")
    .replace(/\s*\|\s*/g, " / ")
    .trim();
}

/** Formats a Date as local YYYY-MM-DD, matching engine/lib/local-today.mjs. */
export function formatLocalIsoDate(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Resolves a status input strictly against canonical state ids and labels
 * (case-insensitive, trimmed). Rejects free-form dates or unknown values.
 */
export function resolveCanonicalStatusInput(
  rawStatus: string,
  states: readonly CanonicalState[],
): CanonicalState | null {
  const clean = rawStatus
    .trim()
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\u0307/gu, "");
  if (!clean) return null;
  for (const state of states) {
    if (state.id.toLowerCase() === clean || state.label.toLowerCase() === clean) {
      return state;
    }
  }
  return null;
}

function assertSafeStatusLabel(label: string): void {
  if (!label || UNSAFE_STATUS_LABEL_RE.test(label)) {
    throw new ApplicationWriteError(
      400,
      "invalid_status",
      "Canonical status label contains characters that cannot be safely written.",
    );
  }
}

function decodeUtf8Strict(buffer: Buffer, fileLabel: string): string {
  try {
    return utf8StrictPreserveBom.decode(buffer);
  } catch {
    throw new ApplicationWriteError(
      409,
      "invalid_encoding",
      `${fileLabel} is not valid UTF-8; refusing to modify it.`,
    );
  }
}

interface LineSegment {
  text: string;
  eol: string;
}

/** Splits text on LF or CRLF only (matching readers.ts split(/\r?\n/)), preserving exact EOLs. */
function splitPreservingEol(content: string): LineSegment[] {
  const segments: LineSegment[] = [];
  let start = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === "\n") {
      const hasCr = i > start && content[i - 1] === "\r";
      segments.push({
        text: content.slice(start, hasCr ? i - 1 : i),
        eol: hasCr ? "\r\n" : "\n",
      });
      start = i + 1;
    }
  }
  if (start < content.length || content.length === 0) {
    segments.push({ text: content.slice(start), eol: "" });
  }
  return segments;
}

function replaceCellValue(parts: string[], index: number, value: string): void {
  const original = parts[index] ?? "";
  const trimmed = original.trim();
  let prefix = " ";
  let suffix = " ";
  if (trimmed) {
    const start = original.indexOf(trimmed);
    prefix = original.slice(0, start);
    suffix = original.slice(start + trimmed.length);
  } else if (original.length >= 2) {
    const half = Math.floor(original.length / 2);
    prefix = original.slice(0, half);
    suffix = original.slice(half);
  }
  // In a compact cell with no trailing padding, a trailing backslash would escape
  // the following Markdown pipe delimiter ("foo\|"). Add one space to keep "|" unambiguous.
  if (value.endsWith("\\") && !suffix.startsWith(" ")) {
    suffix = " " + suffix;
  }
  parts[index] = prefix + value + suffix;
}

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

function isSamePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Refuses writes targeting the imported engine/ directory or the protected
 * repository brand mark (docs/assets/career-arsenal-mark.svg).
 */
function assertNotProtectedTarget(engineDir: string, realTargetPath: string): void {
  try {
    const realEngine = realpathSync.native(engineDir);
    if (isInsideRealDirectory(realEngine, realTargetPath)) {
      throw new ApplicationWriteError(
        403,
        "protected_path",
        "Refusing to modify files inside the engine directory.",
      );
    }
    const logoCandidate = resolve(realEngine, "..", "docs", "assets", "career-arsenal-mark.svg");
    try {
      const realLogo = realpathSync.native(logoCandidate);
      if (isSamePath(realTargetPath, realLogo)) {
        throw new ApplicationWriteError(
          403,
          "protected_path",
          "Refusing to modify the protected brand asset.",
        );
      }
      const targetStat = statSync(realTargetPath, { bigint: true });
      const logoStat = statSync(realLogo, { bigint: true });
      if (
        targetStat.ino !== 0n &&
        logoStat.ino !== 0n &&
        targetStat.dev === logoStat.dev &&
        targetStat.ino === logoStat.ino
      ) {
        throw new ApplicationWriteError(
          403,
          "protected_path",
          "Refusing to modify the protected brand asset.",
        );
      }
    } catch (error) {
      if (error instanceof ApplicationWriteError) throw error;
    }
  } catch (error) {
    if (error instanceof ApplicationWriteError) throw error;
  }
}

interface VerifiedParent {
  parentRealPath: string;
  parentDev: bigint;
  parentIno: bigint;
}

interface ExpectedTargetIdentity {
  dev: bigint;
  ino: bigint;
}

function verifyParentAndTargetSafe(
  dataRoot: string,
  engineDir: string,
  expected: VerifiedParent,
  targetName: string,
  expectedTarget: ExpectedTargetIdentity | null,
): void {
  const currentParentReal = realpathSync.native(expected.parentRealPath);
  if (!isReallyInsideDataRoot(dataRoot, currentParentReal)) {
    throw new ApplicationWriteError(
      403,
      "workspace_error",
      "Target folder resolved outside the workspace.",
    );
  }
  assertNotProtectedTarget(engineDir, currentParentReal);
  const stats = statSync(currentParentReal, { bigint: true });
  if (
    expected.parentIno !== 0n &&
    stats.ino !== 0n &&
    (stats.dev !== expected.parentDev || stats.ino !== expected.parentIno)
  ) {
    throw new ApplicationWriteError(
      409,
      "workspace_error",
      "Target folder changed during write; refusing to replace file.",
    );
  }
  const finalTarget = join(currentParentReal, targetName);
  try {
    const targetLstat = lstatSync(finalTarget, { bigint: true });
    if (targetLstat.isSymbolicLink() || !targetLstat.isFile()) {
      throw new ApplicationWriteError(
        409,
        "workspace_error",
        "Target path changed to a non-regular file or symlink; refusing to replace.",
      );
    }
    if (expectedTarget === null) {
      throw new ApplicationWriteError(
        409,
        "workspace_error",
        "Target file appeared unexpectedly during write; refusing to overwrite.",
      );
    }
    if (
      expectedTarget.ino !== 0n &&
      targetLstat.ino !== 0n &&
      (targetLstat.dev !== expectedTarget.dev || targetLstat.ino !== expectedTarget.ino)
    ) {
      throw new ApplicationWriteError(
        409,
        "workspace_error",
        "Target file was replaced externally during write; refusing to overwrite.",
      );
    }
  } catch (error) {
    if (error instanceof ApplicationWriteError) throw error;
    if (isMissing(error)) {
      if (expectedTarget !== null) {
        throw new ApplicationWriteError(
          409,
          "workspace_error",
          "Target file disappeared during write.",
        );
      }
    } else {
      throw error;
    }
  }
  assertNotProtectedTarget(engineDir, finalTarget);
}

interface StagedTempFile {
  tmpPath: string;
  targetName: string;
  parent: VerifiedParent;
  expectedTarget: ExpectedTargetIdentity | null;
}

/** Stages a temp file inside the verified parent directory and fsyncs it before any rename. */
function stageTempFileConfined(options: {
  dataRoot: string;
  engineDir: string;
  targetPath: string;
  content: string | Buffer;
  mode: number;
  parent: VerifiedParent;
  expectedTarget: ExpectedTargetIdentity | null;
}): StagedTempFile {
  const dir = options.parent.parentRealPath;
  const targetName = basename(options.targetPath);
  verifyParentAndTargetSafe(
    options.dataRoot,
    options.engineDir,
    options.parent,
    targetName,
    options.expectedTarget,
  );
  const tmpPath = join(dir, `.${targetName}.${process.pid}.${randomUUID()}.tmp`);
  const data =
    typeof options.content === "string" ? Buffer.from(options.content, "utf8") : options.content;
  let fd: number | null = null;
  let created = false;
  try {
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (process.platform !== "win32" ? (constants.O_NOFOLLOW ?? 0) : 0);
    fd = openSync(tmpPath, flags, options.mode || 0o600);
    created = true;
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    return {
      tmpPath,
      targetName,
      parent: options.parent,
      expectedTarget: options.expectedTarget,
    };
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Keep original error.
      }
    }
    if (created) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup.
      }
    }
    throw error;
  }
}

function cleanupStagedTemp(staged: StagedTempFile | null): void {
  if (!staged) return;
  try {
    unlinkSync(staged.tmpPath);
  } catch {
    // Already renamed or cleaned up.
  }
}

function commitStagedTemp(options: {
  dataRoot: string;
  engineDir: string;
  staged: StagedTempFile;
  skipTargetIdentityCheck?: boolean;
}): void {
  const { staged } = options;
  const maxAttempts = process.platform === "win32" ? 4 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (!options.skipTargetIdentityCheck) {
      verifyParentAndTargetSafe(
        options.dataRoot,
        options.engineDir,
        staged.parent,
        staged.targetName,
        staged.expectedTarget,
      );
    }
    try {
      renameSync(staged.tmpPath, join(staged.parent.parentRealPath, staged.targetName));
      return;
    } catch (error) {
      const code = Reflect.get(Object(error), "code");
      const retryable =
        process.platform === "win32" &&
        attempt < maxAttempts &&
        (code === "EPERM" || code === "EACCES" || code === "EBUSY");
      if (!retryable) throw error;
      sleepSync(15 * attempt);
    }
  }
}

interface ResolvedLedgerTarget {
  realPath: string;
  expectedTarget: ExpectedTargetIdentity | null;
  mode: number;
  parent: VerifiedParent;
  existingContent: string | null;
}

function resolveConfinedLedgerTarget(
  dataRoot: string,
  engineDir: string,
  ledgerPath: string,
): ResolvedLedgerTarget {
  try {
    lstatSync(ledgerPath);
  } catch (error) {
    if (isMissing(error)) {
      if (!isReallyInsideDataRoot(dataRoot, ledgerPath)) {
        throw new ApplicationWriteError(
          403,
          "workspace_error",
          "Status ledger path resolves outside the workspace.",
        );
      }
      const parentRealPath = realpathSync.native(dirname(ledgerPath));
      if (!isReallyInsideDataRoot(dataRoot, parentRealPath)) {
        throw new ApplicationWriteError(
          403,
          "workspace_error",
          "Status ledger folder resolves outside the workspace.",
        );
      }
      assertNotProtectedTarget(engineDir, parentRealPath);
      const pStats = statSync(parentRealPath, { bigint: true });
      const resolvedNew = join(parentRealPath, basename(ledgerPath));
      assertNotProtectedTarget(engineDir, resolvedNew);
      return {
        realPath: resolvedNew,
        expectedTarget: null,
        mode: 0o600,
        parent: {
          parentRealPath,
          parentDev: pStats.dev,
          parentIno: pStats.ino,
        },
        existingContent: null,
      };
    }
    throw error;
  }

  let details;
  try {
    details = readConfinedRegularFileDetails(dataRoot, ledgerPath, MAX_TRACKER_BYTES);
  } catch (error) {
    const code = Reflect.get(Object(error), "code");
    if (code === "EOUTSIDE") {
      throw new ApplicationWriteError(
        403,
        "workspace_error",
        "Status ledger resolves outside the workspace.",
      );
    }
    if (code === "EFBIG") {
      throw new ApplicationWriteError(
        413,
        "file_too_large",
        "Status ledger exceeds the 16 MB workspace limit.",
      );
    }
    throw error;
  }
  assertNotProtectedTarget(engineDir, details.realPath);
  return {
    realPath: details.realPath,
    expectedTarget: { dev: details.dev, ino: details.ino },
    mode: details.mode || 0o600,
    parent: {
      parentRealPath: details.parentRealPath,
      parentDev: details.parentDev,
      parentIno: details.parentIno,
    },
    existingContent: decodeUtf8Strict(details.buffer, "status-log.tsv"),
  };
}

function buildUpdatedLedgerContent(existingContent: string | null, newRow: string): string {
  if (existingContent === null || existingContent.length === 0) {
    return `${newRow}\n`;
  }
  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  // Require a terminating LF (not a lone CR, which readers strip) before appending.
  const prefix = existingContent.endsWith("\n") ? existingContent : existingContent + eol;
  return `${prefix}${newRow}${eol}`;
}

/** Shared CLI tracker lock prefix (explicitly allowlisted in arsenal/guard.config.json). */
const TRACKER_LOCK_PREFIX = "career-ops-merge-tracker-";

/**
 * Computes the exact same lock directory path as engine/tracker-utils.mjs
 * trackerLockDirFor(), reusing engine/path-resolver.mjs canonicalizeTrackerPath
 * and storedSpelling so Windows SUBST drives and 8.3 %TEMP% paths match CLI
 * tools byte-for-byte.
 */
export function computeTrackerLockDir(
  trackerPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const canonicalPath = enginePathResolver.canonicalizeTrackerPath(trackerPath);
  const lockKey = createHash("sha256")
    .update(enginePathResolver.storedSpelling(canonicalPath))
    .digest("hex")
    .slice(0, 16);
  const tmpRoot = enginePathResolver.storedSpelling(realpathSync(tmpdir()));
  const fallback = join(tmpRoot, `${TRACKER_LOCK_PREFIX}${lockKey}.lock`);
  const envValue = env.CAREER_OPS_TRACKER_LOCK;
  if (!envValue || !isAbsolute(envValue)) return fallback;
  const candidate = resolve(envValue);
  const parentDir = dirname(candidate);
  let canonicalParent: string;
  try {
    canonicalParent = enginePathResolver.storedSpelling(realpathSync(parentDir));
  } catch {
    canonicalParent = resolve(parentDir);
  }
  const rel = relative(tmpRoot, canonicalParent);
  const insideTmp = rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
  if (!insideTmp) return fallback;
  if (!basename(candidate).startsWith(TRACKER_LOCK_PREFIX)) return fallback;
  return candidate;
}

export interface UpdateApplicationFileOptions {
  dataRoot: string;
  engineDir: string;
  env?: NodeJS.ProcessEnv;
  input: ApplicationUpdateInput;
  now?: () => Date;
  /** Test-only hook invoked right after tracker rename and before ledger rename. */
  onBeforeLedgerWrite?: () => void;
}

export interface UpdateApplicationFileResult {
  resolvedId: string;
  trackerChanged: boolean;
  statusLogged: boolean;
}

/**
 * Performs a safe, locked, two-phase staged atomic file-first update on
 * applications.md and (when canonical status changes on a non-duplicate row)
 * appends a transition row to status-log.tsv.
 *
 * Both temp files are written and fsynced BEFORE either rename executes so
 * disk-full errors fail cleanly without partially mutating applications.md.
 */
export async function updateApplicationFile(
  options: UpdateApplicationFileOptions,
): Promise<UpdateApplicationFileResult> {
  const states = loadCanonicalStates(options.engineDir);

  let nextCanonical: CanonicalState | null = null;
  if (options.input.status !== undefined) {
    nextCanonical = resolveCanonicalStatusInput(options.input.status, states);
    if (!nextCanonical) {
      throw new ApplicationWriteError(
        400,
        "invalid_status",
        "Status must be one of the canonical states.",
      );
    }
    assertSafeStatusLabel(nextCanonical.label);
  }

  let sanitizedInputNotes: string | null = null;
  if (options.input.notes !== undefined) {
    sanitizedInputNotes = sanitizeTrackerCell(options.input.notes);
    if (sanitizedInputNotes.length > MAX_NOTES_LENGTH) {
      throw new ApplicationWriteError(
        400,
        "bad_body",
        `Sanitized notes must be at most ${MAX_NOTES_LENGTH} characters.`,
      );
    }
  }

  const trackerRes = resolveConfinedTrackerPath({
    dataRoot: options.dataRoot,
    engineDir: options.engineDir,
    ...(options.env ? { env: options.env } : {}),
  });
  if (trackerRes.kind === "escaped") {
    throw new ApplicationWriteError(
      403,
      "workspace_error",
      "Tracker path is outside the workspace.",
    );
  }
  if (!trackerRes.exists) {
    throw new ApplicationWriteError(404, "not_found", "Applications tracker file was not found.");
  }

  let preflightReal: string;
  try {
    preflightReal = realpathSync.native(trackerRes.path);
  } catch (error) {
    if (isMissing(error)) {
      throw new ApplicationWriteError(404, "not_found", "Applications tracker file was not found.");
    }
    throw error;
  }
  if (!isReallyInsideDataRoot(options.dataRoot, preflightReal)) {
    throw new ApplicationWriteError(
      403,
      "workspace_error",
      "Tracker path resolves outside the workspace.",
    );
  }
  assertNotProtectedTarget(options.engineDir, preflightReal);

  const lockDir = computeTrackerLockDir(trackerRes.path, options.env ?? process.env);
  let lock;
  try {
    lock = await engineDirLock.acquireDirLock(lockDir, {
      timeoutMs: 10_000,
      retryMs: 50,
      staleMs: 10 * 60_000,
      owner: { tracker: enginePathResolver.canonicalizeTrackerPath(trackerRes.path) },
      timeoutError: () =>
        Object.assign(new Error(`Timed out waiting for tracker lock at ${lockDir}`), {
          code: "LOCK_TIMEOUT",
        }),
    });
  } catch (error) {
    const code = Reflect.get(Object(error), "code");
    if (code === "LOCK_TIMEOUT") {
      throw new ApplicationWriteError(
        503,
        "lock_timeout",
        "The tracker is busy with another process. Try again in a moment.",
      );
    }
    throw error;
  }

  try {
    let trackerDetails;
    try {
      trackerDetails = readConfinedRegularFileDetails(
        options.dataRoot,
        trackerRes.path,
        MAX_TRACKER_BYTES,
      );
    } catch (error) {
      const code = Reflect.get(Object(error), "code");
      if (isMissing(error)) {
        throw new ApplicationWriteError(
          404,
          "not_found",
          "Applications tracker file was not found.",
        );
      }
      if (code === "EOUTSIDE") {
        throw new ApplicationWriteError(
          403,
          "workspace_error",
          "Tracker path resolves outside the workspace.",
        );
      }
      if (code === "EFBIG") {
        throw new ApplicationWriteError(
          413,
          "file_too_large",
          "Tracker file exceeds the 16 MB workspace limit.",
        );
      }
      throw error;
    }

    if (!isSamePath(trackerDetails.realPath, preflightReal)) {
      throw new ApplicationWriteError(
        409,
        "workspace_error",
        "Tracker target changed while acquiring lock. Retry the save.",
      );
    }
    assertNotProtectedTarget(options.engineDir, trackerDetails.realPath);

    // Reject cross-folder tracker symlinks so browser and CLI never write to different ledgers.
    const configuredParentReal = realpathSync.native(dirname(resolve(trackerRes.path)));
    if (!isSamePath(configuredParentReal, trackerDetails.parentRealPath)) {
      throw new ApplicationWriteError(
        409,
        "workspace_error",
        "Tracker symlink points to a different folder; refusing to edit so status ledgers do not diverge.",
      );
    }

    const originalContent = decodeUtf8Strict(trackerDetails.buffer, "applications.md");
    const segments = splitPreservingEol(originalContent);
    const plainLines = segments.map((seg) => seg.text);
    const { colmap, rows: editableRows } = extractTrackerTableRows(plainLines);

    const targetId = options.input.id;
    if (BARE_NUMBER_RE.test(targetId)) {
      const targetNum = Number.parseInt(targetId, 10);
      const sameNum = editableRows.filter((row) => row.num === targetNum);
      if (sameNum.length > 1) {
        throw new ApplicationWriteError(
          409,
          "ambiguous_row",
          `Multiple rows share tracker number #${targetId}. Use the full row id to edit safely.`,
        );
      }
    }

    const matches = editableRows.filter((row) => row.key === targetId || row.alias === targetId);
    if (matches.length === 0) {
      throw new ApplicationWriteError(404, "not_found", "Application not found.");
    }
    if (matches.length > 1) {
      throw new ApplicationWriteError(
        409,
        "ambiguous_row",
        "Application id matched multiple tracker rows.",
      );
    }
    const target = matches[0]!;

    const baseAlias = target.alias.split("~").slice(0, 2).join("~");
    const sameBaseAlias = editableRows.filter(
      (row) => row.alias.split("~").slice(0, 2).join("~") === baseAlias,
    );
    if (sameBaseAlias.length > 1 || TIE_BREAKER_ID_RE.test(target.alias)) {
      throw new ApplicationWriteError(
        409,
        "ambiguous_row",
        "Multiple identical rows share this tracker number and cannot be edited unambiguously.",
      );
    }

    if (options.input.status !== undefined && colmap.status === undefined) {
      throw new ApplicationWriteError(409, "missing_column", "Tracker table has no Status column.");
    }
    if (options.input.notes !== undefined && colmap.notes === undefined) {
      throw new ApplicationWriteError(409, "missing_column", "Tracker table has no Notes column.");
    }

    if (options.input.expectedRevision !== undefined) {
      const actualRevision = computeRowRevision(target.alias, target.statusRaw, target.notes);
      if (options.input.expectedRevision !== actualRevision) {
        throw new ApplicationWriteError(
          409,
          "conflict",
          "This application was modified on disk since you loaded it. Refresh to see the latest values.",
        );
      }
    }
    if (
      options.input.expectedStatus !== undefined &&
      options.input.expectedStatus.trim() !== target.statusRaw.trim()
    ) {
      throw new ApplicationWriteError(
        409,
        "conflict",
        "This application was modified on disk since you loaded it. Refresh to see the latest values.",
      );
    }
    if (
      options.input.expectedNotes !== undefined &&
      options.input.expectedNotes.trim() !== target.notes.trim()
    ) {
      throw new ApplicationWriteError(
        409,
        "conflict",
        "This application was modified on disk since you loaded it. Refresh to see the latest values.",
      );
    }

    const rawLine = segments[target.lineIdx]!.text;
    const hadClosingPipe = rawLine.trimEnd().endsWith("|");
    const parts = engineTracker.splitTrackerCells(rawLine);
    const neededLen = Math.max(colmap.status ?? 0, colmap.notes ?? 0) + 1;
    while (parts.length < neededLen) parts.push("");

    const prevCanonical = resolveCanonicalState(target.statusRaw, states);
    let trackerChanged = false;
    let canonicalStatusChanged = false;
    let movedAnnotation = "";

    if (nextCanonical !== null && colmap.status !== undefined) {
      const currentCell = (parts[colmap.status] ?? "").trim();
      if (currentCell !== nextCanonical.label) {
        replaceCellValue(parts, colmap.status, nextCanonical.label);
        trackerChanged = true;
        if (colmap.notes !== undefined && statusTextAfterDate(target.statusRaw)) {
          movedAnnotation = sanitizeTrackerCell(target.statusRaw);
        }
      }
      const prevEffective = prevCanonical?.label ?? target.statusRaw.trim();
      canonicalStatusChanged = prevEffective !== nextCanonical.label;
    }

    if (colmap.notes !== undefined) {
      let desiredNotes =
        sanitizedInputNotes !== null ? sanitizedInputNotes : (parts[colmap.notes] ?? "").trim();
      if (movedAnnotation && !hasNoteEntry(desiredNotes, movedAnnotation)) {
        desiredNotes = prependNote(desiredNotes, movedAnnotation);
      }
      if (sanitizedInputNotes !== null && desiredNotes.length > MAX_NOTES_LENGTH) {
        throw new ApplicationWriteError(
          400,
          "bad_body",
          `Combined notes must be at most ${MAX_NOTES_LENGTH} characters.`,
        );
      }
      const currentCell = (parts[colmap.notes] ?? "").trim();
      if (currentCell !== desiredNotes) {
        replaceCellValue(parts, colmap.notes, desiredNotes);
        trackerChanged = true;
      }
    }

    const shouldLogStatus =
      canonicalStatusChanged && nextCanonical !== null && !target.duplicateNum;
    let ledgerTarget: ResolvedLedgerTarget | null = null;
    let updatedLedger: string | null = null;

    if (shouldLogStatus && nextCanonical !== null) {
      const fromLabel = prevCanonical ? prevCanonical.label : "-";
      if (fromLabel !== "-") assertSafeStatusLabel(fromLabel);
      assertSafeStatusLabel(nextCanonical.label);

      const ledgerPath = resolveStatusLogPath(trackerRes.path);
      ledgerTarget = resolveConfinedLedgerTarget(options.dataRoot, options.engineDir, ledgerPath);

      const sameFileId =
        ledgerTarget.expectedTarget !== null &&
        ledgerTarget.expectedTarget.ino !== 0n &&
        trackerDetails.ino !== 0n &&
        ledgerTarget.expectedTarget.dev === trackerDetails.dev &&
        ledgerTarget.expectedTarget.ino === trackerDetails.ino;
      if (sameFileId || isSamePath(ledgerTarget.realPath, trackerDetails.realPath)) {
        throw new ApplicationWriteError(
          409,
          "workspace_error",
          "Tracker and status ledger resolve to the same file.",
        );
      }

      const today = formatLocalIsoDate((options.now ?? (() => new Date()))());
      const ledgerRow = `${target.num}\t${today}\t${fromLabel}\t${nextCanonical.label}\tweb\t`;
      updatedLedger = buildUpdatedLedgerContent(ledgerTarget.existingContent, ledgerRow);

      if (Buffer.byteLength(updatedLedger, "utf8") > MAX_TRACKER_BYTES) {
        throw new ApplicationWriteError(
          413,
          "file_too_large",
          "Updated status ledger would exceed the 16 MB workspace limit.",
        );
      }
    }

    let updatedTracker: string | null = null;
    if (trackerChanged) {
      if (!hadClosingPipe && (parts.at(-1) ?? "").trim() === "") {
        parts.push("");
      }
      segments[target.lineIdx]!.text = parts.join("|");
      updatedTracker = segments.map((seg) => seg.text + seg.eol).join("");
      if (Buffer.byteLength(updatedTracker, "utf8") > MAX_TRACKER_BYTES) {
        throw new ApplicationWriteError(
          413,
          "file_too_large",
          "Updated tracker file would exceed the 16 MB workspace limit.",
        );
      }
    }

    const trackerParent: VerifiedParent = {
      parentRealPath: trackerDetails.parentRealPath,
      parentDev: trackerDetails.parentDev,
      parentIno: trackerDetails.parentIno,
    };
    const trackerIdentity: ExpectedTargetIdentity = {
      dev: trackerDetails.dev,
      ino: trackerDetails.ino,
    };

    // Phase 1: Stage and fsync BOTH temp files before renaming either target.
    let stagedTracker: StagedTempFile | null = null;
    let stagedLedger: StagedTempFile | null = null;
    let stagedRollback: StagedTempFile | null = null;
    try {
      if (trackerChanged && updatedTracker !== null) {
        stagedTracker = stageTempFileConfined({
          dataRoot: options.dataRoot,
          engineDir: options.engineDir,
          targetPath: trackerDetails.realPath,
          content: updatedTracker,
          mode: trackerDetails.mode || 0o600,
          parent: trackerParent,
          expectedTarget: trackerIdentity,
        });
      }
      if (shouldLogStatus && ledgerTarget !== null && updatedLedger !== null) {
        stagedLedger = stageTempFileConfined({
          dataRoot: options.dataRoot,
          engineDir: options.engineDir,
          targetPath: ledgerTarget.realPath,
          content: updatedLedger,
          mode: ledgerTarget.mode || 0o600,
          parent: ledgerTarget.parent,
          expectedTarget: ledgerTarget.expectedTarget,
        });
        if (stagedTracker !== null) {
          // Pre-stage rollback bytes so rollback does not need fresh disk space if ledger rename fails.
          stagedRollback = stageTempFileConfined({
            dataRoot: options.dataRoot,
            engineDir: options.engineDir,
            targetPath: trackerDetails.realPath,
            content: trackerDetails.buffer,
            mode: trackerDetails.mode || 0o600,
            parent: trackerParent,
            expectedTarget: trackerIdentity,
          });
        }
      }

      // Phase 2: Commit staged renames.
      if (stagedTracker !== null) {
        commitStagedTemp({
          dataRoot: options.dataRoot,
          engineDir: options.engineDir,
          staged: stagedTracker,
        });
        stagedTracker = null;
      }

      let statusLogged = false;
      if (stagedLedger !== null) {
        try {
          options.onBeforeLedgerWrite?.();
          commitStagedTemp({
            dataRoot: options.dataRoot,
            engineDir: options.engineDir,
            staged: stagedLedger,
          });
          stagedLedger = null;
          statusLogged = true;
        } catch (ledgerError) {
          if (stagedRollback !== null) {
            try {
              commitStagedTemp({
                dataRoot: options.dataRoot,
                engineDir: options.engineDir,
                staged: stagedRollback,
                skipTargetIdentityCheck: true,
              });
              stagedRollback = null;
            } catch {
              throw new ApplicationWriteError(
                500,
                "partial_commit",
                "Updated applications.md, but failed to append status-log.tsv and could not roll back the tracker.",
              );
            }
          }
          throw ledgerError;
        }
      }

      return {
        resolvedId: target.key,
        trackerChanged,
        statusLogged,
      };
    } finally {
      cleanupStagedTemp(stagedTracker);
      cleanupStagedTemp(stagedLedger);
      cleanupStagedTemp(stagedRollback);
    }
  } finally {
    try {
      lock.release();
    } catch {
      // Best-effort lock cleanup; never mask an earlier error or abort sync after commit.
    }
  }
}

export interface UpdateApplicationOptions {
  db: Database;
  dataRoot: string;
  engineDir: string;
  env?: NodeJS.ProcessEnv;
  liveHub?: LiveHub;
  queue: WriteQueue;
  input: ApplicationUpdateInput;
  now?: () => Date;
}

/**
 * Serialized, file-first application update: mutates applications.md and
 * status-log.tsv atomically under the shared CLI tracker lock, immediately
 * reconciles SQLite from those files (with one retry on transient read error),
 * broadcasts an SSE refresh, and returns the fresh detail payload.
 */
export async function updateApplication(
  options: UpdateApplicationOptions,
): Promise<ApplicationDetailResponse> {
  return options.queue.enqueue(async () => {
    const result = await updateApplicationFile({
      dataRoot: options.dataRoot,
      engineDir: options.engineDir,
      ...(options.env ? { env: options.env } : {}),
      input: options.input,
      ...(options.now ? { now: options.now } : {}),
    });

    let syncResult = syncApplications(options.db, {
      dataRoot: options.dataRoot,
      engineDir: options.engineDir,
      ...(options.env ? { env: options.env } : {}),
    });
    if (syncResult.error === "read_failed") {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
      syncResult = syncApplications(options.db, {
        dataRoot: options.dataRoot,
        engineDir: options.engineDir,
        ...(options.env ? { env: options.env } : {}),
      });
    }
    if (syncResult.error === "read_failed") {
      throw new ApplicationWriteError(
        500,
        "sync_failed",
        "Changes were saved to disk, but refreshing the local index failed. Reload the page to see the saved values.",
      );
    }
    if (result.trackerChanged || result.statusLogged || !syncResult.skipped) {
      options.liveHub?.broadcastRefresh();
    }

    const detail = queryApplicationDetail(options.db, {
      rawQuery: { id: result.resolvedId },
    });
    if (detail === null) {
      throw new ApplicationWriteError(404, "not_found", "Application not found after update.");
    }
    return detail;
  });
}
