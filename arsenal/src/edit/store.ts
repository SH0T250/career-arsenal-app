import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { APPLICATION_ID_RE } from "../applications/query.ts";
import { TOOL_IDS, type ToolId } from "../tools/schema.ts";
import { cleanPrefs, PREFS_REL_PATH, sanitizeDiagnostic } from "../tools/store.ts";
import {
  HISTORY_KEEP,
  HISTORY_VISIBLE,
  isRealIsoDate,
  MAX_PANEL_TITLE_LENGTH,
  MAX_TOOL_NOTE_LENGTH,
  WARROOM_PANELS,
  type EditFollowupBody,
  type EditHistoryItem,
  type EditLayoutBody,
  type EditToolBody,
  type ResolvedWarroomPanel,
  type WarroomLayout,
  type WarroomPanelEntry,
  type WarroomPanelId,
} from "./schema.ts";

export const LAYOUT_REL_PATH = "data/warroom-layout.json";
export const FOLLOWUPS_REL_PATH = "data/row-followups.json";
export const TOOLS_PREFS_REL_PATH = PREFS_REL_PATH;
export const HISTORY_REL_DIR = "data/edit-history";

const ALLOWED_EDIT_FILES = new Set<string>([
  LAYOUT_REL_PATH,
  TOOLS_PREFS_REL_PATH,
  FOLLOWUPS_REL_PATH,
]);

export const MAX_JSON_BYTES = 256 * 1024;
const MAX_BACKUP_BYTES = 1024 * 1024;
const RETRY_DELAYS_MS = [15, 35, 75, 150] as const;
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
// O_NONBLOCK keeps a FIFO or device planted at an allowed path from blocking the
// synchronous open before the descriptor-level regular-file check rejects it.
const NONBLOCK_FLAG = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;

/** Snapshot of a target file as read earlier in the same operation. */
interface ExpectedSnapshot {
  existed: boolean;
  text: string | null;
}

const PANEL_BY_ID = new Map(WARROOM_PANELS.map((p) => [p.id, p]));
const TOOL_ID_SET = new Set<string>(TOOL_IDS);

export class EditStoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "EditStoreError";
    this.status = status;
    this.code = code;
  }
}

export interface EditStoreOptions {
  dataRoot: string;
  engineDir?: string;
  now?: () => Date;
}

export interface EditStateData {
  layout: WarroomLayout;
  followups: Record<string, string>;
  history: EditHistoryItem[];
  /** The record the next Undo targets, taken from the full retained history. */
  nextUndo: { id: string; label: string } | null;
}

export interface EditStore {
  getState(): EditStateData;
  listHistory(limit?: number): EditHistoryItem[];
  editLayout(body: EditLayoutBody): Promise<{ label: string; state: EditStateData }>;
  editTool(body: EditToolBody): Promise<{ label: string; state: EditStateData }>;
  editFollowup(body: EditFollowupBody): Promise<{ label: string; state: EditStateData }>;
  undoLast(expectedId?: string): Promise<{ undid: string; file: string; state: EditStateData }>;
  dismissBlockedUndo(expectedId: string): Promise<{ dismissed: string; state: EditStateData }>;
}

interface BackupRecord {
  id: string;
  at: string;
  file: string;
  label: string;
  existed: boolean;
  before: string | null;
  afterHash: string;
  committed: boolean;
  undone: boolean;
  /** Set while an Undo restore is in progress; used only for reconciliation. */
  undoing?: boolean;
}

type FileIdentity = {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
  size: bigint;
};

// ---------------------------------------------------------------- pure helpers

function sha256(text: string | null): string {
  return createHash("sha256")
    .update(text === null ? "\0none" : text)
    .digest("hex");
}

function cleanTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /[\r\n<>]/.test(trimmed)) return null;
  return trimmed.slice(0, MAX_PANEL_TITLE_LENGTH);
}

/** Resolves any saved War Room layout object into one entry per known panel. */
export function resolveWarroomLayout(saved: unknown): Record<WarroomPanelId, ResolvedWarroomPanel> {
  const rec =
    saved && typeof saved === "object" && !Array.isArray(saved)
      ? (saved as Record<string, unknown>)
      : null;
  const rawPanels =
    rec?.panels && typeof rec.panels === "object" && !Array.isArray(rec.panels)
      ? (rec.panels as Record<string, unknown>)
      : {};

  const out = {} as Record<WarroomPanelId, ResolvedWarroomPanel>;
  const groups = new Map<string, WarroomPanelId[]>();
  for (const panel of WARROOM_PANELS) {
    const list = groups.get(panel.group) ?? [];
    list.push(panel.id);
    groups.set(panel.group, list);
  }

  for (const [group, ids] of groups.entries()) {
    const ranked = ids
      .map((id, idx) => {
        const entry =
          rawPanels[id] && typeof rawPanels[id] === "object" && !Array.isArray(rawPanels[id])
            ? (rawPanels[id] as Record<string, unknown>)
            : null;
        const rawOrder = entry?.order;
        const order = typeof rawOrder === "number" && Number.isInteger(rawOrder) ? rawOrder : idx;
        return { id, idx, order, entry };
      })
      .sort((a, b) => a.order - b.order || a.idx - b.idx);

    ranked.forEach((item, pos) => {
      const meta = PANEL_BY_ID.get(item.id)!;
      const customTitle = meta.defaultTitle !== null ? cleanTitle(item.entry?.title) : null;
      out[item.id] = {
        id: item.id,
        name: meta.name,
        group: group as ResolvedWarroomPanel["group"],
        order: pos,
        hidden: item.entry?.hidden === true,
        title: customTitle && customTitle !== meta.defaultTitle ? customTitle : null,
        defaultTitle: meta.defaultTitle,
      };
    });
  }

  return out;
}

