import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { engineDirLock } from "../applications/engine.ts";
import { repoRootFromImport } from "../paths.ts";
import { isInsideByIdentity, isMissingError } from "../server/files.ts";
import {
  MAX_PARAM_FILE_BYTES,
  PRESET_FILES,
  type PortalQueryItem,
  type PresetFileName,
  type PresetHistoryEntry,
  type PresetSummary,
  type TargetingParams,
} from "./schema.ts";

const MAX_HISTORY_ON_DISK = 200;
const WINDOWS_RESERVED_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 10 }, (_, i) => "com" + String(i)),
  ...Array.from({ length: 10 }, (_, i) => "lpt" + String(i)),
]);
const VISIBLE_HISTORY_LIMIT = 5;
const MAX_MANIFEST_BYTES = 256_000;
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const RETRY_DELAYS_MS = [25, 50, 100];

export class TargetingError extends Error {
  readonly status: number;
  readonly code: string;

  /** Snapshot revision of the colliding destination, sent with preset_exists conflicts. */
  readonly snapshotRevision?: string;

  constructor(status: number, code: string, message: string, snapshotRevision?: string) {
    super(message);
    this.name = "TargetingError";
    this.status = status;
    this.code = code;
    if (snapshotRevision !== undefined) this.snapshotRevision = snapshotRevision;
  }
}

interface PresetManifestEntry {
  name: string;
  saved: string;
  files?: PresetFileName[];
}

interface PresetManifest {
  active: string | null;
  presets: Record<string, PresetManifestEntry>;
  history: PresetHistoryEntry[];
  /**
   * Counts completed switches and resets. Unlike the active slug or file bytes, it
   * always changes when the live files are swapped, even between presets whose
   * files are identical, so a stale editor draft can be detected. Saving a preset
   * (Save As or overwrite) leaves the live files alone and keeps it unchanged.
   */
  generation: number;
}

export interface PresetListResult {
  active: string | null;
  presets: PresetSummary[];
  history: PresetHistoryEntry[];
}

export interface PresetMutationResult {
  ok: true;
  slug: string;
  note?: string;
}

export interface FileWriteOps {
  writeAtomic: (targetPath: string, data: Buffer) => Promise<void>;
  removeFile: (targetPath: string) => Promise<void>;
}

/** Per-workspace mutex so reads and mutations always observe a consistent preset state. */
const workspaceLocks = new Map<string, Promise<void>>();

const DEFAULT_ENGINE_DIR = resolve(repoRootFromImport(import.meta.url), "engine");

async function demoCrossProcessLockDir(dataRoot: string, override: string): Promise<string> {
  const normalize = (path: string): string =>
    process.platform === "win32" ? path.toLowerCase() : path;
  const expected = join(resolve(dataRoot), ".arsenal-locks");
  if (!isAbsolute(override) || normalize(resolve(override)) !== normalize(expected)) {
    throw new TargetingError(
      503,
      "workspace_busy",
      "The demo lock folder must be inside the demo workspace.",
    );
  }
  const canonicalRoot = await realpath(dataRoot);
  const dir = join(canonicalRoot, ".arsenal-locks");
  try {
    await mkdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new TargetingError(
      503,
      "workspace_busy",
      "The demo lock folder must not be a linked folder.",
    );
  }
  const canonical = await realpath(dir);
  if (normalize(dirname(canonical)) !== normalize(canonicalRoot)) {
    throw new TargetingError(
      503,
      "workspace_busy",
      "The demo lock folder must be inside the demo workspace.",
    );
  }
  return canonical;
}

/**
 * Cross-process lock directory under the user's home folder, keyed by the real
 * workspace path, so two server processes sharing one workspace serialize preset
 * changes even when they use different TEMP or TMP folders, without writing lock
 * files into the workspace (or the protected engine/).
 */
async function crossProcessLockDir(dataRoot: string): Promise<string> {
  let keyPath = resolve(dataRoot);
  try {
    keyPath = await realpath(dataRoot);
  } catch {
    // Missing workspace: fall back to the resolved path; the operation fails later.
  }
  if (process.platform === "win32") keyPath = keyPath.toLowerCase();
  const key = createHash("sha256").update(keyPath).digest("hex").slice(0, 16);
  // Demo mode keeps its lock files inside the throwaway demo workspace.
  const override = process.env.CAREER_ARSENAL_LOCK_DIR?.trim();
  if (process.env.CAREER_ARSENAL_DEMO?.trim() === "1" && override) {
    const demoBase = await demoCrossProcessLockDir(dataRoot, override);
    return join(demoBase, "arsenal-targeting-" + key + ".lock");
  }
  const base = join(homedir(), ".arsenal-locks");
  await mkdir(base, { recursive: true });
  return join(base, "arsenal-targeting-" + key + ".lock");
}

async function withCrossProcessLock<T>(dataRoot: string, fn: () => Promise<T>): Promise<T> {
  let lock;
  try {
    lock = await engineDirLock.acquireDirLock(await crossProcessLockDir(dataRoot), {
      timeoutMs: 10_000,
      retryMs: 50,
      staleMs: 60_000,
      owner: { source: "targeting" },
    });
  } catch {
    throw new TargetingError(
      503,
      "workspace_busy",
      "Another server process is using this workspace's targeting files. Try again in a moment.",
    );
  }
  try {
    return await fn();
  } finally {
    try {
      lock.release();
    } catch {
      // Best-effort lock release; stale locks are reclaimed by the lock helper.
    }
  }
}

/**
 * Runs fn while holding both the in-process workspace mutex and a cross-process
 * directory lock, then recovers any interrupted preset transaction first.
 */
export async function withWorkspaceLock<T>(
  dataRoot: string,
  fn: () => Promise<T>,
  options: { engineDir?: string } = {},
): Promise<T> {
  const key = resolve(dataRoot);
  const prev = workspaceLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  const chained = prev.then(() => gate);
  workspaceLocks.set(key, chained);
  await prev;
  try {
    return await withCrossProcessLock(dataRoot, async () => {
      await recoverInterruptedTransaction(dataRoot, options.engineDir);
      return fn();
    });
  } finally {
    release();
    if (workspaceLocks.get(key) === chained) {
      workspaceLocks.delete(key);
    }
  }
}

/**
 * Refuses targeting mutations when the workspace resolves inside the imported
 * engine/ directory, which this app never writes to. Reads stay allowed.
 */
export async function assertTargetingWritable(
  dataRoot: string,
  engineDir: string = DEFAULT_ENGINE_DIR,
): Promise<void> {
  let realEngine: string;
  try {
    realEngine = await realpath(engineDir);
  } catch (error) {
    if (isMissingError(error)) return;
    throw new TargetingError(
      500,
      "workspace_error",
      "Could not verify the protected engine directory, so nothing was written.",
    );
  }
  let realRoot: string;
  try {
    realRoot = await realpath(dataRoot);
  } catch (error) {
    if (isMissingError(error)) {
      throw new TargetingError(500, "workspace_missing", "Workspace folder was not found.");
    }
    throw error;
  }
  if (realRoot === realEngine || (await isInsideByIdentity(realEngine, realRoot))) {
    throw new TargetingError(
      403,
      "protected_path",
      "Targeting cannot change files inside the engine directory. Start the app with CAREER_OPS_ROOT pointing at a workspace outside engine/.",
    );
  }
}

/** Normalizes a preset name into an idempotent lowercase ASCII slug (max 40 chars, no trailing hyphen). */
export function slugifyPresetName(name: string): string {
  return String(name)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
}

export function presetsDir(dataRoot: string): string {
  return join(dataRoot, "data", "presets");
}

function fsErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? code : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

async function retryTransientFs<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const code = fsErrorCode(error);
      const delay = RETRY_DELAYS_MS[attempt];
      if (delay !== undefined && code !== null && TRANSIENT_FS_CODES.has(code)) {
        await sleep(delay);
        continue;
      }
      throw error;
    }
  }
}

/**
 * Ensures every existing segment along dataRoot -> relSegments is not a symlink
 * or junction and resolves inside the real dataRoot.
 */
