import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { Database } from "../db/database.ts";
import { isInsideByIdentity, isMissingError } from "../server/files.ts";
import {
  padBoundary,
  parseArtifactIndex,
  reportNumOf,
  resolveArtifacts,
  type ArtifactLinks,
} from "./artifacts.ts";
import {
  classifyDocumentFile,
  DEFAULT_STAGING_FOLDER,
  isAppliedFamilyStatus,
  KIND_ORDER,
  mirrorConfigSchema,
  normalizeCompany,
  rowCompanyName,
  safePostingUrl,
  sanitizeFolder,
  type DocumentEntry,
  type DocumentFile,
  type DocumentsPayload,
  type MirrorConfig,
  type SyncPacketsResult,
} from "./schema.ts";

/** Maximum profile.yml bytes read when resolving packet_mirror config. */
const MAX_PROFILE_YAML_BYTES = 256 * 1024;

const GENERIC_COMPANY_WORDS = new Set([
  "labs",
  "data",
  "corp",
  "group",
  "tech",
  "inc",
  "llc",
  "ltd",
  "systems",
  "solutions",
  "studio",
  "works",
  "partners",
  "services",
  "analytics",
  "dynamics",
  "networks",
  "ventures",
  "software",
  "company",
  "technologies",
]);

export interface TrackerRowForMirror {
  id: string;
  num: number;
  date: string;
  appliedDate: string | null;
  company: string;
  via: string;
  role: string;
  url: string;
  statusRaw: string;
  statusId: string | null;
  statusLabel: string;
  reportNumbers: string;
  reportFile: string | null;
  reportLink: string | null;
  reportTarget: string | null;
}

export interface PacketSourceFile {
  kind: "cv-pdf" | "cover-pdf" | "cover-payload" | "jd" | "report" | "prep";
  src: readonly string[];
  name: string;
}

export interface RowPacketSpec {
  repNum: string;
  files: PacketSourceFile[];
}

export type MirrorPathResult =
  | { ok: true; realRoot: string; realPath: string; relPosix: string }
  | { ok: false; code: "outside_mirror" | "not_found" | "bad_path"; message: string };

/**
 * Reads packet_mirror configuration from <dataRoot>/config/profile.yml.
 * Validates the original YAML object strictly with Zod .strict().
 * Returns null when unconfigured, unreadable, or invalid.
 * Relative packet_mirror.dir values resolve against dataRoot.
 */
export function readMirrorConfig(dataRoot: string): MirrorConfig | null {
  try {
    const profilePath = resolve(dataRoot, "config", "profile.yml");
    if (!existsSync(profilePath)) return null;
    const st = statSync(profilePath);
    if (!st.isFile() || st.size > MAX_PROFILE_YAML_BYTES) return null;
    const raw = readFileSync(profilePath, "utf8");
    const doc = parseYaml(raw) as unknown;
    if (!doc || typeof doc !== "object") return null;
    const pm = (doc as Record<string, unknown>).packet_mirror;
    if (!pm || typeof pm !== "object" || Array.isArray(pm)) return null;
    const parsed = mirrorConfigSchema.safeParse(pm);
    if (!parsed.success) return null;
    const resolvedDir = isAbsolute(parsed.data.dir)
      ? resolve(parsed.data.dir)
      : resolve(dataRoot, parsed.data.dir);
    return {
      dir: resolvedDir,
      staging: parsed.data.staging,
    };
  } catch {
    return null;
  }
}

/**
 * Validates and confines a user-supplied relative path inside mirrorRoot using
 * realpath and device/inode identity checks so symlinks and Windows junctions
 * cannot escape the mirror tree.
 */
