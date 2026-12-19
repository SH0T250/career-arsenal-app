import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { Database } from "../db/database.ts";
import type { LiveHub } from "../server/events.ts";
import {
  engineTracker,
  loadCanonicalStates,
  notRegularFileError,
  openForRead,
  readBoundedFromFd,
  resolveCanonicalState,
  tooLargeError,
  type CanonicalState,
} from "./engine.ts";
import {
  APPLICATION_ID_RE,
  queryApplicationDetail,
  type ApplicationDetailResponse,
} from "./query.ts";
import {
  assignStableKeys,
  isMissing,
  isReallyInsideDataRoot,
  MAX_TRACKER_BYTES,
  resolveConfinedTrackerPath,
} from "./readers.ts";
import { syncApplications } from "./sync.ts";

/** Hard cap on notes length accepted by the write API. */
export const MAX_NOTES_LENGTH = 2000;

/**
 * Control characters stripped from tracker cells and TSV notes, matching
 * engine/tracker-utils.mjs CONTROL_CHARS.
 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;

const BARE_NUMBER_RE = /^\d+$/;

export const applicationUpdateBodySchema = z
  .object({
    id: z.string().max(40).regex(APPLICATION_ID_RE, "must be a valid application id"),
    status: z.string().trim().min(1).max(64).optional(),
    notes: z
      .string()
      .max(MAX_NOTES_LENGTH, `notes must be at most ${MAX_NOTES_LENGTH} characters`)
      .optional(),
    expectedStatus: z.string().max(128).optional(),
    expectedNotes: z
      .string()
      .max(MAX_NOTES_LENGTH * 4)
      .optional(),
  })
  .strict()
  .refine((data) => data.status !== undefined || data.notes !== undefined, {
    message: "Provide at least status or notes to update.",
  });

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
 * Sanitizes free text headed for an applications.md cell so newlines, control
 * bytes, and column delimiters can never corrupt the Markdown table or legacy
 * TSV row structure. Mirrors engine/tracker-utils.mjs cell().
 */
export function sanitizeTrackerCell(value: string, separator: string = "|"): string {
  let cleaned = value.replace(/[\r\n]+/g, " ").replace(CONTROL_CHARS, "");
  if (separator === "\t") {
    cleaned = cleaned.replace(/\t/g, " ");
  } else {
    cleaned = cleaned.replace(/\s*\|\s*/g, " / ");
  }
  return cleaned.trim();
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

interface LineSegment {
  text: string;
  eol: string;
}

function splitPreservingEol(content: string): LineSegment[] {
  const segments: LineSegment[] = [];
  const re = /([^\r\n]*)(\r\n|\n|\r|$)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    const text = match[1] ?? "";
    const eol = match[2] ?? "";
    if (text === "" && eol === "" && match.index >= content.length) break;
    segments.push({ text, eol });
    if (re.lastIndex >= content.length) break;
  }
  return segments;
}

function replaceCellValue(parts: string[], index: number, value: string): void {
  const original = parts[index] ?? "";
  const trimmed = original.trim();
  if (trimmed) {
    const start = original.indexOf(trimmed);
    parts[index] = original.slice(0, start) + value + original.slice(start + trimmed.length);
  } else if (original.length >= 2) {
    const half = Math.floor(original.length / 2);
    parts[index] = original.slice(0, half) + value + original.slice(half);
  } else {
    parts[index] = ` ${value} `;
  }
}

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

/**
 * Writes content atomically by writing + fsyncing a temp file in the target
 * directory and renaming it into place. Retries briefly on Windows transient
 * EPERM/EACCES/EBUSY locks from file watchers or antivirus scanners.
 */