export async function assertSafeTargetPath(
  dataRoot: string,
  relSegments: readonly string[],
): Promise<string> {
  let realRoot: string;
  try {
    realRoot = await realpath(dataRoot);
  } catch (error) {
    if (isMissingError(error)) {
      throw new TargetingError(500, "workspace_missing", "Workspace folder was not found.");
    }
    throw error;
  }

  let current = realRoot;
  for (const segment of relSegments) {
    if (!segment || segment === "." || segment === ".." || /[\\/]/.test(segment)) {
      throw new TargetingError(400, "invalid_path", "Invalid targeting file path.");
    }
    current = join(current, segment);
    try {
      const st = await lstat(current);
      if (st.isSymbolicLink()) {
        throw new TargetingError(
          403,
          "symlink_blocked",
          "Symlinks are not allowed inside targeting paths.",
        );
      }
      const realCurrent = await realpath(current);
      if (!(await isInsideByIdentity(realRoot, realCurrent))) {
        throw new TargetingError(
          403,
          "path_outside_root",
          "This path is outside the workspace folder.",
        );
      }
    } catch (error) {
      if (error instanceof TargetingError) throw error;
      if (isMissingError(error)) {
        continue;
      }
      throw error;
    }
  }
  return current;
}

/**
 * Reads a file confined to dataRoot using O_NOFOLLOW (where supported) and
 * enforces a strict byte cap before allocating memory.
 */
export async function readConfinedBufferBounded(
  dataRoot: string,
  relSegments: readonly string[],
  maxBytes: number = MAX_PARAM_FILE_BYTES,
): Promise<Buffer | null> {
  const target = await assertSafeTargetPath(dataRoot, relSegments);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(target, flags);
  } catch (error) {
    if (isMissingError(error)) return null;
    if (fsErrorCode(error) === "ELOOP") {
      throw new TargetingError(
        403,
        "symlink_blocked",
        "Symlinks are not allowed inside targeting paths.",
      );
    }
    throw error;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new TargetingError(400, "not_a_file", "This targeting path is not a regular file.");
    }
    if (st.size > maxBytes) {
      throw new TargetingError(
        413,
        "file_too_large",
        "Targeting file exceeds the " + String(maxBytes) + "-byte limit.",
      );
    }
    const buf = await handle.readFile();
    if (buf.byteLength > maxBytes) {
      throw new TargetingError(
        413,
        "file_too_large",
        "Targeting file exceeds the " + String(maxBytes) + "-byte limit.",
      );
    }
    return buf;
  } finally {
    await handle.close();
  }
}

/** Private mode for new files; an existing file keeps its current permission bits. */
async function replacementMode(targetPath: string): Promise<number> {
  try {
    const st = await lstat(targetPath);
    if (st.isFile()) return st.mode & 0o777;
  } catch (error) {
    if (!isMissingError(error)) throw error;
  }
  return 0o600;
}

async function atomicWriteBuffer(targetPath: string, data: Buffer): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, "." + basename(targetPath) + "." + randomUUID() + ".tmp");
  try {
    const mode = await replacementMode(targetPath);
    await writeFile(tempPath, data, { mode });
    // writeFile applies the umask, so set the intended bits explicitly (no-op on Windows).
    if (process.platform !== "win32") await chmod(tempPath, mode);
    await retryTransientFs(() => rename(tempPath, targetPath));
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function removeFileIfPresent(targetPath: string): Promise<void> {
  try {
    await retryTransientFs(() => unlink(targetPath));
  } catch (error) {
    if (!isMissingError(error)) throw error;
  }
}

const DEFAULT_FILE_OPS: FileWriteOps = {
  writeAtomic: atomicWriteBuffer,
  removeFile: removeFileIfPresent,
};

const PRESET_FILE_SET = new Set<string>(PRESET_FILES);

/** Friendly label for one of the three preset files, for user-facing messages. */
function presetFileLabel(rel: string): string {
  if (rel === "modes/_profile.md") return "Profile";
  if (rel === "modes/_brief.md") return "Triage Brief";
  if (rel === "portals.yml") return "Portals";
  return "targeting";
}

function corruptManifest(detail: string): TargetingError {
  return new TargetingError(
    500,
    "manifest_corrupt",
    "The saved preset list " +
      detail +
      " Fix or move data/presets/presets.json before changing presets.",
  );
}

/**
 * Validates a recorded presence list strictly. Returns undefined only when the
 * field is absent (legacy entries). Any malformed value is manifest corruption.
 */
function parsePresetFilesList(raw: unknown): PresetFileName[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw corruptManifest("lists saved files in an unexpected format.");
  const out: PresetFileName[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !PRESET_FILE_SET.has(item)) {
      throw corruptManifest("lists saved files in an unexpected format.");
    }
    if (out.includes(item as PresetFileName)) {
      throw corruptManifest("lists the same preset file twice.");
    }
    out.push(item as PresetFileName);
  }
  return out;
}

/**
 * Reads presets.json. Returns an empty manifest ONLY when the file does not exist.
 * Throws TargetingError(500, manifest_corrupt) when the file exists but is malformed
 * in any way (invalid JSON, bad structure, malformed entries, files lists, active
 * reference, or history), so a later save never silently drops or overwrites presets.
 */
async function readManifest(dataRoot: string): Promise<PresetManifest> {
  return (await readManifestWithBytes(dataRoot)).manifest;
}

/** Reads presets.json once and returns both the parsed manifest and the exact bytes read. */
async function readManifestWithBytes(
  dataRoot: string,
): Promise<{ manifest: PresetManifest; bytes: Buffer | null }> {
  const buf = await readConfinedBufferBounded(
    dataRoot,
    ["data", "presets", "presets.json"],
    MAX_MANIFEST_BYTES,
  );
  if (buf === null) {
    return {
      manifest: { active: null, presets: {}, history: [], generation: 0 },
      bytes: null,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(strictUtf8.decode(buf));
  } catch {
    throw corruptManifest("is corrupt.");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw corruptManifest("has an invalid structure.");
  }

  const obj = parsed as Record<string, unknown>;
  if (
    !Object.hasOwn(obj, "presets") ||
    typeof obj.presets !== "object" ||
    obj.presets === null ||
    Array.isArray(obj.presets)
  ) {
    throw corruptManifest("is missing or invalid.");
  }
  const presets: Record<string, PresetManifestEntry> = Object.create(null) as Record<
    string,
    PresetManifestEntry
  >;
  if (obj.presets) {
    for (const [rawSlug, entry] of Object.entries(obj.presets as Record<string, unknown>)) {
      const slug = slugifyPresetName(rawSlug);
      if (!slug || slug !== rawSlug)
        throw corruptManifest("contains a preset with an invalid internal name.");
      if (WINDOWS_RESERVED_NAMES.has(slug)) {
        throw corruptManifest('uses the reserved Windows name "' + rawSlug + '" as a preset id.');
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw corruptManifest('has an invalid entry for preset "' + rawSlug + '".');
      }
      const rec = entry as Record<string, unknown>;
      if (rec.name !== undefined && typeof rec.name !== "string") {
        throw corruptManifest('has an invalid name for preset "' + rawSlug + '".');
      }
      if (rec.saved !== undefined && typeof rec.saved !== "string") {
        throw corruptManifest('has an invalid saved time for preset "' + rawSlug + '".');
      }
      const files = parsePresetFilesList(rec.files);
      presets[slug] = {
        name:
          typeof rec.name === "string" && rec.name.trim().length > 0
            ? rec.name.trim().slice(0, 60)
            : slug,
        saved: typeof rec.saved === "string" ? rec.saved : "",
        ...(files !== undefined ? { files } : {}),
      };
    }
  }

  let active: string | null = null;
  if (obj.active !== undefined && obj.active !== null) {
    if (typeof obj.active !== "string" || !Object.hasOwn(presets, obj.active)) {
      throw corruptManifest("points at a preset that does not exist.");
    }
    active = obj.active;
  }

  const history: PresetHistoryEntry[] = [];
  if (obj.history !== undefined) {
    if (!Array.isArray(obj.history)) throw corruptManifest("has an invalid history list.");
    for (const item of obj.history) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw corruptManifest("has an invalid history entry.");
      }
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.slug !== "string" ||
        typeof rec.at !== "string" ||
        slugifyPresetName(rec.slug) !== rec.slug ||
        !Object.hasOwn(presets, rec.slug)
      ) {
        throw corruptManifest("has an invalid history entry.");
      }
      history.push({ slug: rec.slug, at: rec.at });
    }
  }

  let generation = 0;
  if (obj.generation !== undefined) {
    if (
      typeof obj.generation !== "number" ||
      !Number.isSafeInteger(obj.generation) ||
      obj.generation < 0
    ) {
      throw corruptManifest("has an invalid change counter.");
    }
    generation = obj.generation;
  }

  return {
    manifest: {
      active,
      presets: { ...presets },
      history: history.slice(-MAX_HISTORY_ON_DISK),
      generation,
    },
    bytes: buf,
  };
}