/** Compacts a resolved layout so only non-default overrides are stored on disk. */
export function compactWarroomLayout(
  resolved: Record<WarroomPanelId, ResolvedWarroomPanel>,
): WarroomLayout {
  const panels: Partial<Record<WarroomPanelId, WarroomPanelEntry>> = {};
  for (const meta of WARROOM_PANELS) {
    const r = resolved[meta.id];
    const defOrder = WARROOM_PANELS.filter((x) => x.group === meta.group).findIndex(
      (x) => x.id === meta.id,
    );
    const entry: WarroomPanelEntry = {};
    if (r.title !== null && r.title !== meta.defaultTitle) entry.title = r.title;
    if (r.hidden) entry.hidden = true;
    if (r.order !== defOrder) entry.order = r.order;
    if (entry.title !== undefined || entry.hidden !== undefined || entry.order !== undefined) {
      panels[meta.id] = entry;
    }
  }
  return { version: 1, panels };
}

/** Applies one validated layout operation to a saved layout. */
export function applyLayoutOp(
  saved: unknown,
  op: EditLayoutBody,
): { layout: WarroomLayout; label: string } {
  if (op.op === "reset-layout") {
    return { layout: { version: 1, panels: {} }, label: "Reset the War Room layout" };
  }
  const cur = resolveWarroomLayout(saved);
  const panel = cur[op.id];
  if (!panel) {
    throw new EditStoreError(400, "unknown_panel", "That panel is not one the dashboard knows.");
  }

  if (op.op === "panel-title") {
    if (panel.defaultTitle === null) {
      throw new EditStoreError(400, "no_panel_title", `${panel.name} has no title to rename.`);
    }
    const trimmed = String(op.title ?? "").trim();
    if (trimmed.length > MAX_PANEL_TITLE_LENGTH) {
      throw new EditStoreError(
        400,
        "title_too_long",
        `Keep the title under ${MAX_PANEL_TITLE_LENGTH} characters.`,
      );
    }
    if (/[\r\n<>]/.test(trimmed)) {
      throw new EditStoreError(
        400,
        "invalid_title",
        "The title cannot contain line breaks or < > signs.",
      );
    }
    const resetToDefault = !trimmed || trimmed === panel.defaultTitle;
    panel.title = resetToDefault ? null : trimmed;
    return {
      layout: compactWarroomLayout(cur),
      label: resetToDefault
        ? `Put back the ${panel.name} panel title`
        : `Renamed the ${panel.name} panel to "${trimmed}"`,
    };
  }

  if (op.op === "panel-hidden") {
    panel.hidden = op.hidden;
    return {
      layout: compactWarroomLayout(cur),
      label: `${panel.hidden ? "Hid" : "Showed"} the ${panel.name} panel`,
    };
  }

  // panel-move
  const peers = Object.values(cur)
    .filter((p) => p.group === panel.group)
    .sort((a, b) => a.order - b.order);
  const idx = peers.findIndex((p) => p.id === panel.id);
  const targetIdx = idx + (op.dir === "up" ? -1 : 1);
  if (targetIdx < 0 || targetIdx >= peers.length) {
    throw new EditStoreError(400, "cannot_move", "That panel is already at the edge.");
  }
  const other = peers[targetIdx]!;
  const tmpOrder = panel.order;
  panel.order = other.order;
  other.order = tmpOrder;
  return {
    layout: compactWarroomLayout(cur),
    label: `Moved ${panel.name} ${op.dir === "up" ? "earlier" : "later"}`,
  };
}

/** Applies one validated tool preference operation matching tools/store.ts cleanPrefs. */
export function applyToolPrefOp(
  saved: unknown,
  op: EditToolBody,
): {
  prefs: { version: 1; rows: Partial<Record<ToolId, { hidden?: boolean; note?: string }>> };
  label: string;
} {
  if (!TOOL_ID_SET.has(op.id)) {
    throw new EditStoreError(400, "unknown_tool", "That tool is not in the list.");
  }
  const prefs = cleanPrefs(saved);
  const cur = { ...(prefs.rows[op.id] ?? {}) };

  if (op.op === "hide") {
    cur.hidden = true;
    prefs.rows[op.id] = cur;
    return { prefs, label: `Hid tool row "${op.id}"` };
  }

  if (op.op === "show") {
    delete cur.hidden;
    if (cur.note) prefs.rows[op.id] = cur;
    else delete prefs.rows[op.id];
    return { prefs, label: `Showed tool row "${op.id}"` };
  }

  const raw = String(op.note ?? "").trim();
  if (raw.length > MAX_TOOL_NOTE_LENGTH) {
    throw new EditStoreError(
      400,
      "note_too_long",
      `Keep the note under ${MAX_TOOL_NOTE_LENGTH} characters.`,
    );
  }
  const cleaned = sanitizeDiagnostic(raw, MAX_TOOL_NOTE_LENGTH);
  if (cleaned) {
    cur.note = cleaned;
    prefs.rows[op.id] = cur;
    return { prefs, label: `Updated note on tool "${op.id}"` };
  }
  delete cur.note;
  if (cur.hidden) prefs.rows[op.id] = cur;
  else delete prefs.rows[op.id];
  return { prefs, label: `Cleared note on tool "${op.id}"` };
}

/** Cleans a saved follow-ups JSON file into a validated id -> YYYY-MM-DD map. */
export function cleanFollowups(saved: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const rec =
    saved && typeof saved === "object" && !Array.isArray(saved)
      ? (saved as Record<string, unknown>)
      : null;
  const src =
    rec?.dates && typeof rec.dates === "object" && !Array.isArray(rec.dates)
      ? (rec.dates as Record<string, unknown>)
      : {};
  for (const [id, rawDate] of Object.entries(src)) {
    if (!APPLICATION_ID_RE.test(id)) continue;
    if (typeof rawDate === "string" && isRealIsoDate(rawDate)) {
      out[id] = rawDate;
    }
  }
  return out;
}

// ---------------------------------------------------------------- confined FS

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function retryTransientFs<T>(fn: () => T): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i <= RETRY_DELAYS_MS.length; i++) {
    try {
      return fn();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (!code || !TRANSIENT_FS_CODES.has(code) || i === RETRY_DELAYS_MS.length) {
        throw error;
      }
      lastError = error;
      await sleep(RETRY_DELAYS_MS[i]!);
    }
  }
  throw lastError;
}

function isStepOutside(rel: string): boolean {
  // A child named "..foo" is still inside; only ".." or "../" steps outside.
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);
}

function isWithinRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel === "" || !isStepOutside(rel);
}

