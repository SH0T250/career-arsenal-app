import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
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
import { repoRootFromImport } from "../paths.ts";
import type { LiveHub } from "../server/events.ts";
import {
  engineDirLock,
  enginePathResolver,
  engineTracker,
  hasNoteEntry,
  isValidIsoDate,
  loadCanonicalStates,
  loadTrackerLockPrefix,
  openForRead,
  prependNote,
  readBoundedFromFd,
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
  parseStatusLogText,
  readConfinedRegularFileDetails,
  resolveConfinedTrackerPath,
  resolveStatusLogPath,
  TIE_BREAKER_ID_RE,
  type ParsedStatusEvent,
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
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_TEST = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/;

/** Characters forbidden inside any canonical status label written to Markdown or TSV. */
// eslint-disable-next-line no-control-regex
const UNSAFE_STATUS_LABEL_RE = /[\r\n\t|\x00-\x1F\x7F-\x9F]/;

const BARE_NUMBER_RE = /^\d+$/;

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
  .refine((data) => data.expectedRevision !== undefined, {
    message: "Provide expectedRevision from the loaded application detail to update safely.",
  });

export type ApplicationUpdateInput = z.infer<typeof applicationUpdateBodySchema>;

export class ApplicationWriteError extends Error {
  readonly status: number;
  readonly code: string;
  /** Underlying filesystem code when a filesystem failure was wrapped, so retry logic can still classify it. */
  fsCode: string | undefined;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApplicationWriteError";
    this.status = status;
    this.code = code;
    this.fsCode = undefined;
  }
}

/** Builds a write error that keeps the wrapped filesystem error code (for example EACCES). */
function wrappedWriteError(
  status: number,
  code: string,
  message: string,
  cause: unknown,
): ApplicationWriteError {
  const err = new ApplicationWriteError(status, code, message);
  try {
    const fsCode: unknown = Reflect.get(Object(cause), "code");
    if (typeof fsCode === "string" && /^[A-Z0-9_]{1,40}$/.test(fsCode)) err.fsCode = fsCode;
  } catch {
    // Ignore unreadable causes.
  }
  return err;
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
    .replace(/[\r\n\t]+/g, " ")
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
  let realEngine: string;
  try {
    realEngine = realpathSync.native(engineDir);
  } catch (error) {
    throw wrappedWriteError(
      500,
      "workspace_error",
      "Could not verify the protected engine directory; refusing to write.",
      error,
    );
  }
  if (isInsideRealDirectory(realEngine, realTargetPath)) {
    throw new ApplicationWriteError(
      403,
      "protected_path",
      "Refusing to modify files inside the engine directory.",
    );
  }
  const logoCandidate = resolve(realEngine, "..", "docs", "assets", "career-arsenal-mark.svg");
  let realLogo: string;
  try {
    realLogo = realpathSync.native(logoCandidate);
  } catch (error) {
    if (isMissing(error)) return;
    throw wrappedWriteError(
      500,
      "workspace_error",
      "Could not verify the protected brand asset path; refusing to write.",
      error,
    );
  }
  if (isSamePath(realTargetPath, realLogo)) {
    throw new ApplicationWriteError(
      403,
      "protected_path",
      "Refusing to modify the protected brand asset.",
    );
  }
  try {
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
    if (isMissing(error)) return;
    throw wrappedWriteError(
      500,
      "workspace_error",
      "Could not verify target identity against protected brand asset; refusing to write.",
      error,
    );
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
  content: Buffer;
}

function verifyParentAndTargetSafe(
  dataRoot: string,
  engineDir: string,
  expected: VerifiedParent,
  targetName: string,
  expectedTarget: ExpectedTargetIdentity | null,
  configuredPath?: string,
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
  if (configuredPath !== undefined) {
    try {
      if (expectedTarget !== null) {
        const resolvedConfigured = realpathSync.native(configuredPath);
        if (!isSamePath(resolvedConfigured, finalTarget)) {
          throw new ApplicationWriteError(
            409,
            "workspace_error",
            "Configured file alias changed target during write; refusing to overwrite.",
          );
        }
      } else {
        const resolvedConfiguredParent = realpathSync.native(dirname(resolve(configuredPath)));
        if (!isSamePath(resolvedConfiguredParent, currentParentReal)) {
          throw new ApplicationWriteError(
            409,
            "workspace_error",
            "Configured folder alias changed target during write; refusing to create file.",
          );
        }
      }
    } catch (error) {
      if (error instanceof ApplicationWriteError) throw error;
      throw wrappedWriteError(
        409,
        "workspace_error",
        "Configured target path could not be verified during write.",
        error,
      );
    }
  }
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
    if (Number(targetLstat.size) > MAX_TRACKER_BYTES) {
      throw new ApplicationWriteError(
        413,
        "file_too_large",
        "Target file grew past the 16 MB workspace limit during write.",
      );
    }
    const currentDetails = readConfinedRegularFileDetails(dataRoot, finalTarget, MAX_TRACKER_BYTES);
    if (
      expectedTarget.ino !== 0n &&
      currentDetails.ino !== 0n &&
      (currentDetails.dev !== targetLstat.dev || currentDetails.ino !== targetLstat.ino)
    ) {
      throw new ApplicationWriteError(
        409,
        "workspace_error",
        "Target file was replaced externally during write; refusing to overwrite.",
      );
    }
    const currentBytes = currentDetails.buffer;
    if (Buffer.compare(currentBytes, expectedTarget.content) !== 0) {
      throw new ApplicationWriteError(
        409,
        "conflict",
        "Target file was modified externally during write; refusing to overwrite.",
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
  /** Identity and bytes of the file this writer staged, checked again before rename. */
  stagedIdentity: { dev: bigint; ino: bigint; content: Buffer };
  targetName: string;
  parent: VerifiedParent;
  expectedTarget: ExpectedTargetIdentity | null;
  configuredPath?: string;
}

/** Stages a temp file inside the verified parent directory and fsyncs it before any rename. */
function safeTmpStem(targetName: string): string {
  return targetName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "file";
}

function stageTempFileConfined(options: {
  dataRoot: string;
  engineDir: string;
  targetPath: string;
  configuredPath?: string;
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
    options.configuredPath,
  );
  const tmpPath = join(dir, `.${safeTmpStem(targetName)}.${process.pid}.${randomUUID()}.tmp`);
  const data =
    typeof options.content === "string" ? Buffer.from(options.content, "utf8") : options.content;
  const tmpName = basename(tmpPath);
  let fd: number | null = null;
  let created = false;
  let anchored: AnchoredDir | null = null;
  const anchoredTmp = (): string => join(anchored === null ? dir : anchored.dirPath, tmpName);
  try {
    anchored = anchorParentDir(options.parent);
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (process.platform !== "win32" ? (constants.O_NOFOLLOW ?? 0) : 0);
    fd = openSync(anchoredTmp(), flags, options.mode || 0o600);
    created = true;
    const fdStat = fstatSync(fd, { bigint: true });
    if (!fdStat.isFile()) {
      throw new ApplicationWriteError(
        409,
        "workspace_error",
        "Staged temp file is not a regular file.",
      );
    }
    const parentAfterOpen = statSync(anchored.dirPath, { bigint: true });
    if (
      options.parent.parentIno !== 0n &&
      parentAfterOpen.ino !== 0n &&
      (parentAfterOpen.dev !== options.parent.parentDev ||
        parentAfterOpen.ino !== options.parent.parentIno)
    ) {
      throw new ApplicationWriteError(
        409,
        "workspace_error",
        "Target folder changed while staging temp file.",
      );
    }
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    return {
      tmpPath,
      stagedIdentity: { dev: fdStat.dev, ino: fdStat.ino, content: data },
      targetName,
      parent: options.parent,
      expectedTarget: options.expectedTarget,
      ...(options.configuredPath ? { configuredPath: options.configuredPath } : {}),
    };
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Keep original error.
      }
    }
    if (created && anchored !== null) {
      try {
        unlinkSync(anchoredTmp());
      } catch {
        // Best-effort temp cleanup.
      }
    }
    throw error;
  } finally {
    anchored?.close();
  }
}

interface AnchoredDir {
  /** Directory path bound to the verified directory object, not to a mutable pathname. */
  dirPath: string;
  close: () => void;
}

function parentIdentityMatches(parent: VerifiedParent, st: { dev: bigint; ino: bigint }): boolean {
  if (parent.parentIno === 0n || st.ino === 0n) return true;
  return st.dev === parent.parentDev && st.ino === parent.parentIno;
}

function directoryChangedError(): ApplicationWriteError {
  return new ApplicationWriteError(
    409,
    "workspace_error",
    "Target directory identity changed immediately before the file operation.",
  );
}

function assertPlainChildName(name: string): void {
  if (
    name.length === 0 ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0")
  ) {
    throw new ApplicationWriteError(
      409,
      "workspace_error",
      "Refusing a file operation on a non-plain file name.",
    );
  }
}

/**
 * Binds later file operations to the verified parent directory object.
 *
 * Node.js exposes no openat/renameat/unlinkat, so pathname operations can be
 * redirected if the parent folder is swapped for a symlink or junction between
 * the check and the operation. On Linux the returned path goes through
 * /proc/self/fd/<fd>, which the kernel resolves from the open directory
 * descriptor. On macOS and Windows the process synchronously changes into the
 * verified directory and uses "." relative paths: the working directory refers
 * to the directory object itself, so a later rename or replacement of the
 * pathname does not redirect it, and an identity check right after chdir
 * catches a swap that happened before it. All anchored operations are
 * synchronous, so no other JavaScript runs while the working directory differs.
 */
function anchorParentDir(parent: VerifiedParent): AnchoredDir {
  if (process.platform === "linux") {
    const dirFd = openSync(
      parent.parentRealPath,
      constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
    );
    const close = (): void => {
      try {
        closeSync(dirFd);
      } catch {
        // Best-effort fd close.
      }
    };
    try {
      const dirStat = fstatSync(dirFd, { bigint: true });
      if (!dirStat.isDirectory() || !parentIdentityMatches(parent, dirStat)) {
        throw directoryChangedError();
      }
      const procPath = `/proc/self/fd/${dirFd}`;
      const procStat = statSync(procPath, { bigint: true });
      if (!parentIdentityMatches(parent, procStat)) {
        throw directoryChangedError();
      }
      return { dirPath: procPath, close };
    } catch (error) {
      close();
      throw error;
    }
  }

  const previousCwd = process.cwd();
  try {
    process.chdir(parent.parentRealPath);
  } catch (error) {
    throw wrappedWriteError(
      409,
      "workspace_error",
      "Target folder could not be entered for a confined file operation.",
      error,
    );
  }
  const restore = (): void => {
    try {
      process.chdir(previousCwd);
    } catch {
      // Previous working directory vanished; nothing safer to restore.
    }
  };
  try {
    const here = statSync(".", { bigint: true });
    if (!here.isDirectory() || !parentIdentityMatches(parent, here)) {
      throw directoryChangedError();
    }
  } catch (error) {
    restore();
    throw error;
  }
  return { dirPath: ".", close: restore };
}

function withAnchoredParentDir<T>(parent: VerifiedParent, fn: (dirPath: string) => T): T {
  const anchored = anchorParentDir(parent);
  try {
    return fn(anchored.dirPath);
  } finally {
    anchored.close();
  }
}

function cleanupStagedTemp(staged: StagedTempFile | null): void {
  if (!staged) return;
  try {
    const tmpName = basename(staged.tmpPath);
    assertPlainChildName(tmpName);
    withAnchoredParentDir(staged.parent, (dirPath) => {
      const anchoredTmp = join(dirPath, tmpName);
      const st = lstatSync(anchoredTmp, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile()) return;
      // Only remove the temp file this writer staged.
      const own = staged.stagedIdentity;
      if (own.ino !== 0n && st.ino !== 0n && (st.dev !== own.dev || st.ino !== own.ino)) return;
      if (st.size !== BigInt(own.content.length)) return;
      let anchoredContent: Buffer;
      try {
        anchoredContent = readRegularFileNoFollow(anchoredTmp, MAX_TRACKER_BYTES, st);
      } catch {
        return;
      }
      if (Buffer.compare(anchoredContent, own.content) !== 0) return;
      unlinkSync(anchoredTmp);
    });
  } catch {
    // Already renamed or cleaned up, or the verified folder changed.
  }
}

function commitStagedTemp(options: {
  dataRoot: string;
  engineDir: string;
  staged: StagedTempFile;
}): void {
  const { staged } = options;
  const tmpName = basename(staged.tmpPath);
  assertPlainChildName(tmpName);
  assertPlainChildName(staged.targetName);
  const maxAttempts = process.platform === "win32" ? 4 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    verifyParentAndTargetSafe(
      options.dataRoot,
      options.engineDir,
      staged.parent,
      staged.targetName,
      staged.expectedTarget,
      staged.configuredPath,
    );
    try {
      // Both the staged temp and the destination are addressed through the
      // verified directory object, so a swapped parent path or junction cannot
      // redirect the rename (see anchorParentDir).
      withAnchoredParentDir(staged.parent, (dirPath) => {
        const anchoredTmp = join(dirPath, tmpName);
        const tmpLstat = lstatSync(anchoredTmp, { bigint: true });
        if (tmpLstat.isSymbolicLink() || !tmpLstat.isFile()) {
          throw new ApplicationWriteError(
            409,
            "workspace_error",
            "Staged temp file failed confinement check before rename.",
          );
        }
        const expectedStaged = staged.stagedIdentity;
        if (
          expectedStaged.ino !== 0n &&
          tmpLstat.ino !== 0n &&
          (tmpLstat.dev !== expectedStaged.dev || tmpLstat.ino !== expectedStaged.ino)
        ) {
          throw new ApplicationWriteError(
            409,
            "workspace_error",
            "Staged temp file was replaced before rename.",
          );
        }
        if (
          tmpLstat.size !== BigInt(expectedStaged.content.length) ||
          Buffer.compare(
            readRegularFileNoFollow(anchoredTmp, MAX_TRACKER_BYTES, tmpLstat),
            expectedStaged.content,
          ) !== 0
        ) {
          throw new ApplicationWriteError(
            409,
            "workspace_error",
            "Staged temp file changed before rename.",
          );
        }
        renameSync(anchoredTmp, join(dirPath, staged.targetName));
      });
      return;
    } catch (error) {
      const code = Reflect.get(Object(error), "code");
      const retryable =
        process.platform === "win32" &&
        attempt < maxAttempts &&
        (code === "EPERM" || code === "EACCES" || code === "EBUSY");
      if (!retryable) {
        if (code === "ENOENT") {
          // The staged temp or destination vanished during the commit race.
          if (error instanceof ApplicationWriteError) throw error;
          const vanished = new ApplicationWriteError(
            409,
            "workspace_error",
            "Staged temp file or destination disappeared before rename.",
          );
          vanished.fsCode = "ENOENT";
          throw vanished;
        }
        throw error;
      }
      sleepSync(15 * attempt);
    }
  }
}