export function writeFileAtomic(targetPath: string, content: string): void {
  const dir = dirname(targetPath);
  const tmpPath = join(dir, `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
  const data = Buffer.from(content, "utf8");
  let fd: number | null = null;
  let written = false;
  try {
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (process.platform !== "win32" ? (constants.O_NOFOLLOW ?? 0) : 0);
    fd = openSync(tmpPath, flags, 0o600);
    let offset = 0;
    while (offset < data.length) {
      offset += writeSync(fd, data, offset, data.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    written = true;

    const maxAttempts = process.platform === "win32" ? 4 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        renameSync(tmpPath, targetPath);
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
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Keep original error.
      }
    }
    if (written || fd !== null) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup.
      }
    }
    throw error;
  }
}

function readConfinedExistingFile(
  dataRoot: string,
  filePath: string,
  maxBytes: number,
): { realPath: string; content: string } {
  let realPath: string;
  try {
    realPath = realpathSync.native(filePath);
  } catch (error) {
    if (isMissing(error)) {
      throw new ApplicationWriteError(404, "not_found", "Workspace file was not found.");
    }
    throw error;
  }
  if (!isReallyInsideDataRoot(dataRoot, realPath)) {
    throw new ApplicationWriteError(
      403,
      "workspace_error",
      "Target file resolves outside the workspace.",
    );
  }
  const fd = openForRead(realPath, true);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw notRegularFileError();
    if (stats.size > maxBytes) throw tooLargeError();
    return { realPath, content: readBoundedFromFd(fd, maxBytes).toString("utf8") };
  } finally {
    closeSync(fd);
  }
}

function resolveConfinedLedgerTarget(
  dataRoot: string,
  ledgerPath: string,
): { realPath: string; existingContent: string | null } {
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
      return { realPath: ledgerPath, existingContent: null };
    }
    throw error;
  }
  const existing = readConfinedExistingFile(dataRoot, ledgerPath, MAX_TRACKER_BYTES);
  return { realPath: existing.realPath, existingContent: existing.content };
}

function buildUpdatedLedgerContent(existingContent: string | null, newRow: string): string {
  if (existingContent === null || existingContent.length === 0) {
    return `${newRow}\n`;
  }
  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  const prefix =
    existingContent.endsWith("\n") || existingContent.endsWith("\r")
      ? existingContent
      : existingContent + eol;
  return `${prefix}${newRow}${eol}`;
}

export interface UpdateApplicationFileOptions {
  dataRoot: string;
  engineDir: string;
  env?: NodeJS.ProcessEnv;
  input: ApplicationUpdateInput;
  now?: () => Date;
}

export interface UpdateApplicationFileResult {
  resolvedId: string;
  trackerChanged: boolean;
  statusLogged: boolean;
}

interface ParsedEditableRow {
  lineIdx: number;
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
}

/**
 * Performs a safe, atomic file-first update on applications.md and (when the
 * canonical status changes on a non-duplicate row) appends a transition row to
 * the sibling status-log.tsv ledger.
 */
export function updateApplicationFile(
  options: UpdateApplicationFileOptions,
): UpdateApplicationFileResult {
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

  const { realPath: realTrackerPath, content: originalContent } = readConfinedExistingFile(
    options.dataRoot,
    trackerRes.path,
    MAX_TRACKER_BYTES,
  );

  const segments = splitPreservingEol(originalContent);
  const plainLines = segments.map((seg) => seg.text);
  const colmap = engineTracker.resolveColumns(plainLines);
  const hasTrackerHeader = plainLines.some((line) => engineTracker.isHeaderRow(line.trim()));

  const editableRows: ParsedEditableRow[] = [];
  let inTrackerTable = !hasTrackerHeader;

  for (let i = 0; i < plainLines.length; i += 1) {
    const line = plainLines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) {
      if (hasTrackerHeader && trimmed !== "") inTrackerTable = false;
      continue;
    }
    if (engineTracker.isHeaderRow(trimmed)) {
      inTrackerTable = true;
      continue;
    }
    if (engineTracker.isSeparatorRow(trimmed)) continue;
    if (!inTrackerTable) continue;

    const raw = engineTracker.parseTrackerRow(line, colmap);
    if (!raw) continue;
    if (!Number.isSafeInteger(raw.num) || raw.num <= 0) continue;

    editableRows.push({
      lineIdx: i,
      num: raw.num,
      key: String(raw.num),
      alias: "",
      duplicateNum: false,
      date: raw.date.trim(),
      company: raw.company.trim(),
      via: (raw.via ?? "").trim(),
      role: raw.role.trim(),
      location: (raw.location ?? "").trim(),
      url: raw.url.trim(),
      scoreText: raw.score.trim(),
      statusRaw: raw.status.trim(),
      pdfReady: false,
      reportLink: raw.report.trim() || null,
      notes: raw.notes.trim(),
    });
  }

  assignStableKeys(editableRows);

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

  if (options.input.status !== undefined && colmap.status === undefined) {
    throw new ApplicationWriteError(409, "missing_column", "Tracker table has no Status column.");
  }
  if (options.input.notes !== undefined && colmap.notes === undefined) {
    throw new ApplicationWriteError(409, "missing_column", "Tracker table has no Notes column.");
  }

  if (
    options.input.expectedStatus !== undefined &&
    options.input.expectedStatus.trim() !== target.statusRaw
  ) {
    throw new ApplicationWriteError(
      409,
      "conflict",
      "This application was modified on disk since you loaded it. Refresh to see the latest values.",
    );
  }
  if (
    options.input.expectedNotes !== undefined &&
    options.input.expectedNotes.trim() !== target.notes
  ) {
    throw new ApplicationWriteError(
      409,
      "conflict",
      "This application was modified on disk since you loaded it. Refresh to see the latest values.",
    );
  }

  const rawLine = segments[target.lineIdx]!.text;
  const separator = engineTracker.trackerRowSeparator(rawLine);
  const parts = engineTracker.splitTrackerCells(rawLine);
  const neededLen = Math.max(colmap.status ?? 0, colmap.notes ?? 0) + 1;
  while (parts.length < neededLen) parts.push("");

  const prevCanonical = resolveCanonicalState(target.statusRaw, states);
  let trackerChanged = false;
  let canonicalStatusChanged = false;

  if (nextCanonical !== null && colmap.status !== undefined) {
    const currentCell = (parts[colmap.status] ?? "").trim();
    if (currentCell !== nextCanonical.label) {
      replaceCellValue(parts, colmap.status, nextCanonical.label);
      trackerChanged = true;
    }
    const prevEffective = prevCanonical?.label ?? target.statusRaw;
    canonicalStatusChanged = prevEffective !== nextCanonical.label;
  }

  if (options.input.notes !== undefined && colmap.notes !== undefined) {
    const sanitizedNotes = sanitizeTrackerCell(options.input.notes, separator);
    const currentCell = (parts[colmap.notes] ?? "").trim();
    if (currentCell !== sanitizedNotes) {
      replaceCellValue(parts, colmap.notes, sanitizedNotes);
      trackerChanged = true;
    }
  }

  const shouldLogStatus = canonicalStatusChanged && nextCanonical !== null && !target.duplicateNum;
  let ledgerTarget: { realPath: string; existingContent: string | null } | null = null;
  if (shouldLogStatus) {
    const ledgerPath = join(dirname(realTrackerPath), "status-log.tsv");
    ledgerTarget = resolveConfinedLedgerTarget(options.dataRoot, ledgerPath);
  }

  if (trackerChanged) {
    if (separator === "\t") {
      const closing = rawLine.trimEnd().endsWith("|");
      const head = parts[0] ?? "";
      const middle = parts.slice(1, closing ? -1 : undefined).join("\t");
      const tail = closing ? `|${parts[parts.length - 1] ?? ""}` : "";
      segments[target.lineIdx]!.text = `${head}|${middle}${tail}`;
    } else {
      segments[target.lineIdx]!.text = parts.join("|");
    }
    const updatedTracker = segments.map((seg) => seg.text + seg.eol).join("");
    writeFileAtomic(realTrackerPath, updatedTracker);
  }

  let statusLogged = false;
  if (shouldLogStatus && nextCanonical !== null && ledgerTarget !== null) {
    const today = formatLocalIsoDate((options.now ?? (() => new Date()))());
    const fromLabel = prevCanonical ? prevCanonical.label : "-";
    const ledgerRow = `${target.num}\t${today}\t${fromLabel}\t${nextCanonical.label}\tweb\t`;
    const updatedLedger = buildUpdatedLedgerContent(ledgerTarget.existingContent, ledgerRow);
    try {
      writeFileAtomic(ledgerTarget.realPath, updatedLedger);
      statusLogged = true;
    } catch (error) {
      if (trackerChanged) {
        try {
          writeFileAtomic(realTrackerPath, originalContent);
        } catch {
          // Preserve the original ledger failure.
        }
      }
      throw error;
    }
  }

  return {
    resolvedId: target.key,
    trackerChanged,
    statusLogged,
  };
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
 * status-log.tsv atomically, immediately re-syncs SQLite from those files,
 * broadcasts an SSE refresh, and returns the fresh detail payload.
 */
export async function updateApplication(
  options: UpdateApplicationOptions,
): Promise<ApplicationDetailResponse> {
  return options.queue.enqueue(() => {
    const result = updateApplicationFile({
      dataRoot: options.dataRoot,
      engineDir: options.engineDir,
      ...(options.env ? { env: options.env } : {}),
      input: options.input,
      ...(options.now ? { now: options.now } : {}),
    });

    if (result.trackerChanged || result.statusLogged) {
      const syncResult = syncApplications(options.db, {
        dataRoot: options.dataRoot,
        engineDir: options.engineDir,
        ...(options.env ? { env: options.env } : {}),
      });
      if (syncResult.error === "read_failed") {
        throw new ApplicationWriteError(
          500,
          "sync_failed",
          "Updated the tracker file, but could not refresh the local index.",
        );
      }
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
