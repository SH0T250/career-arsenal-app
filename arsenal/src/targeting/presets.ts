import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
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
const VISIBLE_HISTORY_LIMIT = 5;
const MAX_MANIFEST_BYTES = 256_000;
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const RETRY_DELAYS_MS = [25, 50, 100];

export class TargetingError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "TargetingError";
    this.status = status;
    this.code = code;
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

export async function withWorkspaceLock<T>(dataRoot: string, fn: () => Promise<T>): Promise<T> {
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
    return await fn();
  } finally {
    release();
    if (workspaceLocks.get(key) === chained) {
      workspaceLocks.delete(key);
    }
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
        throw new TargetingError(403, "path_outside_root", "Path escapes the workspace folder.");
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
      throw new TargetingError(400, "not_a_file", "Targeting path must be a regular file.");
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

async function atomicWriteBuffer(targetPath: string, data: Buffer): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, "." + basename(targetPath) + "." + randomUUID() + ".tmp");
  try {
    await writeFile(tempPath, data);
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

function parsePresetFilesList(raw: unknown): PresetFileName[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PresetFileName[] = [];
  for (const item of raw) {
    if (typeof item === "string" && PRESET_FILE_SET.has(item)) {
      out.push(item as PresetFileName);
    }
  }
  return out;
}

/**
 * Reads presets.json. Returns an empty manifest ONLY when the file does not exist.
 * Throws TargetingError(500, manifest_corrupt) when the file exists but is malformed,
 * so a later save never silently wipes the user's preset catalog.
 */
async function readManifest(dataRoot: string): Promise<PresetManifest> {
  const buf = await readConfinedBufferBounded(
    dataRoot,
    ["data", "presets", "presets.json"],
    MAX_MANIFEST_BYTES,
  );
  if (buf === null) {
    return { active: null, presets: {}, history: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new TargetingError(
      500,
      "manifest_corrupt",
      "Preset manifest (data/presets/presets.json) is corrupt. Fix or move it before modifying presets.",
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TargetingError(
      500,
      "manifest_corrupt",
      "Preset manifest (data/presets/presets.json) has an invalid structure.",
    );
  }

  const obj = parsed as Record<string, unknown>;
  const active = typeof obj.active === "string" && obj.active.length > 0 ? obj.active : null;
  const presets: Record<string, PresetManifestEntry> = {};
  if (
    obj.presets !== undefined &&
    (typeof obj.presets !== "object" || obj.presets === null || Array.isArray(obj.presets))
  ) {
    throw new TargetingError(500, "manifest_corrupt", "Preset manifest presets map is invalid.");
  }
  if (obj.presets) {
    for (const [rawSlug, entry] of Object.entries(obj.presets as Record<string, unknown>)) {
      const slug = slugifyPresetName(rawSlug);
      if (!slug || slug !== rawSlug || !entry || typeof entry !== "object" || Array.isArray(entry))
        continue;
      const rec = entry as Record<string, unknown>;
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

  const history: PresetHistoryEntry[] = [];
  if (Array.isArray(obj.history)) {
    for (const item of obj.history) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.slug !== "string" || typeof rec.at !== "string") continue;
      const cleanSlug = slugifyPresetName(rec.slug);
      if (!cleanSlug) continue;
      history.push({ slug: cleanSlug, at: rec.at });
    }
  }

  return {
    active: active && Object.prototype.hasOwnProperty.call(presets, active) ? active : null,
    presets,
    history: history.slice(-MAX_HISTORY_ON_DISK),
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

/**
 * Applies a batch of file updates (writes and deletions) with full reverse-order
 * rollback if any step fails.
 */
async function applyTransactionalChanges(
  changes: readonly PlannedFileChange[],
  ops: FileWriteOps,
): Promise<void> {
  const applied: PlannedFileChange[] = [];
  try {
    for (const change of changes) {
      if (change.nextBytes === null) {
        await ops.removeFile(change.targetPath);
      } else {
        await ops.writeAtomic(change.targetPath, change.nextBytes);
      }
      applied.push(change);
    }
  } catch (error) {
    for (let i = applied.length - 1; i >= 0; i -= 1) {
      const prev = applied[i];
      if (!prev) continue;
      try {
        if (prev.prevBytes === null) {
          await ops.removeFile(prev.targetPath);
        } else {
          await ops.writeAtomic(prev.targetPath, prev.prevBytes);
        }
      } catch {
        // Best-effort rollback; original error is rethrown below.
      }
    }
    throw error;
  }
}

async function planSnapshotChanges(
  dataRoot: string,
  slug: string,
): Promise<{ changes: PlannedFileChange[]; presentFiles: PresetFileName[] }> {
  const changes: PlannedFileChange[] = [];
  const presentFiles: PresetFileName[] = [];
  for (const rel of PRESET_FILES) {
    const liveBytes = await readConfinedBufferBounded(
      dataRoot,
      splitPresetFile(rel),
      MAX_PARAM_FILE_BYTES,
    );
    const snapRel = ["data", "presets", slug, basename(rel)];
    const snapPath = await assertSafeTargetPath(dataRoot, snapRel);
    const prevSnap = await readConfinedBufferBounded(dataRoot, snapRel, MAX_PARAM_FILE_BYTES);
    if (liveBytes !== null) presentFiles.push(rel);
    changes.push({
      targetPath: snapPath,
      nextBytes: liveBytes,
      prevBytes: prevSnap,
    });
  }
  return { changes, presentFiles };
}

async function planRestoreChanges(
  dataRoot: string,
  slug: string,
  expectedFiles?: readonly PresetFileName[],
): Promise<PlannedFileChange[]> {
  const expectedSet = expectedFiles ? new Set<PresetFileName>(expectedFiles) : null;
  const changes: PlannedFileChange[] = [];
  for (const rel of PRESET_FILES) {
    const snapRel = ["data", "presets", slug, basename(rel)];
    const snapBytes = await readConfinedBufferBounded(dataRoot, snapRel, MAX_PARAM_FILE_BYTES);
    if (expectedSet !== null && expectedSet.has(rel) && snapBytes === null) {
      throw new TargetingError(
        500,
        "preset_incomplete",
        'Preset "' + slug + '" is missing snapshot file ' + rel + ".",
      );
    }
    const liveRel = splitPresetFile(rel);
    const livePath = await assertSafeTargetPath(dataRoot, liveRel);
    const prevLive = await readConfinedBufferBounded(dataRoot, liveRel, MAX_PARAM_FILE_BYTES);
    changes.push({
      targetPath: livePath,
      nextBytes: snapBytes,
      prevBytes: prevLive,
    });
  }
  return changes;
}

async function planManifestChange(
  dataRoot: string,
  nextManifest: PresetManifest,
): Promise<PlannedFileChange> {
  const rel = ["data", "presets", "presets.json"];
  const targetPath = await assertSafeTargetPath(dataRoot, rel);
  const prevBytes = await readConfinedBufferBounded(dataRoot, rel, MAX_MANIFEST_BYTES);
  const nextBytes = Buffer.from(JSON.stringify(nextManifest, null, 2) + "\n", "utf8");
  return { targetPath, nextBytes, prevBytes };
}

export async function listPresets(dataRoot: string): Promise<PresetListResult> {
  const manifest = await readManifest(dataRoot);
  return {
    active: manifest.active,
    presets: Object.entries(manifest.presets).map(([slug, entry]) => ({
      slug,
      name: entry.name || slug,
      saved: entry.saved,
    })),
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
  options: { now?: Date; overwrite?: boolean; ops?: FileWriteOps } = {},
): Promise<PresetMutationResult> {
  const now = options.now ?? new Date();
  const overwrite = options.overwrite === true;
  const ops = options.ops ?? DEFAULT_FILE_OPS;

  return withWorkspaceLock(dataRoot, async () => {
    const trimmed = name.trim().slice(0, 60);
    const slug = slugifyPresetName(trimmed);
    if (!slug) {
      throw new TargetingError(400, "invalid_name", "Preset name must contain letters or numbers.");
    }
    // Validate manifest BEFORE copying any snapshot files.
    const manifest = await readManifest(dataRoot);
    if (Object.prototype.hasOwnProperty.call(manifest.presets, slug) && !overwrite) {
      throw new TargetingError(
        409,
        "preset_exists",
        'A preset with slug "' + slug + '" already exists. Confirm overwrite to replace it.',
      );
    }

    const presetFolder = await assertSafeTargetPath(dataRoot, ["data", "presets", slug]);
    await mkdir(presetFolder, { recursive: true });
    const { changes: snapChanges, presentFiles } = await planSnapshotChanges(dataRoot, slug);

    const nextManifest: PresetManifest = {
      active: slug,
      presets: {
        ...manifest.presets,
        [slug]: { name: trimmed, saved: now.toISOString(), files: presentFiles },
      },
      history: manifest.history,
    };
    const manifestChange = await planManifestChange(dataRoot, nextManifest);
    await applyTransactionalChanges([...snapChanges, manifestChange], ops);
    return { ok: true, slug };
  });
}

/**
 * Swaps the live targeting files to a saved preset. Live files are snapshotted
 * into the currently active preset first, and every write/unlink + manifest commit
 * runs under a single rollback transaction.
 */
export async function switchPreset(
  dataRoot: string,
  rawSlug: string,
  options: { now?: Date; ops?: FileWriteOps } = {},
): Promise<PresetMutationResult> {
  const now = options.now ?? new Date();
  const ops = options.ops ?? DEFAULT_FILE_OPS;

  return withWorkspaceLock(dataRoot, async () => {
    const slug = slugifyPresetName(rawSlug);
    const manifest = await readManifest(dataRoot);
    const targetEntry = slug ? manifest.presets[slug] : undefined;
    if (!slug || !targetEntry) {
      throw new TargetingError(
        404,
        "preset_not_found",
        'No preset named "' + (slug || rawSlug) + '".',
      );
    }
    if (manifest.active === slug) {
      return { ok: true, slug, note: "already active" };
    }

    const iso = now.toISOString();
    const allChanges: PlannedFileChange[] = [];
    const nextPresets: Record<string, PresetManifestEntry> = { ...manifest.presets };

    const activeSlug = manifest.active;
    const activeEntry = activeSlug ? manifest.presets[activeSlug] : undefined;
    if (activeSlug && activeEntry) {
      const { changes: activeSnapChanges, presentFiles } = await planSnapshotChanges(
        dataRoot,
        activeSlug,
      );
      allChanges.push(...activeSnapChanges);
      nextPresets[activeSlug] = { ...activeEntry, saved: iso, files: presentFiles };
    }

    const restoreChanges = await planRestoreChanges(dataRoot, slug, targetEntry.files);
    allChanges.push(...restoreChanges);

    const nextManifest: PresetManifest = {
      active: slug,
      presets: nextPresets,
      history: [...manifest.history, { slug, at: iso }].slice(-MAX_HISTORY_ON_DISK),
    };
    allChanges.push(await planManifestChange(dataRoot, nextManifest));

    await applyTransactionalChanges(allChanges, ops);
    return { ok: true, slug };
  });
}

/** Discards live edits by transactionally re-applying the active preset's saved snapshot files. */
export async function resetPreset(
  dataRoot: string,
  options: { ops?: FileWriteOps } = {},
): Promise<PresetMutationResult> {
  const ops = options.ops ?? DEFAULT_FILE_OPS;
  return withWorkspaceLock(dataRoot, async () => {
    const manifest = await readManifest(dataRoot);
    const activeSlug = manifest.active;
    const activeEntry = activeSlug ? manifest.presets[activeSlug] : undefined;
    if (!activeSlug || !activeEntry) {
      throw new TargetingError(400, "no_active_preset", "No active preset saved yet.");
    }
    const restoreChanges = await planRestoreChanges(dataRoot, activeSlug, activeEntry.files);
    await applyTransactionalChanges(restoreChanges, ops);
    return { ok: true, slug: activeSlug };
  });
}

/** Reads one of the three allow-listed targeting parameter files (bounded to 500 KB). */
export async function readParamFile(
  dataRoot: string,
  name: PresetFileName,
): Promise<{ name: PresetFileName; content: string; exists: boolean }> {
  const buf = await readConfinedBufferBounded(
    dataRoot,
    splitPresetFile(name),
    MAX_PARAM_FILE_BYTES,
  );
  if (buf === null) {
    return { name, content: "", exists: false };
  }
  return { name, content: buf.toString("utf8"), exists: true };
}

/** Atomically writes one of the three allow-listed targeting parameter files (under 500 KB). */
export async function writeParamFile(
  dataRoot: string,
  name: PresetFileName,
  content: string,
): Promise<{ name: PresetFileName }> {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.byteLength > MAX_PARAM_FILE_BYTES) {
    throw new TargetingError(400, "content_too_large", "Content must be a string under 500 KB.");
  }
  return withWorkspaceLock(dataRoot, async () => {
    const target = await assertSafeTargetPath(dataRoot, splitPresetFile(name));
    await atomicWriteBuffer(target, bytes);
    return { name };
  });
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

async function readYamlIfPresent(
  dataRoot: string,
  relSegments: readonly string[],
): Promise<Record<string, unknown> | null> {
  const buf = await readConfinedBufferBounded(dataRoot, relSegments, MAX_PARAM_FILE_BYTES);
  if (buf === null) return null;
  try {
    const parsed: unknown = parseYaml(buf.toString("utf8"));
    return asRecord(parsed);
  } catch {
    return null;
  }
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
    const queryText = typeof rec.query === "string" ? rec.query.trim() : "";
    const nameText = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : queryText;
    if (!nameText && !queryText) continue;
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