export async function resolveConfinedMirrorPath(
  mirrorRoot: string,
  relInput: string,
  kind: "file" | "folder",
): Promise<MirrorPathResult> {
  if (relInput.includes("\0")) {
    return { ok: false, code: "bad_path", message: "Path is not valid." };
  }
  const normalizedInput = relInput.replace(/\\/g, "/").replace(/^\/+/, "");
  if (/^[a-zA-Z]:/.test(normalizedInput) || isAbsolute(relInput)) {
    return { ok: false, code: "outside_mirror", message: "Path is outside the packet folder." };
  }
  const segments = normalizedInput ? normalizedInput.split("/").filter(Boolean) : [];
  if (segments.some((seg) => seg === "." || seg === ".." || seg.includes(":"))) {
    return { ok: false, code: "outside_mirror", message: "Path is outside the packet folder." };
  }
  if (kind === "file" && segments.length === 0) {
    return { ok: false, code: "bad_path", message: "File path is required." };
  }

  let realRoot: string;
  try {
    realRoot = await realpath(mirrorRoot);
  } catch (error) {
    if (isMissingError(error)) {
      return { ok: false, code: "not_found", message: "Packet folder does not exist." };
    }
    throw error;
  }

  const candidate = segments.length > 0 ? resolve(realRoot, ...segments) : realRoot;
  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch (error) {
    if (isMissingError(error)) {
      return {
        ok: false,
        code: "not_found",
        message: kind === "file" ? "File not found." : "Folder not found.",
      };
    }
    throw error;
  }

  if (!(await isInsideByIdentity(realRoot, realTarget))) {
    return { ok: false, code: "outside_mirror", message: "Path is outside the packet folder." };
  }

  const targetStat = await stat(realTarget);
  if (kind === "file") {
    if (realTarget === realRoot || !targetStat.isFile()) {
      return { ok: false, code: "not_found", message: "File not found." };
    }
  } else if (!targetStat.isDirectory()) {
    return { ok: false, code: "not_found", message: "Folder not found." };
  }

  const relNative = relative(realRoot, realTarget);
  const relPosix = relNative ? relNative.split("\\").join("/") : "";
  return { ok: true, realRoot, realPath: realTarget, relPosix };
}

/**
 * Checks that every existing component of targetPath under realRoot stays
 * inside realRoot (never traverses a symlink or junction pointing outside).
 */
async function assertNoEscapingSymlink(realRoot: string, targetPath: string): Promise<boolean> {
  const rel = relative(realRoot, targetPath);
  if (!rel || rel === ".") return true;
  if (rel.startsWith("..") || isAbsolute(rel)) return false;

  const parts = rel.split(/[\\/]/).filter(Boolean);
  let cursor = realRoot;
  for (const part of parts) {
    cursor = join(cursor, part);
    try {
      const lst = lstatSync(cursor);
      if (lst.isSymbolicLink()) {
        const resolved = await realpath(cursor);
        if (!(await isInsideByIdentity(realRoot, resolved))) return false;
      }
    } catch (error) {
      if (isMissingError(error)) return true;
      return false;
    }
  }
  return true;
}