function splitPresetFile(rel: PresetFileName): string[] {
  return rel.split("/");
}

interface PlannedFileChange {
  targetPath: string;
  nextBytes: Buffer | null;
  prevBytes: Buffer | null;
}

const TX_JOURNAL_REL = ["data", "presets", ".targeting-tx.json"] as const;
const MAX_JOURNAL_BYTES = 16_000_000;

interface JournalEntry {
  rel: string[];
  prev: string | null;
  /** Revision of the bytes the transaction intended to leave at this path. */
  next: string;
}

type JournalState = "pending" | "committed";

function rollbackFailedError(): TargetingError {
  return new TargetingError(
    500,
    "rollback_failed",
    "A preset change failed and could not be fully rolled back. The original files are kept in the recovery file (data/presets/.targeting-tx.json) and recovery is retried automatically; check file permissions or locks and reload.",
  );
}

function journalConflictError(): TargetingError {
  return new TargetingError(
    500,
    "rollback_failed",
    "The targeting recovery file (data/presets/.targeting-tx.json) was kept because some preset files were changed outside the app after the interrupted change. Nothing was restored over those edits. Compare the recovery file with the preset files, keep the version you want, then move the recovery file aside.",
  );
}

const LIVE_FILE_RELS: readonly (readonly string[])[] = PRESET_FILES.map((file) => file.split("/"));

function sameRel(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((part, i) => part === b[i]);
}

/** Accepts only exact path component arrays, never a single component containing slashes. */
function allowedJournalRel(rel: unknown): rel is string[] {
  if (!Array.isArray(rel) || !rel.every((part) => typeof part === "string")) return false;
  const parts = rel as string[];
  if (LIVE_FILE_RELS.some((live) => sameRel(live, parts))) return true;
  if (sameRel(parts, ["data", "presets", "presets.json"])) return true;
  return (
    parts.length === 4 &&
    parts[0] === "data" &&
    parts[1] === "presets" &&
    typeof parts[2] === "string" &&
    parts[2].length > 0 &&
    slugifyPresetName(parts[2]) === parts[2] &&
    !WINDOWS_RESERVED_NAMES.has(parts[2]) &&
    PRESET_FILES.some((file) => basename(file) === parts[3])
  );
}

async function relFromRoot(dataRoot: string, targetPath: string): Promise<string[]> {
  const realRoot = await realpath(dataRoot);
  const rel = relative(realRoot, targetPath).split(sep).filter(Boolean);
  if (!allowedJournalRel(rel)) {
    throw new TargetingError(500, "invalid_path", "Unexpected targeting transaction path.");
  }
  return rel;
}

function contentRevision(buf: Buffer | null): string {
  const hash = createHash("sha256");
  hash.update(buf === null ? "missing\0" : "present\0");
  if (buf !== null) hash.update(buf);
  return hash.digest("hex").slice(0, 32);
}

async function readJournalTarget(dataRoot: string, rel: readonly string[]): Promise<Buffer | null> {
  const limit = sameRel(rel, ["data", "presets", "presets.json"])
    ? MAX_MANIFEST_BYTES
    : MAX_PARAM_FILE_BYTES;
  return readConfinedBufferBounded(dataRoot, rel, limit);
}

function bytesEqual(a: Buffer | null, b: Buffer | null): boolean {
  if (a === null || b === null) return a === b;
  return a.equals(b);
}

/**
 * Restores journaled previous bytes, but only where the file still holds what the
 * transaction wrote. A file that already holds its previous bytes is left alone,
 * and a file holding anything else was edited outside the transaction: it is never
 * overwritten and the caller keeps the journal. Every target is checked before any
 * file is modified, so a conflict never leaves a partial restore.
 */
async function restoreJournalEntries(
  dataRoot: string,
  entries: readonly JournalEntry[],
): Promise<"restored" | "conflict" | "failed"> {
  const plan: { entry: JournalEntry; prev: Buffer | null }[] = [];
  try {
    for (const entry of entries) {
      const prev = entry.prev === null ? null : Buffer.from(entry.prev, "base64");
      const current = await readJournalTarget(dataRoot, entry.rel);
      const currentRev = contentRevision(current);
      if (bytesEqual(current, prev)) continue;
      if (currentRev !== entry.next) return "conflict";
      plan.push({ entry, prev });
    }
  } catch {
    return "failed";
  }
  let ok = true;
  for (let i = plan.length - 1; i >= 0; i -= 1) {
    const item = plan[i];
    if (!item) continue;
    try {
      const target = await assertSafeTargetPath(dataRoot, item.entry.rel);
      if (item.prev === null) {
        await removeFileIfPresent(target);
      } else {
        await atomicWriteBuffer(target, item.prev);
      }
    } catch {
      ok = false;
    }
  }
  return ok ? "restored" : "failed";
}

async function removeJournal(dataRoot: string): Promise<void> {
  const journal = await assertSafeTargetPath(dataRoot, TX_JOURNAL_REL);
  await removeFileIfPresent(journal);
}

