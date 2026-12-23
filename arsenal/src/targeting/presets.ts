import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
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

/** Per-workspace mutex so concurrent preset saves, switches, resets, and file writes never interleave. */
const workspaceLocks = new Map<string, Promise<void>>();

async function withWorkspaceLock<T>(dataRoot: string, fn: () => Promise<T>): Promise<T> {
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

/** Normalizes a preset name into a safe directory slug (lowercase ASCII, max 40 chars). */
export function slugifyPresetName(name: string): string {
  return String(name)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
}

export function presetsDir(dataRoot: string): string {
  return join(dataRoot, "data", "presets");
}

/**
 * Ensures every existing segment along dataRoot -> relSegments is not a symlink
 * and resolves inside the real dataRoot. Refuses symlink traversal on both
 * reads and writes.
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

async function atomicWriteBuffer(targetPath: string, data: Buffer): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, "." + basename(targetPath) + "." + randomUUID() + ".tmp");
  try {
    await writeFile(tempPath, data);
    await rename(tempPath, targetPath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function readManifest(dataRoot: string): Promise<PresetManifest> {
  const target = await assertSafeTargetPath(dataRoot, ["data", "presets", "presets.json"]);
  let raw: string;
  try {
    raw = await readFile(target, "utf8");
  } catch (error) {
    if (isMissingError(error)) return { active: null, presets: {}, history: [] };
    throw error;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return { active: null, presets: {}, history: [] };
    }
    const obj = parsed as Record<string, unknown>;
    const active = typeof obj.active === "string" && obj.active.length > 0 ? obj.active : null;
    const presets: Record<string, PresetManifestEntry> = {};
    if (obj.presets && typeof obj.presets === "object" && !Array.isArray(obj.presets)) {
      for (const [rawSlug, entry] of Object.entries(obj.presets as Record<string, unknown>)) {
        const slug = slugifyPresetName(rawSlug);
        if (!slug || slug !== rawSlug || !entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        presets[slug] = {
          name:
            typeof rec.name === "string" && rec.name.trim().length > 0
              ? rec.name.trim().slice(0, 60)
              : slug,
          saved: typeof rec.saved === "string" ? rec.saved : "",
        };
      }
    }
    const history: PresetHistoryEntry[] = [];
    if (Array.isArray(obj.history)) {
      for (const item of obj.history) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if (typeof rec.slug === "string" && rec.slug.length > 0 && typeof rec.at === "string") {
          history.push({ slug: rec.slug, at: rec.at });
        }
      }
    }
    return {
      active: active && Object.prototype.hasOwnProperty.call(presets, active) ? active : null,
      presets,
      history: history.slice(-MAX_HISTORY_ON_DISK),
    };
  } catch {
    return { active: null, presets: {}, history: [] };
  }
}

async function writeManifest(dataRoot: string, manifest: PresetManifest): Promise<void> {
  const target = await assertSafeTargetPath(dataRoot, ["data", "presets", "presets.json"]);
  const text = JSON.stringify(manifest, null, 2) + "\n";
  await atomicWriteBuffer(target, Buffer.from(text, "utf8"));
}

function splitPresetFile(rel: PresetFileName): string[] {
  return rel.split("/");
}

/**
 * Copies the three targeting files byte-for-byte between live workspace paths
 * and a preset snapshot directory.
 * - intoPreset = true: live -> snapshot (removes stale snapshot copy if live file is absent)
 * - intoPreset = false: snapshot -> live (leaves live untouched if snapshot copy is absent)
 */
async function copyPresetFiles(dataRoot: string, slug: string, intoPreset: boolean): Promise<void> {
  await assertSafeTargetPath(dataRoot, ["data", "presets", slug]);
  for (const rel of PRESET_FILES) {
    const livePath = await assertSafeTargetPath(dataRoot, splitPresetFile(rel));
    const snapPath = await assertSafeTargetPath(dataRoot, ["data", "presets", slug, basename(rel)]);
    const [src, dest] = intoPreset ? [livePath, snapPath] : [snapPath, livePath];

    let bytes: Buffer | null;
    try {
      bytes = await readFile(src);
    } catch (error) {
      if (isMissingError(error)) {
        bytes = null;
      } else {
        throw error;
      }
    }

    if (bytes === null) {
      if (intoPreset) {
        await unlink(dest).catch((error: unknown) => {
          if (!isMissingError(error)) throw error;
        });
      }
      continue;
    }

    await atomicWriteBuffer(dest, bytes);
  }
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

/** Snapshots the live targeting files under a named preset. */
export async function savePreset(
  dataRoot: string,
  name: string,
  now: Date = new Date(),
): Promise<PresetMutationResult> {
  return withWorkspaceLock(dataRoot, async () => {
    const trimmed = name.trim().slice(0, 60);
    const slug = slugifyPresetName(trimmed);
    if (!slug) {
      throw new TargetingError(400, "invalid_name", "Preset name must contain letters or numbers.");
    }
    const presetFolder = await assertSafeTargetPath(dataRoot, ["data", "presets", slug]);
    await mkdir(presetFolder, { recursive: true });
    await copyPresetFiles(dataRoot, slug, true);

    const manifest = await readManifest(dataRoot);
    manifest.presets[slug] = { name: trimmed, saved: now.toISOString() };
    if (!manifest.active) {
      manifest.active = slug;
    }
    await writeManifest(dataRoot, manifest);
    return { ok: true, slug };
  });
}

/**
 * Swaps the live targeting files to a saved preset. Live files are snapshotted
 * into the currently active preset first so unsaved edits are never lost.
 */
export async function switchPreset(
  dataRoot: string,
  rawSlug: string,
  now: Date = new Date(),
): Promise<PresetMutationResult> {
  return withWorkspaceLock(dataRoot, async () => {
    const slug = slugifyPresetName(rawSlug);
    const manifest = await readManifest(dataRoot);
    if (!slug || !Object.prototype.hasOwnProperty.call(manifest.presets, slug)) {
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
    const activeEntry =
      manifest.active && Object.prototype.hasOwnProperty.call(manifest.presets, manifest.active)
        ? manifest.presets[manifest.active]
        : undefined;
    if (manifest.active && activeEntry) {
      await copyPresetFiles(dataRoot, manifest.active, true);
      activeEntry.saved = iso;
    }
    await copyPresetFiles(dataRoot, slug, false);
    manifest.active = slug;
    manifest.history = [...manifest.history, { slug, at: iso }].slice(-MAX_HISTORY_ON_DISK);
    await writeManifest(dataRoot, manifest);
    return { ok: true, slug };
  });
}

/** Discards live edits by re-applying the active preset's saved snapshot files. */
export async function resetPreset(dataRoot: string): Promise<PresetMutationResult> {
  return withWorkspaceLock(dataRoot, async () => {
    const manifest = await readManifest(dataRoot);
    if (
      !manifest.active ||
      !Object.prototype.hasOwnProperty.call(manifest.presets, manifest.active)
    ) {
      throw new TargetingError(400, "no_active_preset", "No active preset saved yet.");
    }
    await copyPresetFiles(dataRoot, manifest.active, false);
    return { ok: true, slug: manifest.active };
  });
}

/** Reads one of the three allow-listed targeting parameter files. */
export async function readParamFile(
  dataRoot: string,
  name: PresetFileName,
): Promise<{ name: PresetFileName; content: string; exists: boolean }> {
  const target = await assertSafeTargetPath(dataRoot, splitPresetFile(name));
  try {
    const content = await readFile(target, "utf8");
    return { name, content, exists: true };
  } catch (error) {
    if (isMissingError(error)) {
      return { name, content: "", exists: false };
    }
    throw error;
  }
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
  const candidates = [
    identityRec?.location_flexibility,
    profileDoc.location_flexibility,
    identityRec?.location,
    profileDoc.location,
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
  try {
    const target = await assertSafeTargetPath(dataRoot, relSegments);
    const text = await readFile(target, "utf8");
    const parsed: unknown = parseYaml(text);
    return asRecord(parsed);
  } catch (error) {
    if (error instanceof TargetingError) throw error;
    return null;
  }
}

/**
 * Reads the read-only targeting parameter summary from config/profile.yml and
 * portals.yml. Supports both the live workspace schema and the synthetic demo schema.
 */
export async function readTargetingParams(dataRoot: string): Promise<TargetingParams> {
  const [profileDoc, portalsDoc] = await Promise.all([
    readYamlIfPresent(dataRoot, ["config", "profile.yml"]),
    readYamlIfPresent(dataRoot, ["portals.yml"]),
  ]);

  const identityRec = asRecord(profileDoc?.identity);
  const rawRoles = profileDoc?.target_roles ?? identityRec?.target_roles;
  const targetRoles = Array.isArray(rawRoles)
    ? rawRoles.map(formatRoleEntry).filter((v): v is string => v !== null)
    : [];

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
    if (rec.enabled === true) boardsEnabled += 1;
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