function hasSymlinkSegment(realRoot: string, targetPath: string): boolean {
  const rel = relative(realRoot, targetPath);
  if (isStepOutside(rel)) return true;
  if (rel === "") return false;
  const parts = rel.split(sep).filter(Boolean);
  let cur = realRoot;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return false;
      return true;
    }
  }
  return false;
}

function resolveRealEngineDir(engineDir?: string): string | null {
  if (!engineDir) return null;
  try {
    return realpathSync.native(engineDir);
  } catch {
    return resolve(engineDir);
  }
}

/**
 * Checks a candidate path and its nearest existing ancestor against engineDir
 * BEFORE any mkdirSync or file write can touch the filesystem.
 */
function assertPathNotInsideEngine(candidatePath: string, engineDir?: string): void {
  const realEngine = resolveRealEngineDir(engineDir);
  if (!realEngine) return;
  const resolvedCandidate = resolve(candidatePath);
  if (isWithinRoot(realEngine, resolvedCandidate)) {
    throw new EditStoreError(400, "engine_protected", "Refusing to write inside engine/.");
  }
  // Walk up to the nearest existing ancestor and verify its realpath too.
  let cur = resolvedCandidate;
  for (let i = 0; i < 64; i++) {
    try {
      const realCur = realpathSync.native(cur);
      if (isWithinRoot(realEngine, realCur)) {
        throw new EditStoreError(400, "engine_protected", "Refusing to write inside engine/.");
      }
      break;
    } catch (error) {
      if (error instanceof EditStoreError) throw error;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
}

function identityOf(st: {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
  size: bigint;
}): FileIdentity {
  return {
    dev: st.dev,
    ino: st.ino,
    birthtimeNs: st.birthtimeNs,
    size: st.size,
  };
}

function sameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
  if (a.ino !== 0n && b.ino !== 0n) return a.dev === b.dev && a.ino === b.ino;
  return a.dev === b.dev && a.birthtimeNs === b.birthtimeNs && a.size === b.size;
}

function sameFolderIdentity(a: FileIdentity, b: FileIdentity): boolean {
  if (a.ino !== 0n && b.ino !== 0n) return a.dev === b.dev && a.ino === b.ino;
  return a.dev === b.dev && a.birthtimeNs === b.birthtimeNs;
}

/**
 * Reads a confined regular file as UTF-8 text. Returns { existed: false, text: null }
 * ONLY for ENOENT / ENOTDIR. Throws EditStoreError for symlinks, path escapes,
 * oversize files, non-regular files, or unreadable files so callers never mistake
 * a read failure for a missing file.
 */
function readConfinedTextStrict(
  dataRoot: string,
  relPath: string,
  maxBytes = MAX_JSON_BYTES,
): { existed: boolean; text: string | null } {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(dataRoot);
  } catch {
    throw new EditStoreError(500, "read_failed", "Workspace root is not available.");
  }
  const abs = resolve(realRoot, relPath);
  if (!isWithinRoot(realRoot, abs)) {
    throw new EditStoreError(400, "invalid_path", "Target path escapes the workspace root.");
  }
  if (hasSymlinkSegment(realRoot, abs)) {
    throw new EditStoreError(400, "symlink_refused", "Refusing to read a symbolic link.");
  }

  let fd: number | null = null;
  try {
    fd = openSync(abs, constants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG);
    const fdStat = fstatSync(fd, { bigint: true });
    if (!fdStat.isFile()) {
      throw new EditStoreError(400, "symlink_refused", "Target path is not a regular file.");
    }
    if (fdStat.size > BigInt(maxBytes)) {
      throw new EditStoreError(
        413,
        "file_too_large",
        "Target file exceeds the maximum allowed size.",
      );
    }
    // Bind the opened descriptor back to the confined path to close TOCTOU gaps.
    const realAbs = realpathSync.native(abs);
    if (!isWithinRoot(realRoot, realAbs) || hasSymlinkSegment(realRoot, abs)) {
      throw new EditStoreError(400, "invalid_path", "Target path escapes the workspace root.");
    }
    const pathStat = lstatSync(realAbs, { bigint: true });
    if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
      throw new EditStoreError(400, "symlink_refused", "Target path is not a regular file.");
    }
    if (!sameFileIdentity(identityOf(fdStat), identityOf(pathStat))) {
      throw new EditStoreError(409, "file_changed", "Target file changed while reading.");
    }

    const sizeNum = Number(fdStat.size);
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(sizeNum, 1), 65536));
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new EditStoreError(
          413,
          "file_too_large",
          "Target file exceeds the maximum allowed size.",
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const bytes = Buffer.concat(chunks, total);
    const text = bytes.toString("utf8");
    // Refuse invalid UTF-8 so snapshots and Undo stay byte exact.
    if (!Buffer.from(text, "utf8").equals(bytes)) {
      throw new EditStoreError(
        409,
        "corrupt_file",
        "The existing file is not valid UTF-8, so Edit mode refused to touch it.",
      );
    }
    return { existed: true, text };
  } catch (error) {
    if (error instanceof EditStoreError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { existed: false, text: null };
    }
    if (code === "ELOOP") {
      throw new EditStoreError(400, "symlink_refused", "Refusing to read a symbolic link.");
    }
    throw error;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

async function readConfinedTextForWrite(
  dataRoot: string,
  relPath: string,
  maxBytes = MAX_JSON_BYTES,
): Promise<{ existed: boolean; text: string | null }> {
  try {
    return await retryTransientFs(() => readConfinedTextStrict(dataRoot, relPath, maxBytes));
  } catch (error) {
    if (error instanceof EditStoreError) throw error;
    throw new EditStoreError(500, "read_failed", "Could not read existing file before saving.");
  }
}

/** Drops a leading byte order mark from parser input only; snapshots keep the raw text. */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function readConfinedJsonSafe(
  dataRoot: string,
  relPath: string,
  maxBytes = MAX_JSON_BYTES,
): unknown {
  try {
    const res = readConfinedTextStrict(dataRoot, relPath, maxBytes);
    if (!res.existed || res.text === null) return null;
    return JSON.parse(stripBom(res.text)) as unknown;
  } catch {
    return null;
  }
}

/**
 * Throws 409 file_changed when the target no longer matches the snapshot the
 * caller based its decision on (for example an external editor saved the file).
 */
function assertSnapshotUnchanged(
  dataRoot: string,
  relPath: string,
  expected: ExpectedSnapshot,
): void {
  let cur: { existed: boolean; text: string | null };
  try {
    cur = readConfinedTextStrict(dataRoot, relPath, MAX_BACKUP_BYTES);
  } catch (error) {
    if (error instanceof EditStoreError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    // Keep transient Windows sharing errors visible so the retry loop can retry.
    if (code && TRANSIENT_FS_CODES.has(code)) throw error;
    throw new EditStoreError(500, "read_failed", "Could not recheck the file before saving.");
  }
  if (cur.existed !== expected.existed || (cur.text ?? null) !== (expected.text ?? null)) {
    throw new EditStoreError(
      409,
      "file_changed",
      "That file changed since Edit mode read it, so the change was stopped to protect your newer edits.",
    );
  }
}

/**
 * Atomically writes UTF-8 text to a confined file inside dataRoot. Refuses
 * symlinks, non-regular destinations, oversize payloads, and writes inside engine/
 * BEFORE creating any directories.
 */
async function writeConfinedAtomicText(
  dataRoot: string,
  relPath: string,
  text: string,
  engineDir?: string,
  maxBytes = MAX_JSON_BYTES,
  expected?: ExpectedSnapshot,
): Promise<void> {
  const content = Buffer.from(text, "utf8");
  if (content.length > maxBytes) {
    throw new EditStoreError(
      413,
      "file_too_large",
      "Saved data exceeds the maximum allowed file size.",
    );
  }

  let realRoot: string;
  try {
    realRoot = realpathSync.native(dataRoot);
  } catch {
    throw new EditStoreError(500, "write_failed", "Workspace root is not available.");
  }

  const target = resolve(realRoot, relPath);
  if (!isWithinRoot(realRoot, target)) {
    throw new EditStoreError(400, "invalid_path", "Target path escapes the workspace root.");
  }
  // Check engine/ protection BEFORE mkdirSync so no directory is ever created inside engine/.
  assertPathNotInsideEngine(realRoot, engineDir);
  assertPathNotInsideEngine(target, engineDir);

  const dir = dirname(target);
  if (hasSymlinkSegment(realRoot, dir)) {
    throw new EditStoreError(400, "symlink_refused", "Target directory contains a symbolic link.");
  }
  mkdirSync(dir, { recursive: true });

  const realDir = realpathSync.native(dir);
  if (!isWithinRoot(realRoot, realDir) || hasSymlinkSegment(realRoot, dir)) {
    throw new EditStoreError(400, "invalid_path", "Target directory escapes the workspace root.");
  }
  assertPathNotInsideEngine(realDir, engineDir);

  const dirStatBefore = lstatSync(realDir, { bigint: true });
  if (dirStatBefore.isSymbolicLink() || !dirStatBefore.isDirectory()) {
    throw new EditStoreError(400, "symlink_refused", "Target directory is not a regular folder.");
  }
  const dirIdentityBefore = identityOf(dirStatBefore);

  const parentStillVerified = (): boolean => {
    try {
      if (hasSymlinkSegment(realRoot, dir)) return false;
      const curRealDir = realpathSync.native(dir);
      if (curRealDir !== realDir || !isWithinRoot(realRoot, curRealDir)) return false;
      const curStat = lstatSync(curRealDir, { bigint: true });
      if (curStat.isSymbolicLink() || !curStat.isDirectory()) return false;
      return sameFolderIdentity(dirIdentityBefore, identityOf(curStat));
    } catch {
      return false;
    }
  };

  try {
    const existing = lstatSync(target);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new EditStoreError(400, "symlink_refused", "Refusing to overwrite a non-regular file.");
    }
  } catch (error) {
    if (error instanceof EditStoreError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      throw new EditStoreError(500, "write_failed", "Could not verify destination file.");
    }
  }

  const safeBase = relPath.replace(/[\\/]/g, "_");
  const tmpName = `.${safeBase}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = join(realDir, tmpName);

  let fd: number | null = null;
  let committed = false;
  let tmpIdentity: FileIdentity | null = null;

  const tmpStillOwned = (): boolean => {
    if (tmpIdentity === null) return false;
    try {
      const cur = lstatSync(tmpPath, { bigint: true });
      if (cur.isSymbolicLink() || !cur.isFile()) return false;
      return sameFileIdentity(tmpIdentity, identityOf(cur));
    } catch {
      return false;
    }
  };

  try {
    fd = openSync(
      tmpPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG,
      0o600,
    );
    tmpIdentity = identityOf(fstatSync(fd, { bigint: true }));
    let offset = 0;
    while (offset < content.length) {
      const written = writeSync(fd, content, offset, content.length - offset);
      if (written <= 0) {
        throw new EditStoreError(500, "write_failed", "Short write while saving file.");
      }
      offset += written;
    }
    fsyncSync(fd);
    tmpIdentity = identityOf(fstatSync(fd, { bigint: true }));
    closeSync(fd);
    fd = null;

    const verifyBeforeRename = (): void => {
      if (!parentStillVerified()) {
        throw new EditStoreError(400, "symlink_refused", "Target directory changed before commit.");
      }
      assertPathNotInsideEngine(realDir, engineDir);
      if (!tmpStillOwned()) {
        throw new EditStoreError(400, "symlink_refused", "Temporary file changed before commit.");
      }
      try {
        const destStat = lstatSync(target);
        if (destStat.isSymbolicLink() || !destStat.isFile()) {
          throw new EditStoreError(
            400,
            "symlink_refused",
            "Refusing to overwrite a non-regular file.",
          );
        }
      } catch (error) {
        if (error instanceof EditStoreError) throw error;
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          throw new EditStoreError(500, "write_failed", "Could not verify destination file.");
        }
      }
    };

    await retryTransientFs(() => {
      verifyBeforeRename();
      // Recheck content on every attempt, including Windows sharing retries.
      if (expected) assertSnapshotUnchanged(dataRoot, relPath, expected);
      renameSync(tmpPath, target);
    });
    committed = true;
  } catch (error) {
    if (fd !== null) {
      try {
        tmpIdentity = identityOf(fstatSync(fd, { bigint: true }));
      } catch {
        // ignore
      }
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (!committed) {
      try {
        await retryTransientFs(() => {
          if (parentStillVerified() && tmpStillOwned()) {
            unlinkSync(tmpPath);
          }
        });
      } catch {
        // ignore cleanup failure after original error
      }
    }
    if (error instanceof EditStoreError) throw error;
    throw new EditStoreError(500, "write_failed", "Could not save edit.");
  }
}

async function unlinkConfinedFile(
  dataRoot: string,
  relPath: string,
  engineDir?: string,
  expected?: ExpectedSnapshot,
): Promise<void> {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(dataRoot);
  } catch {
    return;
  }
  const target = resolve(realRoot, relPath);
  if (!isWithinRoot(realRoot, target) || hasSymlinkSegment(realRoot, target)) {
    throw new EditStoreError(400, "symlink_refused", "Refusing to remove a symbolic link.");
  }
  assertPathNotInsideEngine(realRoot, engineDir);
  assertPathNotInsideEngine(target, engineDir);

  const dir = dirname(target);
  let realDir: string;
  try {
    realDir = realpathSync.native(dir);
  } catch {
    return;
  }
  if (!isWithinRoot(realRoot, realDir)) {
    throw new EditStoreError(400, "invalid_path", "Target path escapes the workspace root.");
  }
  assertPathNotInsideEngine(realDir, engineDir);

  const dirStatBefore = lstatSync(realDir, { bigint: true });
  if (dirStatBefore.isSymbolicLink() || !dirStatBefore.isDirectory()) {
    throw new EditStoreError(400, "symlink_refused", "Target directory is not a regular folder.");
  }
  const dirIdentityBefore = identityOf(dirStatBefore);

  const verifyBeforeUnlink = (): boolean => {
    if (hasSymlinkSegment(realRoot, target)) {
      throw new EditStoreError(400, "symlink_refused", "Target path changed before removal.");
    }
    const curRealDir = realpathSync.native(dir);
    if (curRealDir !== realDir || !isWithinRoot(realRoot, curRealDir)) {
      throw new EditStoreError(400, "symlink_refused", "Target directory changed before removal.");
    }
    const curDirStat = lstatSync(curRealDir, { bigint: true });
    if (
      curDirStat.isSymbolicLink() ||
      !curDirStat.isDirectory() ||
      !sameFolderIdentity(dirIdentityBefore, identityOf(curDirStat))
    ) {
      throw new EditStoreError(400, "symlink_refused", "Target directory changed before removal.");
    }
    assertPathNotInsideEngine(curRealDir, engineDir);
    try {
      const st = lstatSync(target);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new EditStoreError(400, "symlink_refused", "Refusing to remove a non-regular file.");
      }
      return true;
    } catch (error) {
      if (error instanceof EditStoreError) throw error;
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return false;
      throw error;
    }
  };

  await retryTransientFs(() => {
    if (verifyBeforeUnlink()) {
      if (expected) assertSnapshotUnchanged(dataRoot, relPath, expected);
      unlinkSync(target);
    }
  });
}

// ---------------------------------------------------------------- history

const HISTORY_SEQ_RE = /^s(\d{12})-/;

/**
 * Reads a history entry for pruning only. The history folder is checked for links
 * first, then only a regular file is read, which keeps pruning fast on Windows.
 */
function readHistoryRecordForPrune(dataRoot: string, filename: string): unknown {
  try {
    const realRoot = realpathSync.native(dataRoot);
    const dir = resolve(realRoot, HISTORY_REL_DIR);
    if (!isWithinRoot(realRoot, dir) || hasSymlinkSegment(realRoot, dir)) return null;
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    const path = join(dir, filename);
    const st = lstatSync(path);
    if (!st.isFile() || st.size > MAX_BACKUP_BYTES) return null;
    return JSON.parse(stripBom(readFileSync(path, "utf8"))) as unknown;
  } catch {
    return null;
  }
}

function isSafeHistoryFilename(name: string): boolean {
  return /^[0-9A-Za-z_-]{6,120}\.json$/.test(name);
}

function parseBackupRecord(raw: unknown): BackupRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.id !== "string" ||
    typeof r.at !== "string" ||
    typeof r.file !== "string" ||
    typeof r.label !== "string" ||
    typeof r.existed !== "boolean" ||
    (r.before !== null && typeof r.before !== "string") ||
    typeof r.afterHash !== "string" ||
    typeof r.undone !== "boolean"
  ) {
    return null;
  }
  if (!ALLOWED_EDIT_FILES.has(r.file)) return null;
  // Backward-compatible default: older backups without a committed flag count as committed.
  const committed = r.committed === undefined ? true : r.committed === true;
  if (!committed) return null;
  // A record that claims the file existed must carry its prior contents, or Undo
  // would delete the file instead of restoring it.
  if (r.existed ? typeof r.before !== "string" : r.before !== null) return null;
  return buildBackupRecord(r, committed);
}

/**
 * Parses a backup that is still marked uncommitted, so readers and Undo can check
 * whether its target write actually landed when the commit marker write failed.
 */
function parseUncommittedBackup(raw: unknown): BackupRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.committed !== false || r.undone !== false) return null;
  if (
    typeof r.id !== "string" ||
    typeof r.at !== "string" ||
    typeof r.file !== "string" ||
    typeof r.label !== "string" ||
    typeof r.existed !== "boolean" ||
    typeof r.afterHash !== "string" ||
    !ALLOWED_EDIT_FILES.has(r.file)
  ) {
    return null;
  }
  if (r.existed ? typeof r.before !== "string" : r.before !== null) return null;
  return buildBackupRecord(r, false);
}

function buildBackupRecord(r: Record<string, unknown>, committed: boolean): BackupRecord {
  return {
    id: r.id as string,
    at: r.at as string,
    file: r.file as string,
    label: r.label as string,
    existed: r.existed as boolean,
    before: r.before as string | null,
    afterHash: r.afterHash as string,
    committed,
    undone: r.undone as boolean,
    ...(r.undoing === true ? { undoing: true } : {}),
  };
}

function listHistoryFiles(dataRoot: string): string[] {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(dataRoot);
  } catch {
    return [];
  }
  const dir = resolve(realRoot, HISTORY_REL_DIR);
  if (!isWithinRoot(realRoot, dir) || hasSymlinkSegment(realRoot, dir)) return [];
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
    return readdirSync(dir).filter(isSafeHistoryFilename).sort().reverse();
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- store factory

export function createEditStore(options: EditStoreOptions): EditStore {
  const nowFn = options.now ?? (() => new Date());
  let seq = 0;
  let queue: Promise<void> = Promise.resolve();
  // Once a reconcile pass finds no interrupted commit or Undo, later passes skip
  // the history scan until a marker write fails. null means not checked yet.
  let historyClean: boolean | null = null;

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = queue.then(task);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Reads a history record as raw JSON, including uncommitted records. */
  function readHistoryRecordRaw(filename: string): Record<string, unknown> | null {
    const raw = readConfinedJsonSafe(
      options.dataRoot,
      `${HISTORY_REL_DIR}/${filename}`,
      MAX_BACKUP_BYTES,
    );
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  }

  /**
   * Repairs history after an interrupted commit or Undo marker write. Runs only
   * inside the serialized write queue, never on GET requests:
   * - an uncommitted edit whose target already holds its afterHash becomes committed;
   * - a record whose Undo was started (undoing: true) and whose file now matches the
   *   recorded before state becomes undone. Records without that intent flag are
   *   never marked undone, so a later edit that returns a file to earlier contents
   *   cannot consume an older Undo entry.
   */
  async function reconcileHistory(): Promise<void> {
    if (historyClean === true) return;
    let unresolved = false;
    for (const filename of listHistoryFiles(options.dataRoot)) {
      const raw = readHistoryRecordRaw(filename);
      if (!raw) continue;
      const file = raw.file;
      const afterHash = raw.afterHash;
      if (
        typeof file !== "string" ||
        !ALLOWED_EDIT_FILES.has(file) ||
        typeof afterHash !== "string" ||
        typeof raw.existed !== "boolean"
      ) {
        continue;
      }
      const uncommitted = raw.committed === false;
      const pendingUndo = raw.committed !== false && raw.undone === false && raw.undoing === true;
      if (!uncommitted && !pendingUndo) continue;
      let current: { existed: boolean; text: string | null };
      try {
        current = await readConfinedTextForWrite(options.dataRoot, file, MAX_JSON_BYTES);
      } catch {
        unresolved = true;
        continue;
      }
      const currentHash = sha256(current.existed ? current.text : null);
      let next: Record<string, unknown> | null = null;
      if (uncommitted) {
        if (currentHash === afterHash) next = { ...raw, committed: true };
      } else if (currentHash === afterHash) {
        // The Undo never restored the file, so drop the stale intent flag.
        next = { ...raw, undoing: false };
      } else {
        const before = raw.before;
        const restoredMatches = raw.existed
          ? typeof before === "string" && current.existed && current.text === before
          : !current.existed;
        if (restoredMatches) next = { ...raw, undone: true, undoing: false };
      }
      if (!next) {
        unresolved = true;
        continue;
      }
      try {
        await writeConfinedAtomicText(
          options.dataRoot,
          `${HISTORY_REL_DIR}/${filename}`,
          `${JSON.stringify(next, null, 2)}\n`,
          options.engineDir,
          MAX_BACKUP_BYTES,
        );
      } catch {
        unresolved = true;
        // Leave the record as is; reconciliation retries on the next queued write.
      }
    }
    historyClean = !unresolved;
  }

  /**
   * Reads one history entry for display or Undo without writing. A record whose
   * commit marker failed counts as committed when its target already holds the
   * edit, and a record whose undone marker failed counts as undone when its file
   * already holds the restored contents.
   */
  function effectiveRecord(filename: string): { filename: string; record: BackupRecord } | null {
    const raw = readConfinedJsonSafe(
      options.dataRoot,
      `${HISTORY_REL_DIR}/${filename}`,
      MAX_BACKUP_BYTES,
    );
    const parsed = parseBackupRecord(raw);
    if (parsed) {
      if (parsed.committed && !parsed.undone && parsed.undoing === true) {
        const current = readTargetQuietly(parsed.file);
        if (current && currentHashMatchesBefore(parsed, current)) {
          return { filename, record: { ...parsed, undone: true, undoing: false } };
        }
      }
      return { filename, record: parsed };
    }
    const pending = parseUncommittedBackup(raw);
    if (!pending) return null;
    const current = readTargetQuietly(pending.file);
    if (!current) return null;
    const currentHash = sha256(current.existed ? current.text : null);
    if (currentHash !== pending.afterHash) return null;
    return { filename, record: { ...pending, committed: true } };
  }

  function readTargetQuietly(file: string): { existed: boolean; text: string | null } | null {
    try {
      return readConfinedTextStrict(options.dataRoot, file, MAX_JSON_BYTES);
    } catch {
      return null;
    }
  }

  function currentHashMatchesBefore(
    record: BackupRecord,
    current: { existed: boolean; text: string | null },
  ): boolean {
    return record.existed
      ? typeof record.before === "string" && current.existed && current.text === record.before
      : !current.existed;
  }

  function readHistoryRecords(
    limit = HISTORY_VISIBLE,
  ): Array<{ filename: string; record: BackupRecord }> {
    const files = listHistoryFiles(options.dataRoot);
    const items: Array<{ filename: string; record: BackupRecord }> = [];
    for (const filename of files) {
      if (items.length >= limit) break;
      const entry = effectiveRecord(filename);
      if (entry) items.push(entry);
    }
    return items;
  }

  function findLatestUndoable(): { filename: string; record: BackupRecord } | null {
    const files = listHistoryFiles(options.dataRoot);
    // Scan every retained record: uncommitted or unreadable records are skipped,
    // never treated as the end of the undo chain.
    for (const filename of files) {
      const entry = effectiveRecord(filename);
      if (entry && !entry.record.undone) return entry;
      if (entry) continue;
      const raw = readConfinedJsonSafe(
        options.dataRoot,
        `${HISTORY_REL_DIR}/${filename}`,
        MAX_BACKUP_BYTES,
      );
      const parsed = parseBackupRecord(raw);
      if (parsed && !parsed.undone) {
        return { filename, record: parsed };
      }
    }
    return null;
  }

  function listHistory(limit = HISTORY_VISIBLE): EditHistoryItem[] {
    return readHistoryRecords(limit).map(({ record }) => ({
      id: record.id,
      at: record.at,
      file: record.file,
      label: record.label,
      undone: record.undone,
    }));
  }

  function getState(): EditStateData {
    const layoutRaw = readConfinedJsonSafe(options.dataRoot, LAYOUT_REL_PATH);
    const layout = compactWarroomLayout(resolveWarroomLayout(layoutRaw));
    const followupsRaw = readConfinedJsonSafe(options.dataRoot, FOLLOWUPS_REL_PATH);
    const followups = cleanFollowups(followupsRaw);
    const history = listHistory(HISTORY_VISIBLE);
    const undoable = findLatestUndoable();
    const nextUndo = undoable ? { id: undoable.record.id, label: undoable.record.label } : null;
    return { layout, followups, history, nextUndo };
  }

  async function pruneHistory(): Promise<void> {
    // Count and prune only valid backup records whose id matches the file name,
    // so unrelated files in the history folder are never deleted or counted.
    const listed = listHistoryFiles(options.dataRoot);
    // Nothing can exceed the retention limit while the folder holds that few entries.
    if (listed.length <= HISTORY_KEEP) return;
    const files = listed.filter((filename) => {
      const raw = readHistoryRecordForPrune(options.dataRoot, filename);
      const parsed = parseBackupRecord(raw) ?? parseUncommittedBackup(raw);
      return parsed !== null && filename === `${parsed.id}.json`;
    });
    if (files.length <= HISTORY_KEEP) return;
    const stale = files.slice(HISTORY_KEEP);
    for (const filename of stale) {
      try {
        await unlinkConfinedFile(
          options.dataRoot,
          `${HISTORY_REL_DIR}/${filename}`,
          options.engineDir,
        );
      } catch {
        // ignore individual prune errors
      }
    }
  }

  /**
   * Reads a target file once, computes the updated JSON from that exact snapshot,
   * writes an uncommitted backup first, atomically writes the target, and then
   * marks the backup committed. If the target write fails, the uncommitted backup
   * is removed so it can never be offered for Undo.
   */
  async function mutateWithSingleSnapshot(
    relPath: string,
    compute: (parsedCurrent: unknown) => { nextJson: unknown; label: string },
  ): Promise<{ label: string; state: EditStateData }> {
    if (!ALLOWED_EDIT_FILES.has(relPath)) {
      throw new EditStoreError(400, "invalid_path", "That file cannot be edited here.");
    }
    await reconcileHistory();

    const prev = await readConfinedTextForWrite(options.dataRoot, relPath, MAX_JSON_BYTES);
    let parsedCurrent: unknown = null;
    if (prev.existed && prev.text !== null) {
      try {
        parsedCurrent = JSON.parse(stripBom(prev.text)) as unknown;
      } catch {
        throw new EditStoreError(
          409,
          "corrupt_file",
          "The existing file is not valid JSON, so Edit mode refused to overwrite it.",
        );
      }
    }

    const { nextJson, label } = compute(parsedCurrent);
    const nextText = `${JSON.stringify(nextJson, null, 2)}\n`;
    if (prev.existed && prev.text === nextText) {
      // Nothing changes on disk; do not record a no-op backup.
      return { label: "No changes to save", state: getState() };
    }
    if (Buffer.byteLength(nextText, "utf8") > MAX_JSON_BYTES) {
      throw new EditStoreError(
        413,
        "file_too_large",
        "Saved data exceeds the maximum allowed file size.",
      );
    }

    const now = nowFn();
    const at = now.toISOString();
    // Order history by a sequence that only goes up, so a clock that steps
    // backwards cannot make a new edit sort as older than earlier ones.
    let maxSeq = 0;
    for (const name of listHistoryFiles(options.dataRoot)) {
      const m = HISTORY_SEQ_RE.exec(name);
      if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
    }
    seq = Math.max(seq, maxSeq) + 1;
    const stamp = at.replace(/[-:.]/g, "");
    const id = `s${String(seq).padStart(12, "0")}-${stamp}-${randomBytes(3).toString("hex")}`;
    const backupPath = `${HISTORY_REL_DIR}/${id}.json`;
    const record: BackupRecord = {
      id,
      at,
      file: relPath,
      label,
      existed: prev.existed,
      before: prev.existed ? prev.text : null,
      afterHash: sha256(nextText),
      committed: false,
      undone: false,
    };

    // 1. Write uncommitted backup snapshot first.
    await writeConfinedAtomicText(
      options.dataRoot,
      backupPath,
      `${JSON.stringify(record, null, 2)}\n`,
      options.engineDir,
      MAX_BACKUP_BYTES,
    );

    // 2. Write the target file only if it still matches the snapshot; clean up
    // the uncommitted backup if this fails.
    try {
      await writeConfinedAtomicText(
        options.dataRoot,
        relPath,
        nextText,
        options.engineDir,
        MAX_JSON_BYTES,
        prev,
      );
    } catch (error) {
      try {
        await unlinkConfinedFile(options.dataRoot, backupPath, options.engineDir);
      } catch {
        // ignore
      }
      throw error;
    }

    // 3. Mark backup committed so Undo sees only completed edits.
    const committedRecord: BackupRecord = { ...record, committed: true };
    try {
      await writeConfinedAtomicText(
        options.dataRoot,
        backupPath,
        `${JSON.stringify(committedRecord, null, 2)}\n`,
        options.engineDir,
        MAX_BACKUP_BYTES,
      );
    } catch {
      // The target change is live; reconcileHistory() promotes this record later.
      historyClean = false;
    }
    await pruneHistory();

    return { label, state: getState() };
  }

  return {
    getState,
    listHistory,

    editLayout(body: EditLayoutBody) {
      return enqueue(() =>
        mutateWithSingleSnapshot(LAYOUT_REL_PATH, (cur) => {
          const { layout, label } = applyLayoutOp(cur, body);
          return { nextJson: layout, label };
        }),
      );
    },

    editTool(body: EditToolBody) {
      return enqueue(() =>
        mutateWithSingleSnapshot(TOOLS_PREFS_REL_PATH, (cur) => {
          const { prefs, label } = applyToolPrefOp(cur, body);
          return { nextJson: prefs, label };
        }),
      );
    },

    editFollowup(body: EditFollowupBody) {
      return enqueue(() =>
        mutateWithSingleSnapshot(FOLLOWUPS_REL_PATH, (cur) => {
          const dates = cleanFollowups(cur);
          let label: string;
          if (body.date === null) {
            delete dates[body.id];
            label = `Cleared follow-up date for ${body.id}`;
          } else {
            if (!isRealIsoDate(body.date)) {
              throw new EditStoreError(
                400,
                "invalid_date",
                "Follow-up date must be a real date in YYYY-MM-DD format.",
              );
            }
            dates[body.id] = body.date;
            label = `Set follow-up date for ${body.id} to ${body.date}`;
          }
          return { nextJson: { version: 1, dates }, label };
        }),
      );
    },

    /**
     * Marks the newest undoable record as undone WITHOUT touching its file, and only
     * when that file no longer matches the record (an outside edit blocks Undo).
     * This lets older edits, including edits to other files, be undone again.
     */
    dismissBlockedUndo(expectedId: string) {
      return enqueue(async () => {
        await reconcileHistory();
        const target = findLatestUndoable();
        if (!target) {
          throw new EditStoreError(400, "nothing_to_undo", "Nothing left to undo.");
        }
        const { filename, record } = target;
        if (record.id !== expectedId) {
          throw new EditStoreError(
            409,
            "undo_conflict",
            "A newer edit was saved in another tab. Refresh and try again.",
          );
        }
        let blocked: boolean;
        try {
          const current = await readConfinedTextForWrite(
            options.dataRoot,
            record.file,
            MAX_JSON_BYTES,
          );
          blocked = sha256(current.existed ? current.text : null) !== record.afterHash;
        } catch (error) {
          // A file replaced by a link, invalid UTF-8, or an oversized file cannot be
          // undone either, so it counts as blocked. Transient errors still propagate.
          const code = error instanceof EditStoreError ? error.code : "";
          if (code !== "symlink_refused" && code !== "corrupt_file" && code !== "file_too_large") {
            throw error;
          }
          blocked = true;
        }
        if (!blocked) {
          throw new EditStoreError(
            409,
            "undo_available",
            "That change can still be undone, so it was not skipped.",
          );
        }
        await writeConfinedAtomicText(
          options.dataRoot,
          `${HISTORY_REL_DIR}/${filename}`,
          `${JSON.stringify({ ...record, undone: true, undoing: false }, null, 2)}\n`,
          options.engineDir,
          MAX_BACKUP_BYTES,
        );
        return { dismissed: record.label, state: getState() };
      });
    },

    undoLast(expectedId?: string) {
      return enqueue(async () => {
        await reconcileHistory();
        const target = findLatestUndoable();
        if (!target) {
          throw new EditStoreError(400, "nothing_to_undo", "Nothing left to undo.");
        }
        const { filename, record } = target;
        if (expectedId !== undefined && record.id !== expectedId) {
          throw new EditStoreError(
            409,
            "undo_conflict",
            "A newer edit was saved in another tab. Refresh and try Undo again.",
          );
        }
        if (!ALLOWED_EDIT_FILES.has(record.file)) {
          throw new EditStoreError(400, "invalid_path", "Cannot undo that file.");
        }

        // Verify the file has not been modified outside Edit mode since this edit.
        const current = await readConfinedTextForWrite(
          options.dataRoot,
          record.file,
          MAX_JSON_BYTES,
        );
        const currentHash = sha256(current.existed ? current.text : null);
        if (currentHash !== record.afterHash) {
          throw new EditStoreError(
            409,
            "file_changed",
            "That file changed since this edit, so Undo was stopped to protect your newer changes.",
          );
        }

        // Mark undone after restoring target; if restoring succeeds we immediately persist undone=true.
        // Record the Undo intent first so an interrupted marker write can be
        // reconciled without guessing from file contents.
        await writeConfinedAtomicText(
          options.dataRoot,
          `${HISTORY_REL_DIR}/${filename}`,
          `${JSON.stringify({ ...record, undoing: true }, null, 2)}\n`,
          options.engineDir,
          MAX_BACKUP_BYTES,
        );

        // Restore only if the file still matches the snapshot verified above.
        try {
          if (record.existed && record.before !== null) {
            await writeConfinedAtomicText(
              options.dataRoot,
              record.file,
              record.before,
              options.engineDir,
              MAX_JSON_BYTES,
              current,
            );
          } else {
            await unlinkConfinedFile(options.dataRoot, record.file, options.engineDir, current);
          }
        } catch (error) {
          // The restore did not happen; drop the intent flag so it cannot be
          // reconciled later if the file returns to its earlier contents.
          try {
            await writeConfinedAtomicText(
              options.dataRoot,
              `${HISTORY_REL_DIR}/${filename}`,
              `${JSON.stringify({ ...record, undoing: false }, null, 2)}\n`,
              options.engineDir,
              MAX_BACKUP_BYTES,
            );
          } catch {
            historyClean = false;
          }
          throw error;
        }
        // The restore is live; if marking it undone fails, the next queued write or Undo marks it undone
        // once the file matches the restored contents.
        const updated: BackupRecord = { ...record, undone: true, undoing: false };
        try {
          await writeConfinedAtomicText(
            options.dataRoot,
            `${HISTORY_REL_DIR}/${filename}`,
            `${JSON.stringify(updated, null, 2)}\n`,
            options.engineDir,
            MAX_BACKUP_BYTES,
          );
        } catch {
          // reconcileHistory() marks this record undone later.
          historyClean = false;
        }
        return { undid: record.label, file: record.file, state: getState() };
      });
    },
  };
}
