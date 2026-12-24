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

const MAX_JSON_BYTES = 256 * 1024;
const RETRY_DELAYS_MS = [15, 35, 75, 150] as const;
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;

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
}

export interface EditStore {
  getState(): EditStateData;
  listHistory(limit?: number): EditHistoryItem[];
  editLayout(body: EditLayoutBody): Promise<{ label: string; state: EditStateData }>;
  editTool(body: EditToolBody): Promise<{ label: string; state: EditStateData }>;
  editFollowup(body: EditFollowupBody): Promise<{ label: string; state: EditStateData }>;
  undoLast(): Promise<{ undid: string; file: string; state: EditStateData }>;
}

interface BackupRecord {
  id: string;
  at: string;
  file: string;
  label: string;
  existed: boolean;
  before: string | null;
  afterHash: string;
  undone: boolean;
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

  // note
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

function isWithinRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function hasSymlinkSegment(realRoot: string, targetPath: string): boolean {
  const rel = relative(realRoot, targetPath);
  if (rel.startsWith("..") || isAbsolute(rel)) return true;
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

function assertNotInsideEngine(candidateReal: string, engineDir?: string): void {
  if (!engineDir) return;
  let realEngine: string;
  try {
    realEngine = realpathSync.native(engineDir);
  } catch {
    realEngine = resolve(engineDir);
  }
  if (isWithinRoot(realEngine, candidateReal)) {
    throw new EditStoreError(400, "engine_protected", "Refusing to write inside engine/.");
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
 * Reads a confined regular file as UTF-8 text, or returns null when missing or
 * invalid. Refuses symlinks, directories, paths outside dataRoot, and files
 * larger than maxBytes.
 */
function readConfinedText(
  dataRoot: string,
  relPath: string,
  maxBytes = MAX_JSON_BYTES,
): { existed: boolean; text: string | null } {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(dataRoot);
  } catch {
    return { existed: false, text: null };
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
    fd = openSync(abs, constants.O_RDONLY | NOFOLLOW_FLAG);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) {
      return { existed: false, text: null };
    }
    const realAbs = realpathSync.native(abs);
    if (!isWithinRoot(realRoot, realAbs)) {
      throw new EditStoreError(400, "invalid_path", "Target path escapes the workspace root.");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(st.size, 1), 65536));
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        return { existed: false, text: null };
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { existed: true, text: Buffer.concat(chunks, total).toString("utf8") };
  } catch (error) {
    if (error instanceof EditStoreError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { existed: false, text: null };
    }
    if (code === "ELOOP") {
      throw new EditStoreError(400, "symlink_refused", "Refusing to read a symbolic link.");
    }
    return { existed: false, text: null };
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

function readConfinedJsonSafe(dataRoot: string, relPath: string): unknown {
  try {
    const res = readConfinedText(dataRoot, relPath);
    if (!res.existed || res.text === null) return null;
    return JSON.parse(res.text) as unknown;
  } catch {
    return null;
  }
}

/**
 * Atomically writes UTF-8 text to a confined file inside dataRoot. Refuses
 * symlinks, non-regular destinations, and writes inside engine/. Records temp
 * file identity immediately at open so partial write failures still clean up.
 */
async function writeConfinedAtomicText(
  dataRoot: string,
  relPath: string,
  text: string,
  engineDir?: string,
): Promise<void> {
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
  const dir = dirname(target);
  if (hasSymlinkSegment(realRoot, dir)) {
    throw new EditStoreError(400, "symlink_refused", "Target directory contains a symbolic link.");
  }
  mkdirSync(dir, { recursive: true });

  const realDir = realpathSync.native(dir);
  if (!isWithinRoot(realRoot, realDir) || hasSymlinkSegment(realRoot, dir)) {
    throw new EditStoreError(400, "invalid_path", "Target directory escapes the workspace root.");
  }
  assertNotInsideEngine(realDir, engineDir);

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

  const content = Buffer.from(text, "utf8");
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
    // Record identity immediately at open so a mid-write failure still cleans up.
    tmpIdentity = identityOf(fstatSync(fd, { bigint: true }));
    let offset = 0;
    while (offset < content.length) {
      const written = writeSync(fd, content, offset, content.length - offset);
      if (written <= 0) break;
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
      assertNotInsideEngine(realDir, engineDir);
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
      renameSync(tmpPath, target);
    });
    committed = true;
  } catch (error) {
    if (fd !== null) {
      try {
        // Refresh size before closing so inode-0 identity matches partial writes.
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
    if (!committed && parentStillVerified() && tmpStillOwned()) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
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
  assertNotInsideEngine(realDir, engineDir);

  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new EditStoreError(400, "symlink_refused", "Refusing to remove a non-regular file.");
    }
  } catch (error) {
    if (error instanceof EditStoreError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return;
    throw new EditStoreError(500, "write_failed", "Could not verify file before removal.");
  }

  await retryTransientFs(() => {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new EditStoreError(400, "symlink_refused", "Refusing to remove a non-regular file.");
    }
    unlinkSync(target);
  });
}

// ---------------------------------------------------------------- history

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
  return {
    id: r.id,
    at: r.at,
    file: r.file,
    label: r.label,
    existed: r.existed,
    before: r.before,
    afterHash: r.afterHash,
    undone: r.undone,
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

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = queue.then(task);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function readHistoryRecords(
    limit = HISTORY_VISIBLE,
  ): Array<{ filename: string; record: BackupRecord }> {
    const files = listHistoryFiles(options.dataRoot);
    const items: Array<{ filename: string; record: BackupRecord }> = [];
    for (const filename of files) {
      if (items.length >= limit) break;
      const raw = readConfinedJsonSafe(options.dataRoot, `${HISTORY_REL_DIR}/${filename}`);
      const parsed = parseBackupRecord(raw);
      if (parsed) items.push({ filename, record: parsed });
    }
    return items;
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
    return { layout, followups, history };
  }

  async function pruneHistory(): Promise<void> {
    const files = listHistoryFiles(options.dataRoot);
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

  async function commitWithBackup(
    relPath: string,
    nextJson: unknown,
    label: string,
  ): Promise<{ label: string; state: EditStateData }> {
    if (!ALLOWED_EDIT_FILES.has(relPath)) {
      throw new EditStoreError(400, "invalid_path", "That file cannot be edited here.");
    }
    const prev = readConfinedText(options.dataRoot, relPath);
    const nextText = `${JSON.stringify(nextJson, null, 2)}\n`;
    const now = nowFn();
    const at = now.toISOString();
    seq = (seq + 1) % 10000;
    const stamp = at.replace(/[-:.]/g, "");
    const id = `${stamp}-${String(seq).padStart(4, "0")}-${randomBytes(3).toString("hex")}`;
    const record: BackupRecord = {
      id,
      at,
      file: relPath,
      label,
      existed: prev.existed,
      before: prev.existed ? prev.text : null,
      afterHash: sha256(nextText),
      undone: false,
    };

    // Save the backup snapshot first, then atomically write the target file.
    await writeConfinedAtomicText(
      options.dataRoot,
      `${HISTORY_REL_DIR}/${id}.json`,
      `${JSON.stringify(record, null, 2)}\n`,
      options.engineDir,
    );
    await writeConfinedAtomicText(options.dataRoot, relPath, nextText, options.engineDir);
    await pruneHistory();

    return { label, state: getState() };
  }

  return {
    getState,
    listHistory,

    editLayout(body: EditLayoutBody) {
      return enqueue(async () => {
        const curRaw = readConfinedJsonSafe(options.dataRoot, LAYOUT_REL_PATH);
        const { layout, label } = applyLayoutOp(curRaw, body);
        return commitWithBackup(LAYOUT_REL_PATH, layout, label);
      });
    },

    editTool(body: EditToolBody) {
      return enqueue(async () => {
        const curRaw = readConfinedJsonSafe(options.dataRoot, TOOLS_PREFS_REL_PATH);
        const { prefs, label } = applyToolPrefOp(curRaw, body);
        return commitWithBackup(TOOLS_PREFS_REL_PATH, prefs, label);
      });
    },

    editFollowup(body: EditFollowupBody) {
      return enqueue(async () => {
        const curRaw = readConfinedJsonSafe(options.dataRoot, FOLLOWUPS_REL_PATH);
        const dates = cleanFollowups(curRaw);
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
        return commitWithBackup(FOLLOWUPS_REL_PATH, { version: 1, dates }, label);
      });
    },

    undoLast() {
      return enqueue(async () => {
        const records = readHistoryRecords(HISTORY_KEEP);
        const target = records.find((item) => !item.record.undone);
        if (!target) {
          throw new EditStoreError(400, "nothing_to_undo", "Nothing left to undo.");
        }
        const { filename, record } = target;
        if (!ALLOWED_EDIT_FILES.has(record.file)) {
          throw new EditStoreError(400, "invalid_path", "Cannot undo that file.");
        }
        if (record.existed && record.before !== null) {
          await writeConfinedAtomicText(
            options.dataRoot,
            record.file,
            record.before,
            options.engineDir,
          );
        } else {
          await unlinkConfinedFile(options.dataRoot, record.file, options.engineDir);
        }
        const updated: BackupRecord = { ...record, undone: true };
        await writeConfinedAtomicText(
          options.dataRoot,
          `${HISTORY_REL_DIR}/${filename}`,
          `${JSON.stringify(updated, null, 2)}\n`,
          options.engineDir,
        );
        return { undid: record.label, file: record.file, state: getState() };
      });
    },
  };
}