async function writeJournal(
  dataRoot: string,
  state: JournalState,
  entries: readonly JournalEntry[],
): Promise<void> {
  const journalPath = await assertSafeTargetPath(dataRoot, TX_JOURNAL_REL);
  await atomicWriteBuffer(
    journalPath,
    Buffer.from(JSON.stringify({ version: 2, state, entries }) + "\n", "utf8"),
  );
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const REVISION_RE = /^[0-9a-f]{32}$/;

function decodeCanonicalBase64(value: string): Buffer | null {
  if (!BASE64_RE.test(value)) return null;
  const buf = Buffer.from(value, "base64");
  return buf.toString("base64") === value ? buf : null;
}

/**
 * Recovers an interrupted preset transaction left by a failed rollback or a crash.
 * Runs under the workspace locks before every targeting read or mutation.
 */
async function recoverInterruptedTransaction(dataRoot: string, engineDir?: string): Promise<void> {
  let buf: Buffer | null;
  try {
    buf = await readConfinedBufferBounded(dataRoot, TX_JOURNAL_REL, MAX_JOURNAL_BYTES);
  } catch (error) {
    if (error instanceof TargetingError && error.code === "workspace_missing") return;
    // A symlinked data folder is refused by targeting itself; read-only callers such as
    // GET /api/profile must not fail just because recovery cannot inspect the journal.
    if (error instanceof TargetingError && error.code === "symlink_blocked") return;
    if (error instanceof TargetingError && error.code === "file_too_large") {
      throw new TargetingError(
        500,
        "rollback_failed",
        "The targeting recovery file (data/presets/.targeting-tx.json) is too large to be valid. Inspect it and the preset files before continuing.",
      );
    }
    throw error;
  }
  if (buf === null) return;
  // Recovery writes files, so never replay a journal inside the protected engine directory.
  try {
    await assertTargetingWritable(dataRoot, engineDir);
  } catch (error) {
    if (error instanceof TargetingError && error.code === "protected_path") return;
    throw error;
  }
  let entries: JournalEntry[];
  let state: JournalState;
  try {
    const parsed = JSON.parse(buf.toString("utf8")) as {
      version?: unknown;
      state?: unknown;
      entries?: unknown;
    };
    if (parsed.version !== 2 || !Array.isArray(parsed.entries)) throw new Error("bad journal");
    if (parsed.state !== "pending" && parsed.state !== "committed") {
      throw new Error("bad journal state");
    }
    state = parsed.state;
    const seen = new Set<string>();
    entries = parsed.entries.map((item: unknown) => {
      const rec = item as { rel?: unknown; prev?: unknown; next?: unknown };
      if (
        !rec ||
        typeof rec !== "object" ||
        !allowedJournalRel(rec.rel) ||
        !(rec.prev === null || typeof rec.prev === "string") ||
        typeof rec.next !== "string" ||
        !REVISION_RE.test(rec.next)
      ) {
        throw new Error("bad journal entry");
      }
      const key = rec.rel.join("/");
      if (seen.has(key)) throw new Error("duplicate journal path");
      seen.add(key);
      if (rec.prev !== null) {
        const decoded = decodeCanonicalBase64(rec.prev);
        const limit =
          key === "data/presets/presets.json" ? MAX_MANIFEST_BYTES : MAX_PARAM_FILE_BYTES;
        if (decoded === null || decoded.byteLength > limit) throw new Error("bad journal backup");
      }
      return { rel: rec.rel, prev: rec.prev, next: rec.next };
    });
  } catch {
    throw new TargetingError(
      500,
      "rollback_failed",
      "The targeting recovery file (data/presets/.targeting-tx.json) is unreadable. Inspect it and the preset files before continuing.",
    );
  }
  // A committed journal only needs removal; its transaction finished successfully.
  if (state === "pending") {
    const outcome = await restoreJournalEntries(dataRoot, entries);
    if (outcome === "conflict") throw journalConflictError();
    if (outcome !== "restored") throw rollbackFailedError();
  }
  if (state === "committed") {
    // A committed journal is inert: if it cannot be removed now, reads and changes stay
    // consistent and removal is retried by the next operation.
    await removeJournal(dataRoot).catch(() => undefined);
    return;
  }
  await removeJournal(dataRoot);
}

/**
 * Applies a batch of file updates (writes and deletions) with full reverse-order
 * rollback if any step fails. Before touching anything, the previous bytes of every
 * target are written to a recovery journal together with the revision of the bytes
 * the transaction intends to leave there. Immediately before each live file is
 * replaced or deleted, it is re-read and compared with its planned previous bytes,
 * so an outside edit made during the transaction aborts it with 409 instead of
 * being lost. The journal is marked committed after success and then removed; if
 * rollback fails, it stays on disk, a distinct rollback_failed error is raised, and
 * every later targeting operation retries recovery before proceeding.
 */
async function applyTransactionalChanges(
  dataRoot: string,
  changes: readonly PlannedFileChange[],
  ops: FileWriteOps,
): Promise<void> {
  const entries: JournalEntry[] = [];
  for (const change of changes) {
    entries.push({
      rel: await relFromRoot(dataRoot, change.targetPath),
      prev: change.prevBytes === null ? null : change.prevBytes.toString("base64"),
      next: contentRevision(change.nextBytes),
    });
  }
  await writeJournal(dataRoot, "pending", entries);

  const applied: PlannedFileChange[] = [];
  // The change whose write or delete was started but did not finish.
  let attempted: PlannedFileChange | null = null;
  try {
    for (const [index, change] of changes.entries()) {
      const entry = entries[index];
      // Re-read every destination (live files, snapshots, and the manifest) right before
      // changing it, so an outside edit made after planning is never overwritten.
      if (entry) {
        const current = await readJournalTarget(dataRoot, entry.rel);
        if (!bytesEqual(current, change.prevBytes)) throw liveFilesChangedError();
      }
      attempted = change;
      if (change.nextBytes === null) {
        await ops.removeFile(change.targetPath);
      } else {
        await ops.writeAtomic(change.targetPath, change.nextBytes);
      }
      applied.push(change);
      attempted = null;
    }
  } catch (error) {
    // Only paths this transaction wrote, deleted, or tried to change are rolled back.
    // Later paths it never touched may hold outside edits, which are left alone.
    const touched = attempted && !applied.includes(attempted) ? [...applied, attempted] : applied;
    let rolledBack = true;
    for (let i = touched.length - 1; i >= 0; i -= 1) {
      const prev = touched[i];
      if (!prev) continue;
      try {
        const rel = await relFromRoot(dataRoot, prev.targetPath);
        const current = await readJournalTarget(dataRoot, rel);
        if (bytesEqual(current, prev.prevBytes)) continue;
        // Never roll back over bytes this transaction did not write.
        if (!bytesEqual(current, prev.nextBytes)) {
          rolledBack = false;
          continue;
        }
        if (prev.prevBytes === null) {
          await ops.removeFile(prev.targetPath);
        } else {
          await ops.writeAtomic(prev.targetPath, prev.prevBytes);
        }
      } catch {
        rolledBack = false;
      }
    }
    if (rolledBack) {
      // Confirm every touched path is back to its previous bytes, including a path the
      // failed step may have damaged without being recorded as applied.
      try {
        for (const change of touched) {
          const entry = {
            rel: await relFromRoot(dataRoot, change.targetPath),
            prev: change.prevBytes === null ? null : change.prevBytes.toString("base64"),
          };
          const prev = entry.prev === null ? null : Buffer.from(entry.prev, "base64");
          if (!bytesEqual(await readJournalTarget(dataRoot, entry.rel), prev)) rolledBack = false;
        }
      } catch {
        rolledBack = false;
      }
    }
    if (!rolledBack) {
      // Fall back to the journal with the default file operations, limited to touched paths.
      const touchedRels = new Set<string>();
      for (const change of touched) {
        touchedRels.add((await relFromRoot(dataRoot, change.targetPath)).join("/"));
      }
      const touchedEntries = entries.filter((entry) => touchedRels.has(entry.rel.join("/")));
      rolledBack = (await restoreJournalEntries(dataRoot, touchedEntries)) === "restored";
    }
    if (!rolledBack) throw rollbackFailedError();
    await removeJournal(dataRoot);
    throw error;
  }
  // Mark the transaction committed before removing the journal, so a failed removal
  // never makes the next recovery undo a change that already succeeded.
  try {
    await writeJournal(dataRoot, "committed", entries);
  } catch {
    // The pending journal remains; recovery will roll the change back consistently.
    throw rollbackFailedError();
  }
  await removeJournal(dataRoot).catch(() => undefined);
}

type LiveBaseline = (Buffer | null)[];

async function readLiveFiles(dataRoot: string): Promise<LiveBaseline> {
  const out: LiveBaseline = [];
  for (const rel of PRESET_FILES) {
    out.push(await readConfinedBufferBounded(dataRoot, splitPresetFile(rel), MAX_PARAM_FILE_BYTES));
  }
  return out;
}

function sameBaseline(a: LiveBaseline, b: LiveBaseline): boolean {
  return (
    a.length === b.length &&
    a.every((buf, i) => {
      const other = b[i] ?? null;
      if (buf === null || other === null) return buf === other;
      return buf.equals(other);
    })
  );
}

function liveFilesChangedError(): TargetingError {
  return new TargetingError(
    409,
    "live_files_changed",
    "The live targeting files changed while this action was being prepared. Nothing was changed; reload and try again.",
  );
}

/** Aborts with 409 if the live files no longer match the baseline captured during planning. */
async function assertLiveBaselineUnchanged(
  dataRoot: string,
  baseline: LiveBaseline,
): Promise<void> {
  if (!sameBaseline(await readLiveFiles(dataRoot), baseline)) throw liveFilesChangedError();
}

async function planSnapshotChanges(
  dataRoot: string,
  slug: string,
  baseline: LiveBaseline,
  reviewedSnapshot: readonly (Buffer | null)[] | null = null,
): Promise<{ changes: PlannedFileChange[]; presentFiles: PresetFileName[] }> {
  const changes: PlannedFileChange[] = [];
  const presentFiles: PresetFileName[] = [];
  for (const [index, rel] of PRESET_FILES.entries()) {
    const liveBytes = baseline[index] ?? null;
    const snapRel = ["data", "presets", slug, basename(rel)];
    const snapPath = await assertSafeTargetPath(dataRoot, snapRel);
    const prevSnap = reviewedSnapshot
      ? (reviewedSnapshot[index] ?? null)
      : await readConfinedBufferBounded(dataRoot, snapRel, MAX_PARAM_FILE_BYTES);
    if (liveBytes !== null) presentFiles.push(rel);
    changes.push({
      targetPath: snapPath,
      nextBytes: liveBytes,
      prevBytes: prevSnap,
    });
  }
  return { changes, presentFiles };
}

async function snapshotFolderExists(dataRoot: string, slug: string): Promise<boolean> {
  const folder = await assertSafeTargetPath(dataRoot, ["data", "presets", slug]);
  try {
    return (await lstat(folder)).isDirectory();
  } catch (error) {
    if (isMissingError(error)) return false;
    throw error;
  }
}

/**
 * Plans restoring a preset's snapshot into the live files. The recorded presence
 * list (files[]) is authoritative: listed files must exist in the snapshot, and
 * unlisted files are deleted from live even if a stray snapshot copy exists.
 * Legacy entries without files[] restore snapshot files that exist and never
 * delete a live file, because intentional absence cannot be established.
 */
async function planRestoreChanges(
  dataRoot: string,
  slug: string,
  expectedFiles: readonly PresetFileName[] | undefined,
  baseline: LiveBaseline,
  displayName: string = slug,
): Promise<PlannedFileChange[]> {
  const expectedSet = expectedFiles ? new Set<PresetFileName>(expectedFiles) : null;
  const incomplete = (detail: string): TargetingError =>
    new TargetingError(
      500,
      "preset_incomplete",
      'The saved preset "' + displayName + '" ' + detail,
    );
  if (expectedSet === null && !(await snapshotFolderExists(dataRoot, slug))) {
    throw incomplete("has no saved files, so it cannot be restored safely.");
  }
  const changes: PlannedFileChange[] = [];
  for (const rel of PRESET_FILES) {
    const snapRel = ["data", "presets", slug, basename(rel)];
    const snapBytes = await readConfinedBufferBounded(dataRoot, snapRel, MAX_PARAM_FILE_BYTES);
    const liveRel = splitPresetFile(rel);
    const livePath = await assertSafeTargetPath(dataRoot, liveRel);
    const prevLive = baseline[PRESET_FILES.indexOf(rel)] ?? null;
    if (expectedSet !== null) {
      if (expectedSet.has(rel)) {
        if (snapBytes === null)
          throw incomplete("is missing its " + presetFileLabel(rel) + " file.");
        changes.push({ targetPath: livePath, nextBytes: snapBytes, prevBytes: prevLive });
      } else {
        if (snapBytes !== null) {
          throw incomplete(
            "contains an unexpected " +
              presetFileLabel(rel) +
              " file that is not part of its saved files.",
          );
        }
        changes.push({ targetPath: livePath, nextBytes: null, prevBytes: prevLive });
      }
      continue;
    }
    if (snapBytes === null) continue;
    changes.push({ targetPath: livePath, nextBytes: snapBytes, prevBytes: prevLive });
  }
  return changes;
}

async function planManifestChange(
  dataRoot: string,
  nextManifest: PresetManifest,
  reviewedManifestBytes?: Buffer | null,
): Promise<PlannedFileChange> {
  const rel = ["data", "presets", "presets.json"];
  const targetPath = await assertSafeTargetPath(dataRoot, rel);
  const prevBytes =
    reviewedManifestBytes !== undefined
      ? reviewedManifestBytes
      : await readConfinedBufferBounded(dataRoot, rel, MAX_MANIFEST_BYTES);
  const nextBytes = Buffer.from(JSON.stringify(nextManifest, null, 2) + "\n", "utf8");
  if (nextBytes.byteLength > MAX_MANIFEST_BYTES) {
    throw new TargetingError(
      413,
      "manifest_too_large",
      "Saving this preset would grow the saved preset list past its " +
        String(MAX_MANIFEST_BYTES) +
        "-byte limit. Nothing was changed.",
    );
  }
  return { targetPath, nextBytes, prevBytes };
}

/** Revision of a preset's stored snapshot and manifest entry, used to bind overwrite confirmations. */
async function readSnapshotBuffers(dataRoot: string, slug: string): Promise<(Buffer | null)[]> {
  const out: (Buffer | null)[] = [];
  for (const rel of PRESET_FILES) {
    out.push(
      await readConfinedBufferBounded(
        dataRoot,
        ["data", "presets", slug, basename(rel)],
        MAX_PARAM_FILE_BYTES,
      ),
    );
  }
  return out;
}

function snapshotRevisionFromBuffers(
  entry: PresetManifestEntry | undefined,
  buffers: readonly (Buffer | null)[],
): string {
  const hash = createHash("sha256");
  hash.update(entry ? JSON.stringify([entry.name, entry.saved, entry.files ?? null]) : "no-entry");
  for (const [index, rel] of PRESET_FILES.entries()) {
    hash.update("\0" + rel + "\0" + contentRevision(buffers[index] ?? null));
  }
  return hash.digest("hex").slice(0, 32);
}

async function snapshotRevision(
  dataRoot: string,
  slug: string,
  entry: PresetManifestEntry | undefined,
): Promise<string> {
  return snapshotRevisionFromBuffers(entry, await readSnapshotBuffers(dataRoot, slug));
}

export async function listPresets(dataRoot: string): Promise<PresetListResult> {
  const manifest = await readManifest(dataRoot);
  const presets: PresetSummary[] = [];
  for (const [slug, entry] of Object.entries(manifest.presets)) {
    presets.push({
      slug,
      name: entry.name || slug,
      saved: entry.saved,
      revision: await snapshotRevision(dataRoot, slug, entry),
    });
  }
  return {
    active: manifest.active,
    presets,
    history: manifest.history.slice(-VISIBLE_HISTORY_LIMIT).reverse(),
  };
}

/**
 * Snapshots the live targeting files under a named preset and sets it as active.
 * Rejects colliding preset slugs with 409 preset_exists unless overwrite is true.
 */
export async function savePreset(
  dataRoot: string,
  name: string,
  options: {
    now?: Date;
    overwrite?: boolean;
    ops?: FileWriteOps;
    engineDir?: string;
    expectedActive?: string | null;
    expectedLiveRevision?: string;
    expectedSnapshotRevision?: string | null;
  } = {},
): Promise<PresetMutationResult> {
  const now = options.now ?? new Date();
  const overwrite = options.overwrite === true;
  const ops = options.ops ?? DEFAULT_FILE_OPS;

  return withWorkspaceLock(
    dataRoot,
    async () => {
      await assertTargetingWritable(dataRoot, options.engineDir);
      const trimmed = name.trim().slice(0, 60);
      const slug = slugifyPresetName(trimmed);
      if (!slug) {
        throw new TargetingError(
          400,
          "invalid_name",
          "Preset name must contain letters or numbers.",
        );
      }
      if (WINDOWS_RESERVED_NAMES.has(slug)) {
        throw new TargetingError(
          400,
          "invalid_name",
          '"' + trimmed + '" is a reserved name on Windows. Choose a different preset name.',
        );
      }
      // Validate manifest BEFORE copying any snapshot files.
      const { manifest, bytes: reviewedManifestBytes } = await readManifestWithBytes(dataRoot);
      // Every save is bound to the preset that was active when the page showed it, so a
      // stale tab cannot snapshot another preset's live files under a new or existing name.
      if (options.expectedActive !== undefined && options.expectedActive !== manifest.active) {
        throw new TargetingError(
          409,
          "preset_changed",
          "The active preset changed since this page loaded. Nothing was changed; review the presets and try again.",
        );
      }
      // An overwrite confirmation is bound to the destination snapshot the page showed when
      // the collision was reported, so an ABA switch that updates the destination meanwhile
      // cannot be overwritten by a stale confirmation. null means it was not listed.
      // Capture the destination snapshot bytes once; the revision check and the write plan
      // both use these same bytes, so an outside edit made afterwards is detected.
      const reviewedSnapshot = await readSnapshotBuffers(dataRoot, slug);
      if (overwrite && options.expectedSnapshotRevision !== undefined) {
        const listed = Object.hasOwn(manifest.presets, slug) ? manifest.presets[slug] : undefined;
        const folderExists = reviewedSnapshot.some((buf) => buf !== null);
        // Use the same revision rule as the collision response, which hashes an unlisted
        // folder even when it holds no preset files (for example only notes.txt). A null
        // reviewed revision means the page saw no destination, which only matches when
        // nothing is listed and the folder holds no preset files.
        const currentRevision = snapshotRevisionFromBuffers(listed, reviewedSnapshot);
        const reviewedAbsent =
          options.expectedSnapshotRevision === null && !listed && !folderExists;
        if (!reviewedAbsent && currentRevision !== options.expectedSnapshotRevision) {
          throw new TargetingError(
            409,
            "preset_changed",
            "The existing preset changed before the overwrite was confirmed. Nothing was changed; review the presets and try again.",
          );
        }
      }
      if (Object.prototype.hasOwnProperty.call(manifest.presets, slug) && !overwrite) {
        throw new TargetingError(
          409,
          "preset_exists",
          'A preset with the name "' +
            (manifest.presets[slug]?.name || trimmed) +
            '" already exists. Confirm overwrite to replace it.',
          snapshotRevisionFromBuffers(manifest.presets[slug], reviewedSnapshot),
        );
      }

      // A snapshot folder without a manifest entry (for example copied in by hand)
      // still needs overwrite confirmation, so its files are never replaced silently.
      if (!Object.hasOwn(manifest.presets, slug) && !overwrite) {
        const orphanFolder = await assertSafeTargetPath(dataRoot, ["data", "presets", slug]);
        let orphanHasFiles = false;
        try {
          orphanHasFiles = (await readdir(orphanFolder)).length > 0;
        } catch (error) {
          if (!isMissingError(error)) throw error;
        }
        if (orphanHasFiles) {
          throw new TargetingError(
            409,
            "preset_exists",
            'Saved files for a preset named "' +
              trimmed +
              '" already exist. Confirm overwrite to replace them.',
            snapshotRevisionFromBuffers(undefined, reviewedSnapshot),
          );
        }
      }

      const presetFolder = await assertSafeTargetPath(dataRoot, ["data", "presets", slug]);
      let folderExisted = true;
      try {
        await lstat(presetFolder);
      } catch (error) {
        if (!isMissingError(error)) throw error;
        folderExisted = false;
      }
      await mkdir(presetFolder, { recursive: true });
      try {
        const baseline = await readLiveFiles(dataRoot);
        if (
          options.expectedLiveRevision !== undefined &&
          options.expectedLiveRevision !== liveFilesRevision(baseline)
        ) {
          throw liveFilesChangedError();
        }
        const { changes: snapChanges, presentFiles } = await planSnapshotChanges(
          dataRoot,
          slug,
          baseline,
          reviewedSnapshot,
        );

        const nextManifest: PresetManifest = {
          active: slug,
          presets: {
            ...manifest.presets,
            [slug]: { name: trimmed, saved: now.toISOString(), files: presentFiles },
          },
          history: manifest.history,
          generation: manifest.generation,
        };
        const manifestChange = await planManifestChange(
          dataRoot,
          nextManifest,
          reviewedManifestBytes,
        );
        await assertLiveBaselineUnchanged(dataRoot, baseline);
        await applyTransactionalChanges(dataRoot, [...snapChanges, manifestChange], ops);
      } catch (error) {
        if (!folderExisted) {
          await rmdir(presetFolder).catch(() => undefined);
        }
        throw error;
      }
      return { ok: true, slug };
    },
    options.engineDir !== undefined ? { engineDir: options.engineDir } : {},
  );
}

async function anyLiveFileExists(dataRoot: string): Promise<boolean> {
  return (await readLiveFiles(dataRoot)).some((buf) => buf !== null);
}

/**
 * Swaps the live targeting files to a saved preset. Live files are snapshotted
 * into the currently active preset first, and every write/unlink + manifest commit
 * runs under a single rollback transaction.
 */
export async function switchPreset(
  dataRoot: string,
  rawSlug: string,
  options: {
    now?: Date;
    ops?: FileWriteOps;
    engineDir?: string;
    expectedActive?: string | null;
    expectedLiveRevision?: string;
  } = {},
): Promise<PresetMutationResult> {
  const now = options.now ?? new Date();
  const ops = options.ops ?? DEFAULT_FILE_OPS;

  return withWorkspaceLock(
    dataRoot,
    async () => {
      await assertTargetingWritable(dataRoot, options.engineDir);
      // Switch targets are canonical slugs; never normalize or trim, so "__proto__" cannot
      // become "proto" and a padded id cannot resolve to an existing preset.
      const slug = rawSlug;
      // Parse the manifest and keep the exact bytes it was parsed from, so the transaction
      // refuses to overwrite a manifest edited outside the app after this read.
      const { manifest, bytes: reviewedManifestBytes } = await readManifestWithBytes(dataRoot);
      const targetEntry =
        slug && slugifyPresetName(slug) === slug && Object.hasOwn(manifest.presets, slug)
          ? manifest.presets[slug]
          : undefined;
      if (!slug || !targetEntry) {
        throw new TargetingError(
          404,
          "preset_not_found",
          'No preset named "' + (slug || rawSlug) + '" was found.',
        );
      }
      if (options.expectedActive !== undefined && options.expectedActive !== manifest.active) {
        throw new TargetingError(
          409,
          "preset_changed",
          "The active preset changed since this page loaded. Nothing was changed; reload and try again.",
        );
      }
      if (manifest.active === slug) {
        return { ok: true, slug, note: "already active" };
      }

      const baseline = await readLiveFiles(dataRoot);
      if (
        options.expectedLiveRevision !== undefined &&
        options.expectedLiveRevision !== liveFilesRevision(baseline)
      ) {
        throw liveFilesChangedError();
      }

      const iso = now.toISOString();
      const allChanges: PlannedFileChange[] = [];
      const nextPresets: Record<string, PresetManifestEntry> = { ...manifest.presets };

      const activeSlug = manifest.active;
      const activeEntry =
        activeSlug && Object.hasOwn(manifest.presets, activeSlug)
          ? manifest.presets[activeSlug]
          : undefined;
      if (!activeSlug && (await anyLiveFileExists(dataRoot))) {
        throw new TargetingError(
          409,
          "no_active_preset",
          "No preset is active, so the current live targeting files cannot be backed up. Save the current files as a preset first, then switch.",
        );
      }
      if (activeSlug && activeEntry) {
        const { changes: activeSnapChanges, presentFiles } = await planSnapshotChanges(
          dataRoot,
          activeSlug,
          baseline,
        );
        allChanges.push(...activeSnapChanges);
        nextPresets[activeSlug] = { ...activeEntry, saved: iso, files: presentFiles };
      }

      const restoreChanges = await planRestoreChanges(
        dataRoot,
        slug,
        targetEntry.files,
        baseline,
        targetEntry.name,
      );
      allChanges.push(...restoreChanges);

      const nextManifest: PresetManifest = {
        active: slug,
        presets: nextPresets,
        history: [...manifest.history, { slug, at: iso }].slice(-MAX_HISTORY_ON_DISK),
        generation: manifest.generation + 1,
      };
      allChanges.push(await planManifestChange(dataRoot, nextManifest, reviewedManifestBytes));

      await assertLiveBaselineUnchanged(dataRoot, baseline);
      await applyTransactionalChanges(dataRoot, allChanges, ops);
      return { ok: true, slug };
    },
    options.engineDir !== undefined ? { engineDir: options.engineDir } : {},
  );
}

/** Discards live edits by transactionally re-applying the active preset's saved snapshot files. */
export async function resetPreset(
  dataRoot: string,
  options: {
    ops?: FileWriteOps;
    engineDir?: string;
    expectedActive?: string | null;
    expectedLiveRevision?: string;
  } = {},
): Promise<PresetMutationResult> {
  const ops = options.ops ?? DEFAULT_FILE_OPS;
  return withWorkspaceLock(
    dataRoot,
    async () => {
      await assertTargetingWritable(dataRoot, options.engineDir);
      const { manifest, bytes: reviewedManifestBytes } = await readManifestWithBytes(dataRoot);
      if (options.expectedActive !== undefined && options.expectedActive !== manifest.active) {
        throw new TargetingError(
          409,
          "preset_changed",
          "The active preset changed since this page loaded, so reset was cancelled. Nothing was changed; reload and try again.",
        );
      }
      const activeSlug = manifest.active;
      const activeEntry =
        activeSlug && Object.hasOwn(manifest.presets, activeSlug)
          ? manifest.presets[activeSlug]
          : undefined;
      if (!activeSlug || !activeEntry) {
        throw new TargetingError(400, "no_active_preset", "No active preset saved yet.");
      }
      const baseline = await readLiveFiles(dataRoot);
      // Reset is bound to the live files shown when the confirmation opened, so an edit
      // saved from another tab in the same preset is never discarded silently.
      if (
        options.expectedLiveRevision !== undefined &&
        options.expectedLiveRevision !== liveFilesRevision(baseline)
      ) {
        throw liveFilesChangedError();
      }
      const restoreChanges = await planRestoreChanges(
        dataRoot,
        activeSlug,
        activeEntry.files,
        baseline,
        activeEntry.name,
      );
      if (!sameBaseline(baseline, await readLiveFiles(dataRoot))) throw liveFilesChangedError();
      const manifestChange = await planManifestChange(
        dataRoot,
        {
          ...manifest,
          generation: manifest.generation + 1,
        },
        reviewedManifestBytes,
      );
      await applyTransactionalChanges(dataRoot, [...restoreChanges, manifestChange], ops);
      return { ok: true, slug: activeSlug };
    },
    options.engineDir !== undefined ? { engineDir: options.engineDir } : {},
  );
}

/** Revision token for optimistic concurrency: hash of file presence plus bytes. */
export function paramFileRevision(buf: Buffer | null): string {
  const hash = createHash("sha256");
  hash.update(buf === null ? "missing\0" : "present\0");
  if (buf !== null) hash.update(buf);
  return hash.digest("hex").slice(0, 32);
}

/** Revision token covering the presence and bytes of all three live targeting files. */
export function liveFilesRevision(baseline: readonly (Buffer | null)[]): string {
  const hash = createHash("sha256");
  for (const [index, rel] of PRESET_FILES.entries()) {
    hash.update(rel + "\0" + paramFileRevision(baseline[index] ?? null) + "\0");
  }
  return hash.digest("hex").slice(0, 32);
}

/** Reads the active preset, generation, and live-file revision the page uses for conflict checks. */
export async function readTargetingState(
  dataRoot: string,
): Promise<{ active: string | null; generation: number; liveRevision: string }> {
  const manifest = await readManifest(dataRoot);
  return {
    active: manifest.active,
    generation: manifest.generation,
    liveRevision: liveFilesRevision(await readLiveFiles(dataRoot)),
  };
}

export interface ParamFileReadResult {
  name: PresetFileName;
  content: string;
  exists: boolean;
  active: string | null;
  revision: string;
  generation: number;
  liveRevision: string;
}

/**
 * Reads one of the three allow-listed targeting parameter files (bounded to 500 KB),
 * together with the active preset and a content revision for conflict detection.
 */
export async function readParamFile(
  dataRoot: string,
  name: PresetFileName,
): Promise<ParamFileReadResult> {
  // One captured baseline supplies the content and both revisions, so an outside edit
  // between reads can never pair old text with a newer live revision.
  const live = await readLiveFiles(dataRoot);
  const buf = live[PRESET_FILES.indexOf(name)] ?? null;
  const manifest = await readManifest(dataRoot);
  return {
    name,
    content: buf === null ? "" : decodeStrictUtf8(buf, name),
    exists: buf !== null,
    active: manifest.active,
    revision: paramFileRevision(buf),
    generation: manifest.generation,
    liveRevision: liveFilesRevision(live),
  };
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Decodes UTF-8 strictly so invalid bytes are never silently replaced and then saved back. */
function decodeStrictUtf8(buf: Buffer, name: string): string {
  try {
    return strictUtf8.decode(buf);
  } catch {
    throw new TargetingError(
      422,
      "invalid_encoding",
      "The " + presetFileLabel(name) + " file is not valid UTF-8 text. Fix it in a text editor.",
    );
  }
}

/** Atomically writes one of the three allow-listed targeting parameter files (under 500 KB). */
export interface ParamFileExpectation {
  expectedActive: string | null;
  expectedRevision: string;
  expectedGeneration?: number;
}

/**
 * Atomically writes one of the three allow-listed targeting parameter files (under 500 KB).
 * When an expectation is given, the write is refused with 409 if the active preset or
 * the file content changed since the editor loaded it, so a stale tab cannot overwrite
 * another preset's files or outside edits.
 */
export async function writeParamFile(
  dataRoot: string,
  name: PresetFileName,
  content: string,
  options: { engineDir?: string; expected?: ParamFileExpectation } = {},
): Promise<{
  name: PresetFileName;
  active: string | null;
  revision: string;
  generation: number;
  previousLiveRevision: string;
  liveRevision: string;
}> {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.byteLength > MAX_PARAM_FILE_BYTES) {
    throw new TargetingError(
      400,
      "content_too_large",
      "The file contents must be text under 500 KB.",
    );
  }
  return withWorkspaceLock(
    dataRoot,
    async () => {
      await assertTargetingWritable(dataRoot, options.engineDir);
      const manifest = await readManifest(dataRoot);
      const current = await readConfinedBufferBounded(
        dataRoot,
        splitPresetFile(name),
        MAX_PARAM_FILE_BYTES,
      );
      const expected = options.expected;
      if (expected) {
        // The generation changes on every switch or reset, so a stale draft is refused even
        // when two presets hold identical bytes. Saving a preset elsewhere keeps the
        // generation, so it does not block a dirty draft.
        if (
          expected.expectedGeneration !== undefined &&
          expected.expectedGeneration !== manifest.generation
        ) {
          throw new TargetingError(
            409,
            "preset_changed",
            "The active preset was switched or reset since this file was loaded. Your edits are kept; reload the file to see the current version before saving.",
          );
        }
        // The active preset only matters when the file content also changed; saving a
        // preset elsewhere changes the active slug without touching the live files.
        if (
          expected.expectedGeneration === undefined &&
          expected.expectedActive !== manifest.active &&
          expected.expectedRevision !== paramFileRevision(current)
        ) {
          throw new TargetingError(
            409,
            "preset_changed",
            "The active preset changed since this file was loaded. Your edits are kept; reload the file to see the current version before saving.",
          );
        }
        if (expected.expectedRevision !== paramFileRevision(current)) {
          throw new TargetingError(
            409,
            "file_changed",
            "The " +
              presetFileLabel(name) +
              " file changed on disk since it was loaded. Your edits are kept; reload the file to see the current version before saving.",
          );
        }
      }
      // Validate and hash all live files BEFORE writing, so an unreadable or oversized
      // sibling file fails cleanly without leaving a partial write on disk.
      const beforeLive = await readLiveFiles(dataRoot);
      // Recheck the destination itself right before replacing it.
      const recheck = fileIndexOf(name, beforeLive);
      if (expected && paramFileRevision(recheck) !== paramFileRevision(current)) {
        throw new TargetingError(
          409,
          "file_changed",
          "The " +
            presetFileLabel(name) +
            " file changed on disk since it was loaded. Your edits are kept; reload the file to see the current version before saving.",
        );
      }
      const previousLiveRevision = liveFilesRevision(beforeLive);
      const afterLive: LiveBaseline = [...beforeLive];
      const fileIndex = PRESET_FILES.indexOf(name);
      if (fileIndex >= 0) afterLive[fileIndex] = bytes;
      const target = await assertSafeTargetPath(dataRoot, splitPresetFile(name));
      if (expected) {
        const latest = await readConfinedBufferBounded(
          dataRoot,
          splitPresetFile(name),
          MAX_PARAM_FILE_BYTES,
        );
        if (paramFileRevision(latest) !== paramFileRevision(current)) {
          throw new TargetingError(
            409,
            "file_changed",
            "The " +
              presetFileLabel(name) +
              " file changed on disk since it was loaded. Your edits are kept; reload the file to see the current version before saving.",
          );
        }
      }
      await atomicWriteBuffer(target, bytes);
      return {
        name,
        active: manifest.active,
        revision: paramFileRevision(bytes),
        generation: manifest.generation,
        previousLiveRevision,
        liveRevision: liveFilesRevision(afterLive),
      };
    },
    options.engineDir !== undefined ? { engineDir: options.engineDir } : {},
  );
}

function fileIndexOf(name: PresetFileName, live: LiveBaseline): Buffer | null {
  return live[PRESET_FILES.indexOf(name)] ?? null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function formatRoleEntry(item: unknown): string | null {
  if (typeof item === "string") {
    const trimmed = item.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const rec = asRecord(item);
  if (!rec) return null;
  const label = rec.title ?? rec.name;
  if (typeof label === "string" && label.trim().length > 0) return label.trim();
  return null;
}

function extractTargetRoles(profileDoc: Record<string, unknown> | null): string[] {
  if (!profileDoc) return [];
  const identityRec = asRecord(profileDoc.identity);
  const rawRoles = profileDoc.target_roles ?? identityRec?.target_roles;
  if (Array.isArray(rawRoles)) {
    return rawRoles.map(formatRoleEntry).filter((v): v is string => v !== null);
  }
  const rolesRec = asRecord(rawRoles);
  if (rolesRec) {
    const primary = Array.isArray(rolesRec.primary) ? rolesRec.primary : [];
    const out = primary.map(formatRoleEntry).filter((v): v is string => v !== null);
    if (out.length > 0) return out;
    const archetypes = Array.isArray(rolesRec.archetypes) ? rolesRec.archetypes : [];
    return archetypes.map(formatRoleEntry).filter((v): v is string => v !== null);
  }
  return [];
}

function formatCompValue(profileDoc: Record<string, unknown> | null): string | null {
  if (!profileDoc) return null;
  const compRec = asRecord(profileDoc.compensation);
  const targetRange = compRec?.target_range;
  if (typeof targetRange === "string" && targetRange.trim().length > 0) {
    return targetRange.trim();
  }
  const salaryRec = asRecord(profileDoc.salary_target);
  if (salaryRec) {
    const min = typeof salaryRec.min === "number" ? salaryRec.min : null;
    const max = typeof salaryRec.max === "number" ? salaryRec.max : null;
    const currency = typeof salaryRec.currency === "string" ? salaryRec.currency.trim() : "USD";
    const prefix = currency === "USD" ? "$" : currency + " ";
    if (min !== null && max !== null) {
      return prefix + min.toLocaleString("en-US") + " - " + prefix + max.toLocaleString("en-US");
    }
    if (min !== null) return prefix + min.toLocaleString("en-US") + "+";
    if (max !== null) return "Up to " + prefix + max.toLocaleString("en-US");
  }
  return null;
}

function formatLocationValue(profileDoc: Record<string, unknown> | null): string | null {
  if (!profileDoc) return null;
  const identityRec = asRecord(profileDoc.identity);
  const compRec = asRecord(profileDoc.compensation);
  const candidateRec = asRecord(profileDoc.candidate);
  const locationRec = asRecord(profileDoc.location);
  const composedStructuredLocation =
    locationRec &&
    typeof locationRec.city === "string" &&
    locationRec.city.trim().length > 0 &&
    typeof locationRec.country === "string" &&
    locationRec.country.trim().length > 0
      ? locationRec.city.trim() + ", " + locationRec.country.trim()
      : locationRec && typeof locationRec.city === "string" && locationRec.city.trim().length > 0
        ? locationRec.city.trim()
        : locationRec &&
            typeof locationRec.country === "string" &&
            locationRec.country.trim().length > 0
          ? locationRec.country.trim()
          : null;

  const candidates = [
    identityRec?.location_flexibility,
    compRec?.location_flexibility,
    profileDoc.location_flexibility,
    identityRec?.location,
    candidateRec?.location,
    profileDoc.location,
    composedStructuredLocation,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
    if (Array.isArray(candidate)) {
      const joined = candidate
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim())
        .join(", ");
      if (joined) return joined;
    }
  }
  return null;
}

/**
 * Reads and parses a YAML file. Missing files return null; files that exist but
 * fail to parse throw 422 yaml_invalid so the page shows an actionable error
 * instead of silently reporting an empty configuration.
 */
async function readYamlIfPresent(
  dataRoot: string,
  relSegments: readonly string[],
): Promise<Record<string, unknown> | null> {
  const buf = await readConfinedBufferBounded(dataRoot, relSegments, MAX_PARAM_FILE_BYTES);
  if (buf === null) return null;
  let parsed: unknown;
  try {
    parsed = parseYaml(buf.toString("utf8"));
  } catch {
    throw new TargetingError(
      422,
      "yaml_invalid",
      relSegments.join("/") === "portals.yml"
        ? "The Portals file contains invalid YAML. Fix it in the Parameter Editor or a text editor."
        : "The workspace profile file contains invalid YAML. Fix it in a text editor.",
    );
  }
  return asRecord(parsed);
}

/**
 * Reads the read-only targeting parameter summary from config/profile.yml and
 * portals.yml. Supports live workspace, shipped profile.example.yml, and demo schemas.
 */
export async function readTargetingParams(dataRoot: string): Promise<TargetingParams> {
  const [profileDoc, portalsDoc] = await Promise.all([
    readYamlIfPresent(dataRoot, ["config", "profile.yml"]),
    readYamlIfPresent(dataRoot, ["portals.yml"]),
  ]);

  const targetRoles = extractTargetRoles(profileDoc);

  const rawQueries = Array.isArray(portalsDoc?.queries)
    ? portalsDoc.queries
    : Array.isArray(portalsDoc?.search_queries)
      ? portalsDoc.search_queries
      : [];

  const enabledQueries: PortalQueryItem[] = [];
  for (const entry of rawQueries) {
    const rec = asRecord(entry);
    if (!rec) continue;
    if (rec.enabled === false) continue;
    // The engine skips search entries without a nonempty query string.
    const queryText = typeof rec.query === "string" ? rec.query.trim() : "";
    if (!queryText) continue;
    // An unnamed query keeps an empty name so the page can show the query text exactly as written.
    const nameText = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "";
    enabledQueries.push({ name: nameText, query: queryText || nameText });
  }

  const rawCompanies = Array.isArray(portalsDoc?.companies)
    ? portalsDoc.companies
    : Array.isArray(portalsDoc?.tracked_companies)
      ? portalsDoc.tracked_companies
      : [];

  let boardsEnabled = 0;
  let boardsTotal = 0;
  for (const entry of rawCompanies) {
    const rec = asRecord(entry);
    if (!rec) continue;
    // Match engine/scan.mjs: entries without a nonempty string name are skipped.
    if (typeof rec.name !== "string" || !rec.name.trim()) continue;
    boardsTotal += 1;
    // Match engine/scan.mjs semantics: a company board is enabled unless enabled === false.
    if (rec.enabled !== false) boardsEnabled += 1;
  }

  return {
    target_roles: targetRoles,
    comp: formatCompValue(profileDoc),
    location: formatLocationValue(profileDoc),
    queriesEnabled: enabledQueries.length,
    boardsEnabled,
    boardsTotal,
    queries: enabledQueries,
  };
}