/** Resolves a ledger path whose file is absent (missing). */
function missingLedgerTarget(
  dataRoot: string,
  engineDir: string,
  ledgerPath: string,
): ResolvedLedgerTarget {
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

/**
 * Reads a regular file through one non-blocking, no-follow descriptor, so a
 * path swapped for a named pipe after an lstat check can never block the
 * server, and a swapped symlink is refused. Throws ENOTFILE for non-regular files.
 */
function readRegularFileNoFollow(
  filePath: string,
  maxBytes: number,
  expected?: { dev: bigint; ino: bigint },
): Buffer {
  const fd = openForRead(filePath, true);
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      throw Object.assign(new Error("Not a regular file"), { code: "ENOTFILE" });
    }
    // The bytes must come from the same file the earlier lstat inspected.
    if (
      expected !== undefined &&
      expected.ino !== 0n &&
      st.ino !== 0n &&
      (st.dev !== expected.dev || st.ino !== expected.ino)
    ) {
      throw Object.assign(new Error("File was replaced"), { code: "ENOTFILE" });
    }
    return readBoundedFromFd(fd, maxBytes);
  } finally {
    closeSync(fd);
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
  let initialLedger: ReturnType<typeof lstatSync> | null;
  try {
    initialLedger = lstatSync(ledgerPath);
  } catch (error) {
    if (isMissing(error)) {
      return missingLedgerTarget(dataRoot, engineDir, ledgerPath);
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
    if (code === "ENOENT" && initialLedger?.isSymbolicLink()) {
      // A dangling status-log.tsv link cannot be replaced safely by a rename,
      // so status logging is refused permanently until the link is repaired.
      throw new ApplicationWriteError(
        409,
        "workspace_error",
        "Status ledger is a dangling link. Repair or remove status-log.tsv before changing statuses.",
      );
    }
    if (
      (code === "ENOENT" || code === "ENOTFILE" || code === "EOUTSIDE" || code === "ELOOP") &&
      initialLedger !== null &&
      initialLedger.isFile()
    ) {
      // The ledger was a regular file at lstat but vanished or became
      // non-regular before the verified read. Treat the race as a concurrent
      // change so recovery retries instead of leaving the journal pending.
      const raced = new ApplicationWriteError(
        409,
        "workspace_error",
        "Status ledger disappeared or became a non-regular file while staging.",
      );
      // ELOOP is listed as permanent for stable symlink loops, but here the
      // ledger was a regular file a moment ago, so the loop is a transient race.
      if (code !== "ELOOP" && code !== "EOUTSIDE") raced.fsCode = String(code);
      throw raced;
    }
    // A ledger that was already a directory, pipe, or other non-regular file is
    // a permanent workspace problem, not a race.
    throw error;
  }
  let afterLedger: ReturnType<typeof lstatSync> | null = null;
  if (initialLedger !== null && initialLedger.isFile()) {
    try {
      afterLedger = lstatSync(ledgerPath);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  if (
    initialLedger !== null &&
    initialLedger.isFile() &&
    (afterLedger === null || afterLedger.isSymbolicLink() || !afterLedger.isFile())
  ) {
    // The ledger was a regular file at the first check and is now a link.
    const raced = new ApplicationWriteError(
      409,
      "workspace_error",
      "Status ledger disappeared or became a non-regular file while staging.",
    );
    throw raced;
  }
  assertNotProtectedTarget(engineDir, details.realPath);
  return {
    realPath: details.realPath,
    expectedTarget: { dev: details.dev, ino: details.ino, content: details.buffer },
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

const DEFAULT_ENGINE_DIR = resolve(repoRootFromImport(import.meta.url), "engine");

/**
 * Computes the exact same lock directory path as engine/tracker-utils.mjs
 * trackerLockDirFor(), reading the prefix from engine/tracker-utils.mjs and
 * reusing engine/path-resolver.mjs canonicalizeTrackerPath and storedSpelling
 * so Windows SUBST drives and 8.3 %TEMP% paths match CLI tools byte-for-byte.
 */
export function computeTrackerLockDir(
  trackerPath: string,
  env: NodeJS.ProcessEnv = process.env,
  engineDir: string = DEFAULT_ENGINE_DIR,
): string {
  const lockPrefix = loadTrackerLockPrefix(engineDir);
  const canonicalPath = enginePathResolver.canonicalizeTrackerPath(trackerPath);
  const lockKey = createHash("sha256")
    .update(enginePathResolver.storedSpelling(canonicalPath))
    .digest("hex")
    .slice(0, 16);
  const tmpRoot = enginePathResolver.storedSpelling(realpathSync(tmpdir()));
  const fallback = join(tmpRoot, `${lockPrefix}${lockKey}.lock`);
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
  if (!basename(candidate).startsWith(lockPrefix)) return fallback;
  return candidate;
}

const TX_JOURNAL_NAME = ".applications-tx.json";
const TX_JOURNAL_ALT_NAME = ".applications-tx.alt.json";

/**
 * Journal file name beside the tracker. A configured tracker (or its ledger,
 * including symlink targets) may itself use the default or first alternate
 * journal name, so keep stepping until the name is distinct from every
 * configured and resolved source file.
 */
function journalNameFor(trackerPath: string): string {
  const ledgerPath = resolveStatusLogPath(trackerPath);
  const names = [basename(trackerPath), basename(ledgerPath)];
  for (const candidate of [trackerPath, ledgerPath]) {
    try {
      names.push(basename(realpathSync.native(candidate)));
    } catch {
      // Missing file: only the configured name matters.
    }
    try {
      names.push(basename(readlinkSync(candidate)));
    } catch {
      // Not a symlink or unreadable.
    }
  }
  const taken = new Set(names.map((n) => (process.platform === "win32" ? n.toLowerCase() : n)));
  const normalize = (n: string): string => (process.platform === "win32" ? n.toLowerCase() : n);
  // Also skip any candidate slot already occupied by a non-JSON workspace file
  // (for example an empty or >16 KiB former TSV ledger left behind after repairing a symlink).
  const parentDir = dirname(trackerPath);
  const occupiedByNonJournal = (name: string): boolean =>
    isNonJsonRegularFile(join(parentDir, name));
  const isAvailable = (name: string): boolean =>
    !taken.has(normalize(name)) && !occupiedByNonJournal(name);
  if (isAvailable(TX_JOURNAL_NAME)) return TX_JOURNAL_NAME;
  if (isAvailable(TX_JOURNAL_ALT_NAME)) return TX_JOURNAL_ALT_NAME;
  for (let i = 2; ; i += 1) {
    const candidate = `.applications-tx.alt-${i}.json`;
    if (isAvailable(candidate)) return candidate;
  }
}

/**
 * Returns true when filePath is a regular file (of any size) that is empty/whitespace
 * or whose first non-whitespace byte is not "{". Used so former TSV ledgers
 * (including >16 KiB or blank files) left in a journal slot are never quarantined
 * or overwritten as intent journals.
 */
function isNonJsonRegularFile(filePath: string, expected?: { dev: bigint; ino: bigint }): boolean {
  let fd: number | null = null;
  try {
    const st = lstatSync(filePath, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile()) return false;
    // Non-blocking, so a candidate swapped for a named pipe cannot freeze recovery.
    fd = openForRead(filePath, true);
    const fst = fstatSync(fd, { bigint: true });
    if (!fst.isFile()) return false;
    // The prefix must come from the same file the earlier checks inspected.
    const ref = expected ?? st;
    if (ref.ino !== 0n && fst.ino !== 0n && (ref.dev !== fst.dev || ref.ino !== fst.ino)) {
      return false;
    }
    const buf = Buffer.alloc(256);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n === 0) return true;
    const head = buf.subarray(0, n).toString("utf8").trimStart();
    return head.length === 0 || !head.startsWith("{");
  } catch (error) {
    // A vanished file is simply not a non-JSON occupant. Any other failure
    // (EACCES, EIO, EBUSY) means the contents are unknown: propagate it so
    // recovery retries instead of treating an unreadable former TSV ledger as
    // a journal and quarantining it.
    if (isMissing(error)) return false;
    throw error;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

const TX_JOURNAL_CANDIDATE_RE = /^\.applications-tx(?:\.alt(?:-\d+)?)?\.json$/;

/**
 * Finds all pending intent journal filenames in trackerParentReal (across
 * .applications-tx.json, .applications-tx.alt.json, and .applications-tx.alt-N.json),
 * excluding any file that is the configured or resolved tracker or ledger.
 */
function findPendingJournalNames(trackerParentReal: string, trackerPath: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(trackerParentReal);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const sourcePaths = [trackerPath, resolveStatusLogPath(trackerPath)];
  const candidates = entries.filter((name) => TX_JOURNAL_CANDIDATE_RE.test(name)).sort();
  const result: string[] = [];
  for (const name of candidates) {
    const candidatePath = join(trackerParentReal, name);
    let isSource = sourcePaths.some((sourcePath) => isSamePath(sourcePath, candidatePath));
    if (!isSource) {
      try {
        const jst = lstatSync(candidatePath, { bigint: true });
        for (const sourcePath of sourcePaths) {
          try {
            const sst = statSync(sourcePath, { bigint: true });
            if (
              isSamePath(realpathSync.native(sourcePath), realpathSync.native(candidatePath)) ||
              (sst.ino !== 0n && sst.dev === jst.dev && sst.ino === jst.ino)
            ) {
              isSource = true;
              break;
            }
          } catch {
            // Missing source file: nothing to compare.
          }
        }
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
    }
    if (!isSource) {
      // Never treat a non-JSON workspace file (such as an empty or >16 KiB
      // former TSV ledger left behind after repairing a ledger symlink) as a
      // pending intent journal.
      if (!isNonJsonRegularFile(candidatePath)) result.push(name);
    }
  }
  return result;
}

const STAGED_LEDGER_TMP_RE = /^\.[A-Za-z0-9._-]+\.\d+\.[0-9a-f-]{36}\.tmp$/;
const MAX_JOURNAL_BYTES = 16_384;
function isValidLedgerRow(row: string): boolean {
  if (row.includes("\r") || row.includes("\n")) return false;
  const parts = row.split("\t");
  if (parts.length !== 6) return false;
  const [num, date, from, to, source, note] = parts;
  if (!num || !/^[1-9]\d{0,15}$/.test(num)) return false;
  if (!date || !isValidIsoDate(date)) return false;
  if (!from || !to || source !== "web" || note === undefined) return false;
  return ![from, to, note].some((field) => CONTROL_CHARS_TEST.test(field));
}

/**
 * SHA-256 of a tracker row with its Notes cell blanked, so notes-only edits on
 * a row with a pending status intent preserve recovery proof for both the
 * pre-commit and post-commit tracker states.
 */
function rowCoreDigestV1(line: string, colmap: { notes?: number }): string {
  const parts = engineTracker.splitTrackerCells(line);
  if (colmap.notes !== undefined && colmap.notes < parts.length) {
    parts[colmap.notes] = "";
  }
  return sha256Hex(Buffer.from(parts.join("|"), "utf8"));
}

function rowCoreDigest(line: string, colmap: { notes?: number }): string {
  // Normalize an optional closing pipe and trailing empty cells so clearing
  // Notes on a row without a closing pipe never alters the core digest.
  const trimmed = line.trimEnd();
  const raw = trimmed.endsWith("|") ? trimmed.slice(0, -1) : trimmed;
  const parts = engineTracker.splitTrackerCells(raw);
  if (colmap.notes !== undefined && colmap.notes < parts.length) {
    parts[colmap.notes] = "";
  }
  while (parts.length > 0 && parts.at(-1) === "") parts.pop();
  return sha256Hex(Buffer.from(parts.join("|"), "utf8"));
}

const txJournalSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  trackerSha256: z.string().regex(/^[0-9a-f]{64}$/),
  beforeTrackerSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  targetAlias: z.string().min(1).max(64).optional(),
  trackerLineSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  beforeTrackerCoreSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  trackerCoreSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  ledgerName: z.literal("status-log.tsv"),
  ledgerRow: z.string().min(1).max(2048).refine(isValidLedgerRow, "invalid ledger row"),
  beforeLedgerSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .optional(),
  beforeLedgerBytesLen: z.number().int().min(0).max(MAX_TRACKER_BYTES).optional(),
  afterLedgerSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  stagedLedgerName: z.string().regex(STAGED_LEDGER_TMP_RE).optional(),
  stagedLedgerDev: z.string().regex(/^\d+$/).optional(),
  stagedLedgerIno: z.string().regex(/^\d+$/).optional(),
});

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeIntentJournal(options: {
  dataRoot: string;
  engineDir: string;
  parent: VerifiedParent;
  journalName: string;
  trackerSha256: string;
  beforeTrackerSha256: string;
  targetAlias: string;
  trackerLineSha256: string;
  beforeTrackerCoreSha256: string;
  trackerCoreSha256: string;
  ledgerRow: string;
  beforeLedgerSha256: string | null;
  beforeLedgerBytesLen: number;
  afterLedgerSha256: string;
  stagedLedgerName: string;
  stagedLedgerDev: string;
  stagedLedgerIno: string;
}) {
  const journalPath = join(options.parent.parentRealPath, options.journalName);

  try {
    const st = lstatSync(journalPath, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new ApplicationWriteError(
        409,
        "workspace_error",
        "Transaction journal path is not a regular file.",
      );
    }
    throw new ApplicationWriteError(
      409,
      "recovery_pending",
      "A transaction intent journal already exists; refusing to replace it.",
    );
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const journalObj = txJournalSchema.parse({
    version: 2,
    trackerSha256: options.trackerSha256,
    beforeTrackerSha256: options.beforeTrackerSha256,
    targetAlias: options.targetAlias,
    trackerLineSha256: options.trackerLineSha256,
    beforeTrackerCoreSha256: options.beforeTrackerCoreSha256,
    trackerCoreSha256: options.trackerCoreSha256,
    ledgerName: "status-log.tsv",
    ledgerRow: options.ledgerRow,
    beforeLedgerSha256: options.beforeLedgerSha256,
    beforeLedgerBytesLen: options.beforeLedgerBytesLen,
    afterLedgerSha256: options.afterLedgerSha256,
    stagedLedgerName: options.stagedLedgerName,
    stagedLedgerDev: options.stagedLedgerDev,
    stagedLedgerIno: options.stagedLedgerIno,
  });
  const payload = JSON.stringify(journalObj);
  const payloadBytes = Buffer.from(payload, "utf8");
  if (payloadBytes.length > MAX_JOURNAL_BYTES) {
    throw new ApplicationWriteError(
      500,
      "workspace_error",
      "Transaction intent journal exceeded maximum size before commit.",
    );
  }
  const staged = stageTempFileConfined({
    dataRoot: options.dataRoot,
    engineDir: options.engineDir,
    targetPath: journalPath,
    content: payloadBytes,
    mode: 0o600,
    parent: options.parent,
    expectedTarget: null,
  });
  // Capture creation-time identity directly from the open descriptor (staged
  // file for hard link, or newly opened fd for exclusive-create fallback),
  // avoiding any post-publication pathname stat.
  let publishedIdentity: { dev: bigint; ino: bigint; content: Buffer } = {
    dev: staged.stagedIdentity.dev,
    ino: staged.stagedIdentity.ino,
    content: payloadBytes,
  };
  try {
    // Publish with a hard link, which fails with EEXIST if anything already
    // occupies the journal path, so an intent that appears after the earlier
    // check is never replaced. The staged file's own identity is recorded.
    withAnchoredParentDir(options.parent, (dirPath) => {
      const tmpName = basename(staged.tmpPath);
      assertPlainChildName(tmpName);
      assertPlainChildName(options.journalName);
      try {
        linkSync(join(dirPath, tmpName), join(dirPath, options.journalName));
      } catch (error) {
        const code = Reflect.get(Object(error), "code");
        if (code === "EEXIST") {
          throw new ApplicationWriteError(
            409,
            "recovery_pending",
            "A transaction intent journal appeared during the save; refusing to replace it.",
          );
        }
        if (
          !["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK", "EISDIR"].includes(
            String(code),
          )
        ) {
          throw error;
        }
        // Filesystems without hard links (exFAT, FAT32, some network shares):
        // create the journal exclusively instead, so an existing intent is
        // still never replaced.
        let fd: number;
        try {
          fd = openSync(
            join(dirPath, options.journalName),
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
            0o600,
          );
        } catch (openErr) {
          if (Reflect.get(Object(openErr), "code") === "EEXIST") {
            throw new ApplicationWriteError(
              409,
              "recovery_pending",
              "A transaction intent journal appeared during the save; refusing to replace it.",
            );
          }
          throw openErr;
        }
        try {
          const fdStat = fstatSync(fd, { bigint: true });
          let written = 0;
          while (written < payloadBytes.length) {
            written += writeSync(fd, payloadBytes, written, payloadBytes.length - written);
          }
          fsyncSync(fd);
          publishedIdentity = {
            dev: fdStat.dev,
            ino: fdStat.ino,
            content: payloadBytes,
          };
        } finally {
          closeSync(fd);
        }
      }
    });
  } finally {
    cleanupStagedTemp(staged);
  }
  return {
    path: journalPath,
    identity: publishedIdentity,
  };
}

const TX_JOURNAL_QUARANTINE_PREFIX = ".applications-tx.unresolved.";

/**
 * Verifies that a staged temp file matches BOTH the recorded content hash AND
 * the creation-time file identity (dev/ino) stored in the journal, so a
 * replacement file with identical bytes is never removed.
 */
function stagedOwnedIdentity(
  stagedPath: string,
  afterLedgerSha256: string | undefined,
  stagedLedgerDev: string | undefined,
  stagedLedgerIno: string | undefined,
): { dev: bigint; ino: bigint; content: Buffer } | null {
  if (
    afterLedgerSha256 === undefined ||
    stagedLedgerDev === undefined ||
    stagedLedgerIno === undefined
  ) {
    return null;
  }
  const expectedDev = BigInt(stagedLedgerDev);
  const expectedIno = BigInt(stagedLedgerIno);
  try {
    const st = lstatSync(stagedPath, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile() || st.size > BigInt(MAX_TRACKER_BYTES)) return null;
    if (expectedIno !== 0n && st.ino !== 0n && (st.dev !== expectedDev || st.ino !== expectedIno)) {
      return null;
    }
    const content = readRegularFileNoFollow(stagedPath, MAX_TRACKER_BYTES, st);
    if (sha256Hex(content) !== afterLedgerSha256) return null;
    return { dev: st.dev, ino: st.ino, content };
  } catch {
    return null;
  }
}

function quarantineJournal(
  parent: VerifiedParent,
  journalPath: string,
  expected?: { dev: bigint; ino: bigint; content?: Buffer },
  recheckJsonPrefix = false,
): void {
  const name = basename(journalPath);
  assertPlainChildName(name);
  const quarantineName = TX_JOURNAL_QUARANTINE_PREFIX + randomUUID() + ".json";
  withAnchoredParentDir(parent, (dirPath) => {
    const child = join(dirPath, name);
    let cst;
    try {
      cst = lstatSync(child, { bigint: true });
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    if (cst.isSymbolicLink() || !cst.isFile()) return;
    if (expected !== undefined) {
      // Only move the exact file this recovery inspected.
      if (
        expected.ino !== 0n &&
        cst.ino !== 0n &&
        (cst.dev !== expected.dev || cst.ino !== expected.ino)
      ) {
        return;
      }
      if (expected.content !== undefined) {
        if (cst.size !== BigInt(expected.content.length)) return;
        let childContent: Buffer;
        try {
          childContent = readRegularFileNoFollow(
            child,
            Math.max(MAX_TRACKER_BYTES, MAX_JOURNAL_BYTES),
            cst,
          );
        } catch (error) {
          if (isMissing(error) || Reflect.get(Object(error), "code") === "ENOTFILE") return;
          throw error;
        }
        if (Buffer.compare(childContent, expected.content) !== 0) return;
      }
    }
    if (recheckJsonPrefix) {
      // Recheck the prefix on the anchored file right before the rename, so an
      // in-place rewrite from JSON to a non-JSON file (same inode) is never moved.
      let prefix: Buffer;
      try {
        // Non-blocking, so a file swapped for a named pipe cannot freeze recovery.
        const pfd = openForRead(child, true);
        try {
          const pst = fstatSync(pfd, { bigint: true });
          if (
            !pst.isFile() ||
            (cst.ino !== 0n && pst.ino !== 0n && (pst.dev !== cst.dev || pst.ino !== cst.ino))
          ) {
            return;
          }
          const buf = Buffer.alloc(256);
          const n = readSync(pfd, buf, 0, buf.length, 0);
          prefix = buf.subarray(0, n);
        } finally {
          closeSync(pfd);
        }
      } catch (error) {
        if (isMissing(error)) return;
        throw error;
      }
      const head = prefix.toString("utf8").trimStart();
      if (head.length === 0 || !head.startsWith("{")) return;
    }
    // Rename moves the stale intent aside without needing hard links. The
    // destination name is unique, so nothing is replaced.
    renameSync(child, join(dirPath, quarantineName));
    console.warn(
      "[applications] Moved an unresolved transaction journal aside to " +
        quarantineName +
        " for inspection. Status changes continue normally.",
    );
  });
}

function unlinkVerifiedFile(
  parent: VerifiedParent,
  filePath: string,
  expected: { dev: bigint; ino: bigint; content: Buffer } | undefined,
  propagateErrors: boolean,
): void {
  try {
    const name = basename(filePath);
    assertPlainChildName(name);
    // Anchor to the directory identity verified earlier in this operation, so a
    // path swap since then makes the anchored open fail closed instead of
    // redirecting the unlink to a same-named file elsewhere.
    withAnchoredParentDir(parent, (dirPath) => {
      const child = join(dirPath, name);
      let cst;
      try {
        cst = lstatSync(child, { bigint: true });
      } catch (error) {
        if (isMissing(error)) return;
        throw error;
      }
      if (cst.isSymbolicLink() || !cst.isFile()) return;
      if (expected !== undefined) {
        // Only delete the exact file this operation wrote or read.
        if (
          expected.ino !== 0n &&
          cst.ino !== 0n &&
          (cst.dev !== expected.dev || cst.ino !== expected.ino)
        ) {
          return;
        }
        if (cst.size !== BigInt(expected.content.length)) return;
        let childContent: Buffer;
        try {
          childContent = readRegularFileNoFollow(
            child,
            Math.max(MAX_TRACKER_BYTES, MAX_JOURNAL_BYTES),
            cst,
          );
        } catch (error) {
          if (isMissing(error) || Reflect.get(Object(error), "code") === "ENOTFILE") return;
          throw error;
        }
        if (Buffer.compare(childContent, expected.content) !== 0) return;
      }
      unlinkSync(child);
    });
  } catch (error) {
    if (propagateErrors && !isMissing(error)) throw error;
  }
}

function unlinkQuietly(
  parent: VerifiedParent,
  filePath: string,
  expected?: { dev: bigint; ino: bigint; content: Buffer },
): void {
  unlinkVerifiedFile(parent, filePath, expected, false);
}

function unlinkJournalOrThrow(
  parent: VerifiedParent,
  filePath: string,
  expected?: { dev: bigint; ino: bigint; content: Buffer },
): void {
  unlinkVerifiedFile(parent, filePath, expected, true);
}

/**
 * Recovers an interrupted two-file commit if a prior process crashed between
 * renaming applications.md and renaming status-log.tsv. Must run under the
 * shared tracker lock.
 */
function recoverInterruptedTransaction(options: {
  dataRoot: string;
  engineDir: string;
  trackerPath: string;
  trackerParentReal: string;
  states: readonly CanonicalState[];
}): void {
  let journalParent: VerifiedParent;
  try {
    const parentReal = realpathSync.native(options.trackerParentReal);
    if (!isReallyInsideDataRoot(options.dataRoot, parentReal)) return;
    assertNotProtectedTarget(options.engineDir, parentReal);
    const pst = statSync(parentReal, { bigint: true });
    if (!pst.isDirectory()) return;
    journalParent = { parentRealPath: parentReal, parentDev: pst.dev, parentIno: pst.ino };
  } catch (error) {
    // A missing folder means there is nothing to recover. Any other error is
    // transient or unexpected and must reach the retry coordinator.
    if (isMissing(error)) return;
    throw error;
  }
  const pendingNames = findPendingJournalNames(journalParent.parentRealPath, options.trackerPath);
  for (const journalName of pendingNames) {
    recoverSingleJournal({
      ...options,
      journalParent,
      journalPath: join(journalParent.parentRealPath, journalName),
    });
  }
}

function recoverSingleJournal(options: {
  dataRoot: string;
  engineDir: string;
  trackerPath: string;
  trackerParentReal: string;
  states: readonly CanonicalState[];
  journalParent: VerifiedParent;
  journalPath: string;
}): void {
  const { journalParent, journalPath } = options;
  let journalBytes: Buffer;
  let journalIdentity: { dev: bigint; ino: bigint; content: Buffer } | undefined;
  try {
    const st = lstatSync(journalPath, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile()) {
      return;
    }
    if (st.size > BigInt(MAX_JOURNAL_BYTES)) {
      // Never move a non-JSON workspace file (such as an oversized former TSV
      // ledger) aside. Inspect the prefix first; a read failure propagates.
      if (isNonJsonRegularFile(journalPath, st)) return;
      // Not a journal this writer could have produced. Move it aside so it
      // cannot block every later status change, but only if it is still the
      // same file that was just inspected.
      quarantineJournal(journalParent, journalPath, { dev: st.dev, ino: st.ino }, true);
      return;
    }
    // Read through one descriptor so the bytes and the identity describe the
    // same file, with a hard size cap enforced on that descriptor.
    // Non-blocking, so a candidate swapped for a named pipe cannot freeze recovery.
    const jfd = openForRead(journalPath, true);
    try {
      const fst = fstatSync(jfd, { bigint: true });
      if (!fst.isFile() || fst.size > BigInt(MAX_JOURNAL_BYTES)) return;
      // The journal bytes must come from the same file the lstat inspected.
      if (st.ino !== 0n && fst.ino !== 0n && (st.dev !== fst.dev || st.ino !== fst.ino)) return;
      const buf = Buffer.alloc(MAX_JOURNAL_BYTES + 1);
      let total = 0;
      while (total < buf.length) {
        const n = readSync(jfd, buf, total, buf.length - total, total);
        if (n === 0) break;
        total += n;
      }
      if (total > MAX_JOURNAL_BYTES) return;
      journalBytes = buf.subarray(0, total);
      journalIdentity = { dev: fst.dev, ino: fst.ino, content: journalBytes };
    } finally {
      closeSync(jfd);
    }
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }

  // Check the bytes read from the recovery descriptor itself, so a candidate
  // replaced by a small non-JSON workspace file after discovery is never moved.
  const journalHead = journalBytes.toString("utf8").trimStart();
  if (journalHead.length === 0 || !journalHead.startsWith("{")) return;

  let parsed;
  try {
    parsed = txJournalSchema.safeParse(JSON.parse(journalBytes.toString("utf8")));
  } catch {
    // Preserve malformed intent journals for inspection instead of deleting them.
    quarantineJournal(journalParent, journalPath, journalIdentity);
    return;
  }
  if (!parsed.success) {
    quarantineJournal(journalParent, journalPath, journalIdentity);
    return;
  }

  const journal = parsed.data;
  const stagedPath =
    journal.stagedLedgerName && STAGED_LEDGER_TMP_RE.test(journal.stagedLedgerName)
      ? join(options.trackerParentReal, journal.stagedLedgerName)
      : null;

  const trackerDetails = readConfinedRegularFileDetails(
    options.dataRoot,
    options.trackerPath,
    MAX_TRACKER_BYTES,
  );
  const trackerText = decodeUtf8Strict(trackerDetails.buffer, "applications.md");
  const trackerPlainLines = splitPreservingEol(trackerText).map((seg) => seg.text);
  const currentTrackerSha = sha256Hex(trackerDetails.buffer);
  const parsedTrackerRows =
    journal.targetAlias !== undefined ? extractTrackerTableRows(trackerPlainLines).rows : [];
  const matchedRow =
    journal.targetAlias !== undefined
      ? parsedTrackerRows.find((r) => r.alias === journal.targetAlias)
      : undefined;
  const matchedLine =
    matchedRow !== undefined ? (trackerPlainLines[matchedRow.lineIdx] ?? "") : null;
  const matchedCoreCandidates: string[] =
    matchedRow !== undefined && matchedLine !== null
      ? journal.version === 1
        ? [
            rowCoreDigestV1(matchedLine, matchedRow.colmap),
            rowCoreDigest(matchedLine, matchedRow.colmap),
          ]
        : [rowCoreDigest(matchedLine, matchedRow.colmap)]
      : [];

  const trackerStillAtPreEdit =
    (journal.beforeTrackerSha256 !== undefined &&
      currentTrackerSha === journal.beforeTrackerSha256 &&
      currentTrackerSha !== journal.trackerSha256) ||
    (matchedCoreCandidates.length > 0 &&
      journal.beforeTrackerCoreSha256 !== undefined &&
      journal.trackerCoreSha256 !== undefined &&
      journal.beforeTrackerCoreSha256 !== journal.trackerCoreSha256 &&
      matchedCoreCandidates.includes(journal.beforeTrackerCoreSha256));

  if (trackerStillAtPreEdit) {
    // The tracker holds its pre-edit state (or only notes changed on the row).
    // Only drop the intent when the ledger is also still at its recorded
    // baseline; propagate any ledger read/confinement error so a transient
    // failure never quarantines valid recovery evidence.
    const ledgerPath = resolveStatusLogPath(options.trackerPath);
    const ledgerTarget = resolveConfinedLedgerTarget(
      options.dataRoot,
      options.engineDir,
      ledgerPath,
    );
    if (!isSamePath(ledgerTarget.parent.parentRealPath, journalParent.parentRealPath)) {
      throw new ApplicationWriteError(
        409,
        "workspace_error",
        "The status ledger resolves to a different folder than the tracker during recovery.",
      );
    }
    const ledgerBytes = ledgerTarget.expectedTarget?.content ?? null;
    const ledgerAtBaseline =
      (journal.beforeLedgerSha256 === null && ledgerBytes === null) ||
      (typeof journal.beforeLedgerSha256 === "string" &&
        ledgerBytes !== null &&
        sha256Hex(ledgerBytes) === journal.beforeLedgerSha256) ||
      (journal.beforeLedgerSha256 === undefined && ledgerBytes === null);
    if (ledgerAtBaseline) {
      const owned =
        stagedPath !== null
          ? stagedOwnedIdentity(
              stagedPath,
              journal.afterLedgerSha256,
              journal.stagedLedgerDev,
              journal.stagedLedgerIno,
            )
          : null;
      if (stagedPath !== null && owned !== null) {
        unlinkQuietly(journalParent, stagedPath, owned);
      }
      unlinkJournalOrThrow(journalParent, journalPath, journalIdentity);
    } else {
      quarantineJournal(journalParent, journalPath, journalIdentity);
    }
    return;
  }
  let trackerOutcome: "committed" | "unresolved" =
    currentTrackerSha === journal.trackerSha256 ? "committed" : "unresolved";
  if (trackerOutcome !== "committed" && matchedRow !== undefined) {
    const lineDigestMatches =
      journal.trackerLineSha256 !== undefined &&
      sha256Hex(Buffer.from(trackerPlainLines[matchedRow.lineIdx] ?? "", "utf8")) ===
        journal.trackerLineSha256;
    const coreDigestMatches =
      matchedCoreCandidates.length > 0 &&
      journal.trackerCoreSha256 !== undefined &&
      journal.trackerCoreSha256 !== journal.beforeTrackerCoreSha256 &&
      matchedCoreCandidates.includes(journal.trackerCoreSha256);
    // Only durable evidence decides the outcome: the committed tracker bytes,
    // the committed target line, or the committed non-notes columns (when a
    // notes-only edit happened while ledger recovery was pending).
    if (lineDigestMatches || coreDigestMatches) {
      trackerOutcome = "committed";
    }
  }
  if (trackerOutcome === "unresolved") {
    // Cannot prove whether the tracker commit landed, and later edits will not
    // make it provable. Never append on a guess, and move the stale intent
    // aside so it cannot block every later status change.
    quarantineJournal(journalParent, journalPath, journalIdentity);
    return;
  }
  const trackerMatches = trackerOutcome === "committed";

  let verifiedLedgerBase: string | null = null;
  if (trackerMatches) {
    const ledgerPath = resolveStatusLogPath(options.trackerPath);
    const ledgerTarget = resolveConfinedLedgerTarget(
      options.dataRoot,
      options.engineDir,
      ledgerPath,
    );
    if (!isSamePath(ledgerTarget.parent.parentRealPath, journalParent.parentRealPath)) {
      throw new ApplicationWriteError(
        409,
        "workspace_error",
        "The status ledger resolves to a different folder than the tracker during recovery.",
      );
    }
    verifiedLedgerBase = basename(ledgerTarget.realPath);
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
        "Tracker and status ledger resolve to the same file during recovery.",
      );
    }

    const existingBytes = ledgerTarget.expectedTarget?.content ?? null;
    const alreadyCommittedByHash =
      journal.afterLedgerSha256 !== undefined &&
      existingBytes !== null &&
      sha256Hex(existingBytes) === journal.afterLedgerSha256;
    const stillAtBaseline =
      (journal.beforeLedgerSha256 === null && existingBytes === null) ||
      (typeof journal.beforeLedgerSha256 === "string" &&
        existingBytes !== null &&
        sha256Hex(existingBytes) === journal.beforeLedgerSha256);
    // Strip only CR (never trailing tabs, since TSV rows end with a tab before empty note).
    // When beforeLedgerBytesLen is recorded, inspect ONLY bytes appended after the pre-commit baseline
    // so an earlier same-day identical transition cannot mask a missing append.
    // Legacy journals without a recorded baseline length fall back to scanning the whole ledger.
    let appendedTailText = ledgerTarget.existingContent ?? "";
    let baselinePrefixIntact = true;
    if (journal.beforeLedgerBytesLen !== undefined) {
      const baselineLen = journal.beforeLedgerBytesLen;
      if (existingBytes === null || existingBytes.length < baselineLen) {
        // The ledger shrank below its recorded baseline, so offsets are meaningless.
        appendedTailText = "";
        baselinePrefixIntact = false;
      } else {
        appendedTailText = existingBytes.subarray(baselineLen).toString("utf8");
        // An offset without a recorded baseline digest cannot verify the prefix.
        baselinePrefixIntact =
          typeof journal.beforeLedgerSha256 === "string" &&
          sha256Hex(existingBytes.subarray(0, baselineLen)) === journal.beforeLedgerSha256;
      }
      if (baselineLen === 0 && journal.beforeLedgerSha256 === null) {
        baselinePrefixIntact = true;
      }
    }
    // If the baseline ended mid-line, bytes after it continue that line and are
    // not a new ledger row.
    let baselineEndedMidLine = false;
    if (
      journal.beforeLedgerBytesLen !== undefined &&
      journal.beforeLedgerBytesLen > 0 &&
      existingBytes !== null &&
      existingBytes.length >= journal.beforeLedgerBytesLen &&
      existingBytes[journal.beforeLedgerBytesLen - 1] !== 0x0a
    ) {
      baselineEndedMidLine = true;
    }
    // Writers insert a newline before appending, so a tail that starts with a
    // line break begins a real new row. Only skip a continuation fragment.
    if (
      baselineEndedMidLine &&
      !appendedTailText.startsWith("\n") &&
      !appendedTailText.startsWith("\r\n")
    ) {
      const nl = appendedTailText.indexOf("\n");
      appendedTailText = nl === -1 ? "" : appendedTailText.slice(nl + 1);
    }
    // Use the shared ledger parser so calendar dates and canonical state
    // aliases/casing are resolved identically to readApplicationsWorkspace.
    const intentEvent = parseStatusLogText(journal.ledgerRow, options.states).events[0];
    if (intentEvent === undefined) {
      quarantineJournal(journalParent, journalPath, journalIdentity);
      return;
    }
    const appendedEvents = parseStatusLogText(appendedTailText, options.states).events;
    const sameCanonicalTransition = (ev: ParsedStatusEvent): boolean =>
      ev.num === intentEvent.num &&
      ev.fromState === intentEvent.fromState &&
      ev.toState === intentEvent.toState;
    const alreadyCommittedByLine =
      !stillAtBaseline &&
      journal.beforeLedgerBytesLen !== undefined &&
      baselinePrefixIntact &&
      appendedEvents.some((ev) => sameCanonicalTransition(ev) && ev.date === intentEvent.date);
    const ambiguousLaterMatch =
      !alreadyCommittedByHash &&
      !alreadyCommittedByLine &&
      !stillAtBaseline &&
      baselinePrefixIntact &&
      appendedEvents.some((ev) => sameCanonicalTransition(ev) && ev.date !== intentEvent.date);
    if (ambiguousLaterMatch) {
      quarantineJournal(journalParent, journalPath, journalIdentity);
      return;
    }
    // Without a verified baseline, an identical transition anywhere in the ledger
    // may be an older same-day event, so it cannot prove this append landed.
    const baselineUnverified = journal.beforeLedgerBytesLen === undefined || !baselinePrefixIntact;
    const baselineRewritten =
      !stillAtBaseline &&
      baselineUnverified &&
      (journal.beforeLedgerBytesLen !== undefined ||
        appendedEvents.some((ev) => sameCanonicalTransition(ev)));
    if (!alreadyCommittedByHash && !alreadyCommittedByLine && baselineRewritten) {
      // The ledger no longer starts with the recorded baseline, so offsets cannot
      // prove whether the append landed. Move the intent aside for manual
      // inspection instead of appending a possible duplicate or blocking saves.
      quarantineJournal(journalParent, journalPath, journalIdentity);
      return;
    }

    if (!alreadyCommittedByHash && !alreadyCommittedByLine) {
      const updatedLedger = buildUpdatedLedgerContent(
        ledgerTarget.existingContent,
        journal.ledgerRow,
      );
      if (Buffer.byteLength(updatedLedger, "utf8") > MAX_TRACKER_BYTES) {
        throw new ApplicationWriteError(
          413,
          "file_too_large",
          "Recovered status ledger would exceed the 16 MB workspace limit.",
        );
      }
      const stagedRecovery = stageTempFileConfined({
        dataRoot: options.dataRoot,
        engineDir: options.engineDir,
        targetPath: ledgerTarget.realPath,
        configuredPath: ledgerPath,
        content: updatedLedger,
        mode: ledgerTarget.mode || 0o600,
        parent: ledgerTarget.parent,
        expectedTarget: ledgerTarget.expectedTarget,
      });
      try {
        commitStagedTemp({
          dataRoot: options.dataRoot,
          engineDir: options.engineDir,
          staged: stagedRecovery,
        });
      } catch (error) {
        cleanupStagedTemp(stagedRecovery);
        // Retain .applications-tx.json so a subsequent write can retry recovery.
        throw error;
      }
    }
  }

  // Only remove the intent journal and verified staged temp after recovery succeeds or is no longer needed.
  const ledgerPrefix = `.${safeTmpStem(verifiedLedgerBase ?? "status-log.tsv")}.`;
  if (stagedPath !== null && basename(stagedPath).startsWith(ledgerPrefix)) {
    try {
      const st = lstatSync(stagedPath);
      if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_TRACKER_BYTES) {
        // Only remove the temp file this transaction staged: both its identity
        // and its bytes match what the journal recorded at creation.
        const owned = stagedOwnedIdentity(
          stagedPath,
          journal.afterLedgerSha256,
          journal.stagedLedgerDev,
          journal.stagedLedgerIno,
        );
        if (owned !== null) {
          unlinkQuietly(journalParent, stagedPath, owned);
        }
      }
    } catch {
      // Already cleaned up.
    }
  }
  unlinkJournalOrThrow(journalParent, journalPath, journalIdentity);
}

/** True when the configured tracker path is confined inside dataRoot and not protected. */
export function isWorkspaceTrackerWritable(options: {
  dataRoot: string;
  engineDir: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  try {
    const trackerRes = resolveConfinedTrackerPath({
      dataRoot: options.dataRoot,
      engineDir: options.engineDir,
      ...(options.env ? { env: options.env } : {}),
    });
    if (trackerRes.kind !== "ok" || !trackerRes.exists) return false;
    const realPath = realpathSync.native(trackerRes.path);
    if (!isReallyInsideDataRoot(options.dataRoot, realPath)) return false;
    assertNotProtectedTarget(options.engineDir, realPath);
    const configuredParentReal = realpathSync.native(dirname(resolve(trackerRes.path)));
    const realParent = realpathSync.native(dirname(realPath));
    return isSamePath(configuredParentReal, realParent);
  } catch {
    return false;
  }
}

/**
 * Acquires the shared CLI tracker lock and replays any interrupted two-file
 * commit left in .applications-tx.json. Safe to call on server startup.
 */
export async function recoverPendingApplicationTransaction(options: {
  dataRoot: string;
  engineDir: string;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  // Unlike the writable preflight, transient filesystem errors propagate so the
  // server's retry coordinator can try recovery again instead of assuming there
  // is nothing to recover.
  const trackerRes = resolveConfinedTrackerPath({
    dataRoot: options.dataRoot,
    engineDir: options.engineDir,
    ...(options.env ? { env: options.env } : {}),
  });
  if (trackerRes.kind !== "ok" || !trackerRes.exists) return;
  {
    const realPath = realpathSync.native(trackerRes.path);
    if (!isReallyInsideDataRoot(options.dataRoot, realPath)) return;
    assertNotProtectedTarget(options.engineDir, realPath);
    const configuredParentReal = realpathSync.native(dirname(resolve(trackerRes.path)));
    const realParent = realpathSync.native(dirname(realPath));
    if (!isSamePath(configuredParentReal, realParent)) return;
  }
  const trackerParentReal = realpathSync.native(dirname(realpathSync.native(trackerRes.path)));
  if (findPendingJournalNames(trackerParentReal, trackerRes.path).length === 0) return;
  const lockDir = computeTrackerLockDir(
    trackerRes.path,
    options.env ?? process.env,
    options.engineDir,
  );
  const lock = await engineDirLock.acquireDirLock(lockDir, {
    timeoutMs: 10_000,
    retryMs: 50,
    staleMs: 10 * 60_000,
    owner: { source: "web" },
  });
  try {
    recoverInterruptedTransaction({
      dataRoot: options.dataRoot,
      engineDir: options.engineDir,
      trackerPath: trackerRes.path,
      trackerParentReal,
      states: loadCanonicalStates(options.engineDir),
    });
  } finally {
    try {
      lock.release();
    } catch {
      // Best-effort lock release.
    }
  }
}

export interface UpdateApplicationFileOptions {
  dataRoot: string;
  engineDir: string;
  env?: NodeJS.ProcessEnv;
  input: ApplicationUpdateInput;
  now?: () => Date;
  /** Test-only hook invoked right before tracker rename. */
  onBeforeTrackerWrite?: () => void;
  /** Test-only hook invoked right after tracker rename and before ledger rename. */
  onBeforeLedgerWrite?: () => void;
}

export interface UpdateApplicationFileResult {
  resolvedId: string;
  resolvedAlias: string;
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

  const lockDir = computeTrackerLockDir(
    trackerRes.path,
    options.env ?? process.env,
    options.engineDir,
  );
  let lock;
  try {
    lock = await engineDirLock.acquireDirLock(lockDir, {
      timeoutMs: 10_000,
      retryMs: 50,
      staleMs: 10 * 60_000,
      owner: { source: "web" },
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

    // Complete any interrupted two-file commit left by a crashed process.
    let notesRecoveryError: unknown = null;
    try {
      recoverInterruptedTransaction({
        dataRoot: options.dataRoot,
        engineDir: options.engineDir,
        trackerPath: trackerRes.path,
        trackerParentReal: trackerDetails.parentRealPath,
        states,
      });
    } catch (error) {
      // Status changes always surface a recovery failure. A notes-only save may
      // continue only when no intent journal is left, or when the pending intent
      // belongs to a different row, so rewriting this row cannot destroy the
      // evidence recovery needs.
      if (options.input.status !== undefined) throw error;
      notesRecoveryError = error;
    }

    const originalContent = decodeUtf8Strict(trackerDetails.buffer, "applications.md");
    const segments = splitPreservingEol(originalContent);
    const plainLines = segments.map((seg) => seg.text);
    const { rows: editableRows } = extractTrackerTableRows(plainLines);

    const targetId = options.input.id;
    if (BARE_NUMBER_RE.test(targetId)) {
      const targetNum = Number.parseInt(targetId, 10);
      const sameNum = editableRows.filter((row) => row.num === targetNum);
      if (sameNum.length > 1 || sameNum.some((row) => row.duplicateNum)) {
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
    if (notesRecoveryError !== null) {
      const pendingNames = findPendingJournalNames(trackerDetails.parentRealPath, trackerRes.path);
      for (const pendingName of pendingNames) {
        const pendingPath = join(trackerDetails.parentRealPath, pendingName);
        let pendingRaw: string | null = null;
        try {
          const pst = lstatSync(pendingPath, { bigint: true });
          if (pst.isFile() && !pst.isSymbolicLink() && pst.size <= MAX_JOURNAL_BYTES) {
            pendingRaw = readRegularFileNoFollow(pendingPath, MAX_JOURNAL_BYTES, pst).toString(
              "utf8",
            );
          } else {
            pendingRaw = "";
          }
        } catch (error) {
          if (!isMissing(error)) throw notesRecoveryError;
        }
        if (pendingRaw !== null) {
          let safeForNotesOnly = false;
          try {
            const parsedPending = txJournalSchema.safeParse(JSON.parse(pendingRaw));
            if (parsedPending.success) {
              const pendingNum = parsedPending.data.ledgerRow.split("\t")[0];
              const otherRow =
                pendingNum !== String(target.num) &&
                (parsedPending.data.targetAlias === undefined ||
                  parsedPending.data.targetAlias !== target.alias);
              // A journal that records only whole-file tracker hashes loses its
              // only recovery proof when any other row is rewritten. Allow an
              // other-row notes save only when row-level evidence (the target
              // alias plus its line or core digest) survives that save.
              // Both the pre-edit and the committed row states must be provable
              // from row-level digests, because rewriting another row changes
              // the whole-file hashes. A post-edit line digest alone cannot
              // prove the pre-edit state.
              const hasRowLevelEvidence =
                parsedPending.data.targetAlias !== undefined &&
                parsedPending.data.beforeTrackerCoreSha256 !== undefined &&
                parsedPending.data.trackerCoreSha256 !== undefined;
              // Only version 2 journals use closing-pipe-normalized non-notes digests
              // that remain invariant even when clearing Notes on a pipe-less row.
              const preservesSameRowEvidence =
                parsedPending.data.version === 2 &&
                parsedPending.data.beforeTrackerCoreSha256 !== undefined &&
                parsedPending.data.trackerCoreSha256 !== undefined;
              safeForNotesOnly =
                (otherRow && hasRowLevelEvidence) || (!otherRow && preservesSameRowEvidence);
            }
          } catch {
            safeForNotesOnly = false;
          }
          if (!safeForNotesOnly) throw notesRecoveryError;
        }
      }
    }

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
    if (target.uneditableRow) {
      throw new ApplicationWriteError(
        409,
        "uneditable_row",
        "This row contains an escaped pipe or mismatched column count and cannot be edited safely in place.",
      );
    }

    const rowColmap = target.colmap;
    if (options.input.status !== undefined && rowColmap.status === undefined) {
      throw new ApplicationWriteError(409, "missing_column", "Tracker table has no Status column.");
    }
    if (options.input.notes !== undefined && rowColmap.notes === undefined) {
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
    const neededLen = Math.max(rowColmap.status ?? 0, rowColmap.notes ?? 0) + 1;
    while (parts.length < neededLen) parts.push("");

    const prevCanonical = resolveCanonicalState(target.statusRaw, states);
    let trackerChanged = false;
    let canonicalStatusChanged = false;
    let movedAnnotation = "";

    if (nextCanonical !== null && rowColmap.status !== undefined) {
      const currentCell = (parts[rowColmap.status] ?? "").trim();
      const prevEffective = prevCanonical?.label ?? target.statusRaw.trim();
      canonicalStatusChanged = prevEffective !== nextCanonical.label;
      if (canonicalStatusChanged && target.duplicateNum) {
        throw new ApplicationWriteError(
          409,
          "ambiguous_row",
          "Cannot change status on a row that shares a duplicate tracker number because status-log.tsv identifies applications by number. Notes-only edits are still allowed.",
        );
      }
      if (currentCell !== nextCanonical.label) {
        if (target.duplicateNum) {
          throw new ApplicationWriteError(
            409,
            "ambiguous_row",
            "Cannot rewrite the Status cell on a row that shares a duplicate tracker number. Notes-only edits are still allowed.",
          );
        }
        if (rowColmap.notes === undefined && statusTextAfterDate(target.statusRaw)) {
          throw new ApplicationWriteError(
            409,
            "missing_column",
            "This tracker table has no Notes column, so changing a status with a legacy annotation would lose that text. Add a Notes column to applications.md first.",
          );
        }
        replaceCellValue(parts, rowColmap.status, nextCanonical.label);
        trackerChanged = true;
        if (rowColmap.notes !== undefined && statusTextAfterDate(target.statusRaw)) {
          movedAnnotation = sanitizeTrackerCell(target.statusRaw);
        }
      }
    }

    if (rowColmap.notes !== undefined) {
      let desiredNotes =
        sanitizedInputNotes !== null ? sanitizedInputNotes : (parts[rowColmap.notes] ?? "").trim();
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
      const currentCell = (parts[rowColmap.notes] ?? "").trim();
      if (currentCell !== desiredNotes) {
        replaceCellValue(parts, rowColmap.notes, desiredNotes);
        trackerChanged = true;
      }
    }

    const shouldLogStatus = canonicalStatusChanged && nextCanonical !== null;
    let ledgerTarget: ResolvedLedgerTarget | null = null;
    let updatedLedger: string | null = null;
    let pendingLedgerRow: string | null = null;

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
      pendingLedgerRow = ledgerRow;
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
      content: trackerDetails.buffer,
    };

    // Phase 1: Stage and fsync BOTH temp files before renaming either target.
    let stagedTracker: StagedTempFile | null = null;
    let stagedLedger: StagedTempFile | null = null;
    let stagedRollback: StagedTempFile | null = null;
    let journal: {
      path: string;
      identity: { dev: bigint; ino: bigint; content: Buffer };
    } | null = null;
    const updatedTrackerBytes =
      trackerChanged && updatedTracker !== null ? Buffer.from(updatedTracker, "utf8") : null;
    try {
      const ledgerConfiguredPath =
        shouldLogStatus && ledgerTarget !== null
          ? resolveStatusLogPath(trackerRes.path)
          : undefined;
      if (trackerChanged && updatedTrackerBytes !== null) {
        stagedTracker = stageTempFileConfined({
          dataRoot: options.dataRoot,
          engineDir: options.engineDir,
          targetPath: trackerDetails.realPath,
          configuredPath: trackerRes.path,
          content: updatedTrackerBytes,
          mode: trackerDetails.mode || 0o600,
          parent: trackerParent,
          expectedTarget: trackerIdentity,
        });
      }
      if (shouldLogStatus && ledgerTarget !== null && updatedLedger !== null) {
        if (!isSamePath(ledgerTarget.parent.parentRealPath, trackerParent.parentRealPath)) {
          throw new ApplicationWriteError(
            409,
            "workspace_error",
            "The status ledger resolves to a different folder than the tracker, so a status change cannot be recorded safely. Notes can still be saved.",
          );
        }
        stagedLedger = stageTempFileConfined({
          dataRoot: options.dataRoot,
          engineDir: options.engineDir,
          targetPath: ledgerTarget.realPath,
          ...(ledgerConfiguredPath ? { configuredPath: ledgerConfiguredPath } : {}),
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
            configuredPath: trackerRes.path,
            content: trackerDetails.buffer,
            mode: trackerDetails.mode || 0o600,
            parent: trackerParent,
            expectedTarget: trackerIdentity,
          });
        }
      }

      // Phase 2: Re-verify both targets and write recovery journal before committing.
      options.onBeforeTrackerWrite?.();
      if (stagedLedger !== null) {
        verifyParentAndTargetSafe(
          options.dataRoot,
          options.engineDir,
          stagedLedger.parent,
          stagedLedger.targetName,
          stagedLedger.expectedTarget,
        );
      }
      if (
        stagedTracker !== null &&
        stagedLedger !== null &&
        updatedTrackerBytes !== null &&
        pendingLedgerRow !== null
      ) {
        const journalName = journalNameFor(trackerRes.path);
        const existingPending = findPendingJournalNames(
          trackerParent.parentRealPath,
          trackerRes.path,
        );
        if (existingPending.length > 0) {
          const journalList = existingPending.join(", ");
          const multi = existingPending.length > 1;
          const guidance = multi
            ? `To resume, inspect each hidden journal independently (${journalList}) in the tracker folder and compare its ledgerRow with status-log.tsv and applications.md: for each journal, if applications.md does not show its transition, or its transition appears in status-log.tsv after the ledger position recorded in that journal, delete that journal and its matching stagedLedgerName temp file; if applications.md shows the transition but status-log.tsv has no such row after that recorded position, add that ledgerRow first, then delete that journal. An identical older row from before the interrupted save does not count. The recorded position is the beforeLedgerBytesLen byte offset in the journal. If a journal has no beforeLedgerBytesLen, or the ledger bytes before that offset no longer match the recorded baseline, do not delete or append anything for that journal; keep it and its staged temp file for inspection.`
            : `To resume, compare the ledgerRow in the hidden ${journalList} journal in the tracker folder with status-log.tsv: if applications.md does not show that transition, or that transition appears in status-log.tsv after the ledger position recorded in the journal, delete ${journalList} and its matching stagedLedgerName temp file beside it; if applications.md shows the transition but status-log.tsv has no such row after that recorded position, add that ledger row first, then delete ${journalList}. An identical older row from before the interrupted save does not count. The recorded position is the beforeLedgerBytesLen byte offset in the journal. If a journal has no beforeLedgerBytesLen, or the ledger bytes before that offset no longer match the recorded baseline, do not delete or append anything for that journal; keep it and its staged temp file for inspection.`;
          throw new ApplicationWriteError(
            409,
            "recovery_pending",
            `An earlier interrupted status change could not be recovered automatically, so status changes are paused. Notes can still be saved. ${guidance}`,
          );
        }
        journal = writeIntentJournal({
          dataRoot: options.dataRoot,
          engineDir: options.engineDir,
          parent: trackerParent,
          journalName,
          trackerSha256: sha256Hex(updatedTrackerBytes),
          beforeTrackerSha256: sha256Hex(trackerDetails.buffer),
          targetAlias: target.alias,
          trackerLineSha256: sha256Hex(Buffer.from(segments[target.lineIdx]!.text, "utf8")),
          beforeTrackerCoreSha256: rowCoreDigest(rawLine, rowColmap),
          trackerCoreSha256: rowCoreDigest(segments[target.lineIdx]!.text, rowColmap),
          ledgerRow: pendingLedgerRow,
          beforeLedgerSha256: ledgerTarget?.expectedTarget?.content
            ? sha256Hex(ledgerTarget.expectedTarget.content)
            : null,
          beforeLedgerBytesLen: ledgerTarget?.expectedTarget?.content?.length ?? 0,
          afterLedgerSha256: sha256Hex(Buffer.from(updatedLedger!, "utf8")),
          stagedLedgerName: basename(stagedLedger.tmpPath),
          stagedLedgerDev: String(stagedLedger.stagedIdentity.dev),
          stagedLedgerIno: String(stagedLedger.stagedIdentity.ino),
        });
      }

      if (stagedTracker !== null && updatedTrackerBytes !== null) {
        let installedStat: ReturnType<typeof statSync> | null = null;
        try {
          // Inside the guarded path, so a staged temp that vanished here still
          // removes this save's journal and reports a retryable race.
          installedStat = statSync(stagedTracker.tmpPath, { bigint: true });
          commitStagedTemp({
            dataRoot: options.dataRoot,
            engineDir: options.engineDir,
            staged: stagedTracker,
          });
        } catch (statOrCommitError) {
          // The tracker rename did not happen, so this intent is void. Remove
          // only the journal this save installed.
          if (journal !== null) {
            unlinkQuietly(trackerParent, journal.path, journal.identity);
            journal = null;
          }
          if (
            !(statOrCommitError instanceof ApplicationWriteError) &&
            Reflect.get(Object(statOrCommitError), "code") === "ENOENT"
          ) {
            // The staged temp vanished before the commit helper could wrap it.
            const vanished = new ApplicationWriteError(
              409,
              "workspace_error",
              "Staged temp file or destination disappeared before rename.",
            );
            vanished.fsCode = "ENOENT";
            throw vanished;
          }
          throw statOrCommitError;
        }
        stagedTracker = null;
        if (stagedRollback !== null && installedStat !== null) {
          stagedRollback.expectedTarget = {
            dev: installedStat.dev,
            ino: installedStat.ino,
            content: updatedTrackerBytes,
          };
        }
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
          if (journal !== null) {
            unlinkQuietly(trackerParent, journal.path, journal.identity);
            journal = null;
          }
        } catch (ledgerError) {
          if (stagedRollback !== null) {
            try {
              commitStagedTemp({
                dataRoot: options.dataRoot,
                engineDir: options.engineDir,
                staged: stagedRollback,
              });
              stagedRollback = null;
              if (journal !== null) {
                unlinkQuietly(trackerParent, journal.path, journal.identity);
                journal = null;
              }
            } catch {
              throw new ApplicationWriteError(
                500,
                "partial_commit",
                "Updated applications.md, but failed to append status-log.tsv and could not roll back the tracker.",
              );
            }
          }
          if (ledgerError instanceof ApplicationWriteError) throw ledgerError;
          throw new ApplicationWriteError(
            500,
            "ledger_write_failed",
            "Could not update status-log.tsv; applications.md was rolled back and no changes were saved.",
          );
        }
      }

      return {
        resolvedId: target.key,
        resolvedAlias: target.alias,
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
let backgroundSyncLoopActive = false;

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

    const syncOpts = {
      dataRoot: options.dataRoot,
      engineDir: options.engineDir,
      ...(options.env ? { env: options.env } : {}),
    };
    let syncResult: ReturnType<typeof syncApplications> | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 50 * attempt));
      }
      try {
        const next = syncApplications(options.db, syncOpts);
        if (next.error !== "read_failed") {
          syncResult = next;
          break;
        }
      } catch {
        // Retry transient SQLite lock or I/O errors before reporting sync_failed.
      }
    }
    if (syncResult === null) {
      // Schedule capped-backoff background reconciliation so the UI never stays stale indefinitely.
      // Only one retry loop runs at a time, so repeated failed saves cannot pile up
      // synchronous SQLite work.
      const scheduleBackgroundSync = (retryAttempt: number): void => {
        const delayMs = Math.min(300 * 2 ** retryAttempt, 5_000);
        const timer = setTimeout(() => {
          if (!options.db.isOpen) {
            backgroundSyncLoopActive = false;
            return;
          }
          try {
            const recovered = syncApplications(options.db, syncOpts);
            if (recovered.error !== "read_failed") {
              backgroundSyncLoopActive = false;
              options.liveHub?.broadcastRefresh();
              return;
            }
          } catch {
            // Retry with capped backoff until SQLite recovers or closes.
          }
          // Keep retrying with capped backoff until the index recovers or the database closes.
          scheduleBackgroundSync(retryAttempt + 1);
        }, delayMs);
        timer.unref?.();
      };
      if (!backgroundSyncLoopActive) {
        backgroundSyncLoopActive = true;
        scheduleBackgroundSync(0);
      }
      throw new ApplicationWriteError(
        500,
        "sync_failed",
        "Changes were saved to applications.md, but refreshing the local index failed. Reload the page in a moment to see the saved values.",
      );
    }
    if (result.trackerChanged || result.statusLogged || !syncResult.skipped) {
      options.liveHub?.broadcastRefresh();
    }

    const detail =
      queryApplicationDetail(options.db, { rawQuery: { id: result.resolvedAlias } }) ??
      queryApplicationDetail(options.db, { rawQuery: { id: result.resolvedId } });
    if (detail === null) {
      throw new ApplicationWriteError(404, "not_found", "Application not found after update.");
    }
    if (detail.item.rowKey !== result.resolvedAlias) {
      throw new ApplicationWriteError(
        409,
        "conflict",
        "Another application replaced this tracker number immediately after save. Reload to view the latest tracker.",
      );
    }
    return detail;
  });
}