function slugifyPart(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Computes all mirrorable artifacts for one tracker row. Nested output bundle
 * files (for example applications/{slug}/cv.pdf) are prefixed with the padded
 * report number ({NNN}-cv.pdf) so two roles at the same company never collide.
 */
export function packetFilesFor(
  row: Pick<
    TrackerRowForMirror,
    | "id"
    | "num"
    | "company"
    | "role"
    | "via"
    | "reportNumbers"
    | "reportFile"
    | "reportLink"
    | "reportTarget"
  >,
  sources: {
    artifacts?: ArtifactLinks | undefined;
    jds: readonly string[];
    reports: readonly string[];
    prep?: readonly string[];
  },
): RowPacketSpec | null {
  const repNum = reportNumOf(row);
  if (!repNum) return null;
  const pad = repNum.padStart(3, "0");
  const bound = padBoundary(pad);
  const mirrorName = (rel: string): string => {
    const base = posix.basename(rel);
    return !rel.includes("/") || bound.test(base) ? base : `${pad}-${base}`;
  };

  const files: PacketSourceFile[] = [];
  const artifactPairs: readonly [PacketSourceFile["kind"], keyof ArtifactLinks][] = [
    ["cv-pdf", "cv"],
    ["cover-pdf", "cover"],
    ["cover-payload", "payload"],
  ];
  for (const [kind, key] of artifactPairs) {
    const rel = sources.artifacts?.[key];
    if (rel) {
      files.push({ kind, src: ["output", ...rel.split("/")], name: mirrorName(rel) });
    }
  }

  const report = sources.reports.find((f) => f.startsWith(`${pad}-`) || f.startsWith(`${repNum}-`));
  const jd = sources.jds.find((f) => f.startsWith(`${pad}-`) || f.startsWith(`${repNum}-`));
  if (jd) {
    const jdMirrorName = report && jd.toLowerCase() === report.toLowerCase() ? `jd-${jd}` : jd;
    files.push({ kind: "jd", src: ["jds", jd], name: jdMirrorName });
  }
  if (report) files.push({ kind: "report", src: ["reports", report], name: report });

  const prepList = sources.prep ?? [];
  const reportSlug = report?.replace(/^\d+-/, "").replace(/-\d{4}-\d{2}-\d{2}\.md$/i, "");
  const companyRoleSlug =
    row.company && row.role ? `${slugifyPart(rowCompanyName(row))}-${slugifyPart(row.role)}` : "";
  const prepCandidates = [companyRoleSlug, reportSlug].filter((s): s is string => Boolean(s));
  for (const slug of prepCandidates) {
    if (prepList.includes(`${slug}.md`)) {
      files.push({
        kind: "prep",
        src: ["interview-prep", `${slug}.md`],
        name: `interview-prep-${slug}.md`,
      });
      break;
    }
  }

  return files.length > 0 ? { repNum, files } : null;
}

async function listDirSafe(dirPath: string): Promise<string[]> {
  try {
    return await readdir(dirPath);
  } catch {
    return [];
  }
}

/**
 * Matches an existing company folder in the mirror root (allowing informal
 * prefix names like "Northwind" for "Northwind Labs", while refusing generic
 * single-word stopwords like "Data" or "Labs"), or mints a sanitized name.
 */
export function resolveCompanyFolder(
  existingDirs: readonly string[],
  company: string,
  stagingName = DEFAULT_STAGING_FOLDER,
): string {
  const key = normalizeCompany(company);
  if (!key) return sanitizeFolder(company, stagingName);

  const exact = existingDirs.find((d) => normalizeCompany(d) === key);
  if (exact) return exact;

  const keyWords = key.split(" ").filter(Boolean);
  const fuzzy = existingDirs.find((d) => {
    const dk = normalizeCompany(d);
    if (!dk) return false;
    const dWords = dk.split(" ").filter(Boolean);
    const [shorter, longer] =
      dWords.length <= keyWords.length ? [dWords, keyWords] : [keyWords, dWords];
    if (shorter.length === 0) return false;
    // Must match at whole-word prefix boundary, and single-word matches must
    // be distinctive (>= 5 chars and not a generic stopword like "Labs" or "Data").
    if (shorter.length === 1) {
      const word = shorter[0] ?? "";
      if (word.length < 5 || GENERIC_COMPANY_WORDS.has(word)) return false;
      return longer[0] === word;
    }
    return shorter.every((w, idx) => longer[idx] === w);
  });

  return fuzzy ?? sanitizeFolder(company, stagingName);
}

async function sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Byte-identity check: returns true only when dest exists, has the same byte
 * length as src, and matches src's SHA-256 digest.
 */
export async function isCurrentCopy(src: string, dest: string): Promise<boolean> {
  let destStat;
  try {
    destStat = await stat(dest);
  } catch {
    return false;
  }
  if (!destStat.isFile()) return false;
  const srcStat = await stat(src);
  if (!srcStat.isFile() || destStat.size !== srcStat.size) return false;
  return (await sha256File(src)) === (await sha256File(dest));
}

const MIRROR_STATE_FILE = ".packet-mirror-state.json";

type MirrorSyncState = Record<string, string>;

function toPosixRel(realRoot: string, target: string): string {
  return relative(realRoot, target).split("\\").join("/");
}

async function loadMirrorSyncState(dataRoot: string): Promise<MirrorSyncState> {
  try {
    const raw = await readFile(join(dataRoot, MIRROR_STATE_FILE), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: MirrorSyncState = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && /^[a-f0-9]{64}$/.test(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

async function saveMirrorSyncState(dataRoot: string, state: MirrorSyncState): Promise<void> {
  const target = join(dataRoot, MIRROR_STATE_FILE);
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  try {
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(tmp, target);
  } catch {
    await unlink(tmp).catch(() => {});
  }
}

async function copyIfChanged(
  src: string,
  dest: string,
  realRoot: string,
  actions: string[],
  errors: string[],
  dryRun: boolean,
  syncState: MirrorSyncState,
): Promise<void> {
  try {
    if (!existsSync(src)) return;
    if (!(await assertNoEscapingSymlink(realRoot, dest))) {
      errors.push(`BLOCKED outside mirror: ${relative(realRoot, dest)}`);
      return;
    }
    const destRel = toPosixRel(realRoot, dest);
    const srcHash = await sha256File(src);
    const existed = existsSync(dest);
    if (existed) {
      const destHash = await sha256File(dest);
      if (destHash === srcHash) {
        if (!dryRun) syncState[destRel] = srcHash;
        return;
      }
      const baseHash = syncState[destRel];
      if (baseHash === undefined) {
        // Pre-existing file with no saved sync hash (first sync after upgrade, or
        // a file placed in the mirror by hand). It may hold user edits, so never
        // silently overwrite it; report a conflict and keep the local copy.
        errors.push(`CONFLICT (untracked local file differs from source, kept local): ${destRel}`);
        return;
      }
      if (destHash !== baseHash) {
        // User edited the mirrored file locally; never silently overwrite it.
        if (srcHash !== baseHash) {
          errors.push(`CONFLICT skipping update for ${destRel}: destination has local edits`);
        }
        return;
      }
    }
    if (!dryRun) {
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(src, dest);
      syncState[destRel] = srcHash;
    }
    actions.push(`${existed ? "update" : "copy"} -> ${destRel}`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "copy failed";
    errors.push(`ERROR copying ${posix.basename(src)}: ${msg}`);
  }
}

export async function loadPackets(
  dataRoot: string,
  tracker: readonly TrackerRowForMirror[],
  options: { requireSource?: boolean } = {},
): Promise<{ outDir: string; packets: Map<string, RowPacketSpec> }> {
  const requireSource = options.requireSource ?? true;
  const outDir = resolve(dataRoot, "output");
  const [outputFiles, jds, reports, prep, indexText] = await Promise.all([
    listDirSafe(outDir),
    listDirSafe(resolve(dataRoot, "jds")),
    listDirSafe(resolve(dataRoot, "reports")),
    listDirSafe(resolve(dataRoot, "interview-prep")),
    readFile(resolve(dataRoot, "data", "pdf-index.tsv"), "utf8").catch(() => ""),
  ]);

  const artifacts = resolveArtifacts(tracker, {
    index: parseArtifactIndex(indexText),
    outputFiles,
    exists: requireSource ? (rel) => existsSync(resolve(outDir, ...rel.split("/"))) : () => true,
  });

  const packets = new Map<string, RowPacketSpec>();
  for (const row of tracker) {
    const spec = packetFilesFor(row, {
      artifacts: artifacts[row.id],
      jds,
      reports,
      prep,
    });
    if (spec) packets.set(row.id, spec);
  }
  return { outDir, packets };
}

const inflightLiveByRoot = new Map<string, Promise<SyncPacketsResult>>();

/**
 * Idempotent sync of every packet into the mirror folder. Promotes staged files
 * into the company folder when a row reaches the Applied family, and demotes
 * back to staging if a row moves back. Files shared by sibling roles on both
 * sides (for example a shared interview prep doc) are copied to both sides
 * instead of oscillating. Never deletes user files or overwrites conflicting
 * edits during promotion.
 */
export function syncPackets(options: {
  dataRoot: string;
  tracker: readonly TrackerRowForMirror[];
  dryRun?: boolean;
}): Promise<SyncPacketsResult> {
  const dryRun = options.dryRun ?? false;
  const key = resolve(options.dataRoot);
  if (!dryRun) {
    const existing = inflightLiveByRoot.get(key);
    if (existing) return existing;
  }

  const job = (async (): Promise<SyncPacketsResult> => {
    const cfg = readMirrorConfig(options.dataRoot);
    const actions: string[] = [];
    const errors: string[] = [];
    if (!cfg) return { ok: false, disabled: true, actions, errors };
    if (!existsSync(cfg.dir)) {
      return { ok: false, actions, errors: [`mirror dir missing: ${cfg.dir}`] };
    }

    const realRoot = await realpath(cfg.dir);
    // requireSource: false so surviving mirrored files whose original output/
    // source was cleaned up are still promoted when a row moves to Applied.
    const { outDir, packets } = await loadPackets(options.dataRoot, options.tracker, {
      requireSource: false,
    });

    const rootEntries = await listDirSafe(realRoot);
    const rootDirs = rootEntries.filter((d) => {
      if (d === cfg.staging || d.startsWith(".") || d.startsWith("_")) return false;
      try {
        return statSync(join(realRoot, d)).isDirectory();
      } catch {
        return false;
      }
    });

    const stageRoot = join(realRoot, cfg.staging);
    const syncState = await loadMirrorSyncState(options.dataRoot);

    // Track files needed on each side per company folder so a file shared by an
    // Applied row and a Staged row is copied to both instead of oscillating.
    const neededMain = new Map<string, Set<string>>();
    const neededStage = new Map<string, Set<string>>();
    const rowFolders = new Map<string, { folder: string; applied: boolean }>();

    for (const row of options.tracker) {
      const packet = packets.get(row.id);
      if (!packet) continue;
      const folder = resolveCompanyFolder(rootDirs, rowCompanyName(row), cfg.staging);
      const applied = isAppliedFamilyStatus(row.statusRaw, row.statusId);
      rowFolders.set(row.id, { folder, applied });
      const map = applied ? neededMain : neededStage;
      const set = map.get(folder) ?? new Set<string>();
      for (const file of packet.files) set.add(file.name);
      map.set(folder, set);
    }

    for (const row of options.tracker) {
      const packet = packets.get(row.id);
      const meta = rowFolders.get(row.id);
      if (!packet || !meta) continue;
      const { folder, applied } = meta;
      const mainDir = join(realRoot, folder);
      const stageDir = join(stageRoot, folder);
      const destDir = applied ? mainDir : stageDir;

      if (
        !(await assertNoEscapingSymlink(realRoot, mainDir)) ||
        !(await assertNoEscapingSymlink(realRoot, stageDir))
      ) {
        errors.push(`BLOCKED symlink outside mirror for ${folder}`);
        continue;
      }

      const [fromDir, toDir, verb] = applied
        ? [stageDir, mainDir, "promote"]
        : [mainDir, stageDir, "demote"];
      const neededOnFromSide =
        (applied ? neededStage : neededMain).get(folder) ?? new Set<string>();

      let moved = 0;
      const preservedFiles = new Set<string>();
      for (const file of packet.files) {
        const srcPath = join(fromDir, file.name);
        const destPath = join(toDir, file.name);
        if (!existsSync(srcPath)) continue;
        if (
          !(await assertNoEscapingSymlink(realRoot, srcPath)) ||
          !(await assertNoEscapingSymlink(realRoot, destPath))
        ) {
          errors.push(`BLOCKED symlink outside mirror: ${file.name}`);
          continue;
        }

        const srcRel = toPosixRel(realRoot, srcPath);
        const destRel = toPosixRel(realRoot, destPath);

        // If another sibling row at the same company still needs this file on
        // the source side, copy instead of moving so neither row loses it.
        // Never overwrite a locally edited file at destPath, while still allowing
        // clean engine updates to flow to both sides.
        if (neededOnFromSide.has(file.name)) {
          if (existsSync(destPath)) {
            if (!(await isCurrentCopy(srcPath, destPath))) {
              const destHash = await sha256File(destPath);
              const baseHash = syncState[destRel];
              if (baseHash === undefined || destHash !== baseHash) {
                errors.push(
                  `CONFLICT skipping ${verb} for ${destRel}: destination has different content`,
                );
                preservedFiles.add(file.name);
              }
            }
            continue;
          }
          await copyIfChanged(srcPath, destPath, realRoot, actions, errors, dryRun, syncState);
          if (!dryRun && syncState[srcRel] !== undefined) {
            syncState[destRel] = syncState[srcRel];
          }
          continue;
        }

        // Never overwrite an existing different file at destPath during promotion
        // or demotion (protects user edits).
        if (existsSync(destPath)) {
          if (await isCurrentCopy(srcPath, destPath)) {
            if (!dryRun) {
              try {
                await unlink(srcPath);
              } catch (error) {
                const msg = error instanceof Error ? error.message : "unlink failed";
                errors.push(`ERROR removing duplicate ${file.name}: ${msg}`);
              }
              if (syncState[srcRel] !== undefined && syncState[destRel] === undefined) {
                syncState[destRel] = syncState[srcRel];
              }
              delete syncState[srcRel];
            }
            moved += 1;
            preservedFiles.add(file.name);
          } else {
            preservedFiles.add(file.name);
            errors.push(
              `CONFLICT skipping ${verb} for ${destRel}: destination has different content`,
            );
          }
          continue;
        }

        try {
          if (!dryRun) {
            await mkdir(toDir, { recursive: true });
            try {
              await rename(srcPath, destPath);
            } catch {
              await copyFile(srcPath, destPath);
              await unlink(srcPath);
            }
            if (syncState[srcRel] !== undefined) {
              syncState[destRel] = syncState[srcRel];
              delete syncState[srcRel];
            }
          }
          moved += 1;
          preservedFiles.add(file.name);
          actions.push(`${verb} -> ${destRel}`);
        } catch (error) {
          const msg = error instanceof Error ? error.message : "move failed";
          errors.push(`ERROR ${verb} ${file.name}: ${msg}`);
        }
      }

      if (!dryRun && moved > 0 && fromDir !== realRoot && fromDir !== stageRoot) {
        try {
          if ((await listDirSafe(fromDir)).length === 0) {
            await rmdir(fromDir);
          }
        } catch {
          // Keep folder if non-empty or busy.
        }
      }

      for (const file of packet.files) {
        if (preservedFiles.has(file.name)) continue;
        const srcPath =
          file.src[0] === "output"
            ? resolve(outDir, ...file.src.slice(1))
            : resolve(options.dataRoot, ...file.src);
        await copyIfChanged(
          srcPath,
          join(destDir, file.name),
          realRoot,
          actions,
          errors,
          dryRun,
          syncState,
        );
      }
    }

    if (!dryRun) {
      await saveMirrorSyncState(options.dataRoot, syncState);
    }

    return { ok: errors.length === 0, actions, errors };
  })().finally(() => {
    if (!dryRun) inflightLiveByRoot.delete(key);
  });

  if (!dryRun) inflightLiveByRoot.set(key, job);
  return job;
}

interface ApplicationDbRow {
  id: string;
  num: number;
  date: string;
  applied_date: string | null;
  company: string;
  via: string;
  role: string;
  url: string;
  status_raw: string;
  status_id: string | null;
  report_numbers: string;
  report_file: string | null;
  report_link: string | null;
  report_target: string | null;
}

/**
 * Loads tracker rows from SQLite main.applications for packet indexing and sync.
 */
export function loadTrackerRowsFromDb(db: Database): TrackerRowForMirror[] {
  const rows = db
    .prepare(
      `SELECT id, num, date, applied_date, company, via, role, url,
              status_raw, status_id, report_numbers, report_file, report_link, report_target
       FROM main.applications
       ORDER BY num ASC, line_no ASC`,
    )
    .all() as unknown as ApplicationDbRow[];

  return rows.map((row) => ({
    id: row.id,
    num: row.num,
    date: row.date,
    appliedDate: row.applied_date,
    company: row.company,
    via: row.via,
    role: row.role,
    url: row.url,
    statusRaw: row.status_raw,
    statusId: row.status_id,
    statusLabel: row.status_raw || row.status_id || "Unknown",
    reportNumbers: row.report_numbers,
    reportFile: row.report_file,
    reportLink: row.report_link,
    reportTarget: row.report_target,
  }));
}

/**
 * Builds the read-only Documents payload for GET /api/documents.
 * Gracefully returns configured: false when packet_mirror.dir is not set.
 */
export async function listDocuments(options: {
  db: Database;
  dataRoot: string;
}): Promise<DocumentsPayload> {
  const cfg = readMirrorConfig(options.dataRoot);
  if (!cfg) {
    return {
      ok: true,
      configured: false,
      dir: null,
      staging: DEFAULT_STAGING_FOLDER,
      mirrorExists: false,
      counts: { all: 0, applied: 0, staged: 0, prep: 0 },
      entries: [],
    };
  }

  let realRoot: string;
  try {
    realRoot = await realpath(cfg.dir);
    if (!statSync(realRoot).isDirectory()) {
      return {
        ok: true,
        configured: true,
        dir: cfg.dir,
        staging: cfg.staging,
        mirrorExists: false,
        counts: { all: 0, applied: 0, staged: 0, prep: 0 },
        entries: [],
      };
    }
  } catch {
    return {
      ok: true,
      configured: true,
      dir: cfg.dir,
      staging: cfg.staging,
      mirrorExists: false,
      counts: { all: 0, applied: 0, staged: 0, prep: 0 },
      entries: [],
    };
  }

  const tracker = loadTrackerRowsFromDb(options.db);
  const { packets } = await loadPackets(options.dataRoot, tracker, { requireSource: false });

  const rootDirs = (await listDirSafe(realRoot)).filter((d) => {
    if (d === cfg.staging || d.startsWith(".") || d.startsWith("_")) return false;
    try {
      return statSync(join(realRoot, d)).isDirectory();
    } catch {
      return false;
    }
  });

  const claimedByFolder = new Map<string, Set<string>>();
  for (const row of tracker) {
    const packet = packets.get(row.id);
    if (!packet) continue;
    const folder = resolveCompanyFolder(rootDirs, rowCompanyName(row), cfg.staging);
    const applied = isAppliedFamilyStatus(row.statusRaw, row.statusId);
    const loc = applied ? folder : posix.join(cfg.staging, folder);
    const set = claimedByFolder.get(loc) ?? new Set<string>();
    for (const file of packet.files) set.add(file.name);
    claimedByFolder.set(loc, set);
  }

  const entries: DocumentEntry[] = [];
  for (const row of tracker) {
    const repNum = reportNumOf(row);
    if (!repNum) continue;
    const packet = packets.get(row.id);
    const folder = resolveCompanyFolder(rootDirs, rowCompanyName(row), cfg.staging);
    const applied = isAppliedFamilyStatus(row.statusRaw, row.statusId);
    const loc = applied ? folder : posix.join(cfg.staging, folder);
    const folderDiskPath = applied ? join(realRoot, folder) : join(realRoot, cfg.staging, folder);

    let listing: string[] = [];
    try {
      const resolvedFolder = await realpath(folderDiskPath);
      if (await isInsideByIdentity(realRoot, resolvedFolder)) {
        listing = await listDirSafe(resolvedFolder);
      }
    } catch {
      listing = [];
    }

    const present = new Set(listing);
    const matchedNames = (packet?.files ?? [])
      .map((f) => f.name)
      .filter((name) => present.has(name));

    const hasCv = matchedNames.some((n) => classifyDocumentFile(n).kind === "cv");
    if (!hasCv) {
      const pad = repNum.padStart(3, "0");
      const bound = padBoundary(pad);
      const claimed = claimedByFolder.get(loc) ?? new Set<string>();
      const legacyCv = listing
        .filter(
          (f) =>
            /^cv-.*\.pdf$/i.test(f) && !/-cover\.pdf$/i.test(f) && bound.test(f) && !claimed.has(f),
        )
        .sort()
        .at(-1);
      if (legacyCv) matchedNames.push(legacyCv);
    }

    const hasPrepFile = matchedNames.some((n) => classifyDocumentFile(n).kind === "prep");
    if (!hasPrepFile) {
      const reportFile = matchedNames.find((n) => classifyDocumentFile(n).kind === "report");
      const reportSlug = reportFile?.replace(/^\d+-/, "").replace(/-\d{4}-\d{2}-\d{2}\.md$/i, "");
      const companyRoleSlug =
        row.company && row.role
          ? `${slugifyPart(rowCompanyName(row))}-${slugifyPart(row.role)}`
          : "";
      for (const slug of [companyRoleSlug, reportSlug].filter((s): s is string => Boolean(s))) {
        if (present.has(`interview-prep-${slug}.md`)) {
          matchedNames.push(`interview-prep-${slug}.md`);
          break;
        }
      }
    }

    const uniqueNames = [...new Set(matchedNames)];
    if (uniqueNames.length === 0) continue;

    const files: DocumentFile[] = uniqueNames
      .map((name) => {
        const { kind, label } = classifyDocumentFile(name);
        const rel = posix.join(loc, name);
        return {
          name,
          rel,
          kind,
          label,
          url: `/packet?f=${encodeURIComponent(rel)}`,
        };
      })
      .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name));

    const hasPrep = files.some((f) => f.kind === "prep");
    entries.push({
      id: row.id,
      num: row.num,
      company: row.company,
      role: row.role,
      status: row.statusLabel,
      statusId: row.statusId,
      activityDate: row.appliedDate || row.date || "",
      url: safePostingUrl(row.url),
      folder,
      rel: loc,
      staged: !applied,
      hasPrep,
      files,
    });
  }

  const counts = {
    all: entries.length,
    applied: entries.filter((e) => !e.staged).length,
    staged: entries.filter((e) => e.staged).length,
    prep: entries.filter((e) => e.hasPrep).length,
  };

  return {
    ok: true,
    configured: true,
    dir: cfg.dir,
    staging: cfg.staging,
    mirrorExists: true,
    counts,
    entries,
  };
}
