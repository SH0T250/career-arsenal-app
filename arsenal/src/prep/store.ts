import { randomBytes } from "node:crypto";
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
import type { Database } from "../db/database.ts";
import { buildPrepMarkdown, syncChecklistAndNotesInMarkdown } from "./builder.ts";
import { extractToc, makePrepSlug } from "./markdown.ts";
import {
  DEFAULT_CHECKLIST,
  MAX_PREP_MARKDOWN_BYTES,
  PREP_SLUG_RE,
  prepChecklistItemSchema,
  type PrepBuildBody,
  type PrepChecklistItem,
  type PrepPackDetail,
  type PrepPackSummary,
  type PrepPatchBody,
} from "./schema.ts";

export const PREP_REL_DIR = "interview-prep";
export const PREP_BACKUPS_REL_DIR = "data/prep-backups";
const RESERVED_SLUGS = new Set(["story-bank"]);
const MAX_LOCAL_SOURCE_BYTES = 256 * 1024;
const MAX_BACKUPS_PER_SLUG = 10;
const RETRY_DELAYS_MS = [15, 35, 75, 150] as const;
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
// shortcut: O_NOFOLLOW is 0 on Windows; lstat segment checks + realpath confinement narrow the local TOCTOU window.
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
const NONBLOCK_FLAG = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;

export class PrepStoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "PrepStoreError";
    this.status = status;
    this.code = code;
  }
}

export interface PrepStoreOptions {
  db: Database;
  dataRoot: string;
  engineDir?: string;
  now?: () => Date;
}

export interface PrepStore {
  listSummaries(): PrepPackSummary[];
  getPack(applicationId: string): PrepPackDetail | null;
  buildPack(body: PrepBuildBody): Promise<PrepPackDetail>;
  patchPack(body: PrepPatchBody): Promise<PrepPackDetail>;
  getDownload(applicationId: string): { fileName: string; markdown: string } | null;
}

interface ApplicationRow {
  id: string;
  num: number;
  company: string;
  role: string;
  location: string;
  url: string;
  score_text: string;
  status_raw: string;
  applied_date: string | null;
  notes: string;
  report_file: string | null;
  report_text: string | null;
}

interface InterviewRow {
  id: string;
  round: string;
  interview_date: string;
  interview_time: string | null;
  duration_minutes: number | null;
  location: string;
  meeting_url: string | null;
  outcome: string;
  notes: string;
}

interface AnswerRow {
  question: string;
  topic: string | null;
  answer: string;
}

interface PrepPackRow {
  application_id: string;
  slug: string;
  company: string;
  role: string;
  file_rel: string;
  sources_json: string;
  checklist_json: string;
  custom_notes: string;
  built_at: string;
  updated_at: string;
  version: number;
}

// ---------------------------------------------------------------- confinement & safe I/O

function isInside(base: string, candidate: string): boolean {
  const rel = relative(base, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function resolveRealRoot(dataRoot: string): string {
  const abs = resolve(dataRoot);
  try {
    return realpathSync.native(abs);
  } catch {
    throw new PrepStoreError(500, "workspace_unavailable", "Workspace folder is not available.");
  }
}

function assertNotEngine(candidate: string, engineDir?: string): void {
  if (!engineDir) return;
  let realEngine: string;
  try {
    realEngine = realpathSync.native(resolve(engineDir));
  } catch {
    realEngine = resolve(engineDir);
  }
  if (isInside(realEngine, candidate)) {
    throw new PrepStoreError(403, "engine_protected", "Writing inside engine/ is not allowed.");
  }
}

function assertNoSymlinkSegments(root: string, relPath: string): string {
  const parts = relPath.split("/").filter(Boolean);
  let cur = root;
  for (const part of parts) {
    if (part === "." || part === ".." || part.includes("\\") || part.includes("\0")) {
      throw new PrepStoreError(400, "invalid_path", "Invalid workspace path.");
    }
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new PrepStoreError(
          403,
          "symlink_refused",
          "Symbolic links are not allowed in workspace paths.",
        );
      }
    } catch (error) {
      if (error instanceof PrepStoreError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw new PrepStoreError(500, "io_error", "Unable to inspect workspace path.");
      }
    }
  }
  const abs = resolve(cur);
  if (!isInside(root, abs)) {
    throw new PrepStoreError(403, "path_outside_workspace", "Path escapes the workspace folder.");
  }
  return abs;
}

function hasNonEmptyConfinedFile(root: string, relPath: string): boolean {
  let abs: string;
  try {
    abs = assertNoSymlinkSegments(root, relPath);
  } catch {
    return false;
  }
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG);
  } catch {
    return false;
  }
  try {
    const st = fstatSync(fd);
    return st.isFile() && st.size > 0 && st.size <= MAX_PREP_MARKDOWN_BYTES;
  } catch {
    return false;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  }
}

function readConfinedBytes(root: string, relPath: string, maxBytes: number): Buffer | null {
  const abs = assertNoSymlinkSegments(root, relPath);
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      throw new PrepStoreError(403, "symlink_refused", "Symbolic links are not allowed.");
    }
    throw new PrepStoreError(500, "read_failed", "Unable to read workspace file.");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new PrepStoreError(403, "not_a_file", "Target path must be a regular file.");
    }
    if (st.size > maxBytes) {
      throw new PrepStoreError(413, "file_too_large", `File exceeds the ${maxBytes} byte limit.`);
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset);
  } catch (error) {
    if (error instanceof PrepStoreError) throw error;
    throw new PrepStoreError(500, "read_failed", "Unable to read workspace file.");
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

function ensureConfinedDir(root: string, relDir: string, engineDir?: string): string {
  const parts = relDir.split("/").filter(Boolean);
  let cur = root;
  for (const part of parts) {
    cur = join(cur, part);
    assertNotEngine(cur, engineDir);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new PrepStoreError(403, "invalid_directory", "Expected a regular workspace folder.");
      }
    } catch (error) {
      if (error instanceof PrepStoreError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        mkdirSync(cur);
      } else {
        throw new PrepStoreError(500, "mkdir_failed", "Unable to create workspace folder.");
      }
    }
  }
  const realDir = realpathSync.native(cur);
  if (!isInside(root, realDir)) {
    throw new PrepStoreError(403, "path_outside_workspace", "Folder escapes the workspace.");
  }
  assertNotEngine(realDir, engineDir);
  return realDir;
}

/** Decodes strict UTF-8 text for display and sync, dropping a leading byte order mark. */
function decodeUtf8Strict(bytes: Buffer): string {
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    return decoder.decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    throw new PrepStoreError(400, "invalid_utf8", "File is not valid UTF-8 text.");
  }
}

function readConfinedUtf8(root: string, relPath: string, maxBytes: number): string | null {
  const bytes = readConfinedBytes(root, relPath, maxBytes);
  return bytes === null ? null : decodeUtf8Strict(bytes);
}

/** Synchronous pause so a rename retry never yields the event loop inside a SQLite transaction. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetry(src: string, dest: string): void {
  for (let i = 0; i <= RETRY_DELAYS_MS.length; i += 1) {
    try {
      renameSync(src, dest);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      const delay = RETRY_DELAYS_MS[i];
      if (!TRANSIENT_FS_CODES.has(code) || delay === undefined) {
        throw error;
      }
      sleepSync(delay);
    }
  }
  throw new PrepStoreError(500, "write_failed", "Unable to save prep pack file.");
}

function atomicWriteConfined(
  root: string,
  relPath: string,
  content: string | Buffer,
  engineDir?: string,
): void {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  if (bytes.byteLength > MAX_PREP_MARKDOWN_BYTES) {
    throw new PrepStoreError(
      413,
      "markdown_too_large",
      `Prep pack exceeds the ${MAX_PREP_MARKDOWN_BYTES} byte limit.`,
    );
  }
  const relDir = dirname(relPath).split(sep).join("/");
  if (relDir !== "." && relDir !== "") {
    ensureConfinedDir(root, relDir, engineDir);
  }
  const dest = assertNoSymlinkSegments(root, relPath);
  assertNotEngine(dest, engineDir);

  const dir = dirname(dest);
  const tmpName = `.prep-${process.pid}-${randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = join(dir, tmpName);
  let fd: number | null = null;
  try {
    fd = openSync(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAG,
      0o600,
    );
    let written = 0;
    while (written < bytes.byteLength) {
      written += writeSync(fd, bytes, written, bytes.byteLength - written);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameWithRetry(tmpPath, dest);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    if (error instanceof PrepStoreError) throw error;
    throw new PrepStoreError(500, "write_failed", "Unable to save prep pack file.");
  }
}

/** Lists a confined directory. Returns null when the directory exists but cannot be listed. */
function tryListDir(root: string, relDir: string): string[] | null {
  try {
    const abs = assertNoSymlinkSegments(root, relDir);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) return [];
    if (!st.isDirectory()) return null;
    return readdirSync(abs);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
}

function safeListDir(root: string, relDir: string): string[] {
  return tryListDir(root, relDir) ?? [];
}

/**
 * True when interview-prep/<slug>.md exists, checked by path so a directory that cannot be
 * listed never hides an existing hand-written pack. Only ENOENT counts as absent.
 */
function prepFileExists(root: string, slug: string): boolean {
  try {
    const abs = assertNoSymlinkSegments(root, `${PREP_REL_DIR}/${slug}.md`);
    lstatSync(abs);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function parseChecklist(raw: string): PrepChecklistItem[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_CHECKLIST.map((item) => ({ ...item }));
    const out: PrepChecklistItem[] = [];
    for (const item of parsed) {
      const checked = prepChecklistItemSchema.safeParse(item);
      if (checked.success) out.push(checked.data);
    }
    // An empty array is a checklist the user cleared on purpose, not missing data.
    return parsed.length === 0 || out.length > 0
      ? out
      : DEFAULT_CHECKLIST.map((item) => ({ ...item }));
  } catch {
    return DEFAULT_CHECKLIST.map((item) => ({ ...item }));
  }
}

function parseSources(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

function backupFilesForSlug(root: string, slug: string): string[] {
  const re = new RegExp(`^${escapeRegExp(slug)}-[0-9A-Za-z]{8,16}-[0-9a-f]{6}\\.md$`);
  return safeListDir(root, PREP_BACKUPS_REL_DIR)
    .filter((name) => re.test(name))
    .sort();
}

function countBackupsForSlug(root: string, slug: string): number {
  return backupFilesForSlug(root, slug).length;
}

function pruneBackups(root: string, slug: string): void {
  const files = backupFilesForSlug(root, slug);
  if (files.length <= MAX_BACKUPS_PER_SLUG) return;
  const toDelete = files.slice(0, files.length - MAX_BACKUPS_PER_SLUG);
  for (const name of toDelete) {
    try {
      const target = assertNoSymlinkSegments(root, `${PREP_BACKUPS_REL_DIR}/${name}`);
      unlinkSync(target);
    } catch {
      // best effort
    }
  }
}

function extractProfileHighlights(profileYml: string | null): string[] {
  if (!profileYml) return [];
  const highlights: string[] = [];
  const lines = profileYml.replace(/\r\n/g, "\n").split("\n");
  for (const line of lines) {
    // Top-level keys only (avoid nested personal candidate.* fields)
    const match = /^(target_roles|compensation_target|work_mode|seniority)\s*:\s*(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1]?.replace(/_/g, " ") ?? "";
    const val = (match[2] ?? "").replace(/^["']|["']$/g, "").trim();
    if (key && val && !val.startsWith("[")) {
      const label = key.charAt(0).toUpperCase() + key.slice(1);
      highlights.push(`${label}: ${val}`);
    }
  }
  return highlights.slice(0, 6);
}

function findMatchingJd(
  root: string,
  slug: string,
  reportFile: string | null,
  num: number,
): string | null {
  const jdFiles = safeListDir(root, "jds").filter((name) => /\.(md|txt)$/i.test(name));
  const pad = String(num).padStart(3, "0");
  const reportSlug = reportFile
    ? reportFile
        .replace(/^.*[/\\]/, "")
        .replace(/^\d+-/, "")
        .replace(/\.(md|txt)$/i, "")
        .toLowerCase()
    : null;
  const numPrefixed = jdFiles.find((name) => name.startsWith(`${pad}-`));
  const candidates = [
    `${slug}.md`,
    `${slug}.txt`,
    ...(reportSlug ? [`${reportSlug}.md`, `${reportSlug}.txt`] : []),
    ...(numPrefixed ? [numPrefixed] : []),
  ];
  for (const candidate of candidates) {
    const name = jdFiles.find((file) => file.toLowerCase() === candidate.toLowerCase());
    if (name !== undefined) {
      try {
        return readConfinedUtf8(root, `jds/${name}`, MAX_LOCAL_SOURCE_BYTES);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function slugFromReportFile(reportFile: string | null): string | null {
  if (!reportFile) return null;
  const stem = reportFile
    .replace(/^.*[/\\]/, "")
    .replace(/^\d+-/, "")
    .replace(/\.md$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return stem && PREP_SLUG_RE.test(stem) && !RESERVED_SLUGS.has(stem) ? stem : null;
}

/**
 * True when exactly one application (this one) maps to an unowned interview-prep/<slug>.md file.
 * Every application that maps to the slug counts, even after it gets its own generated pack,
 * so a later build cannot claim a file that was ambiguous when it was first seen.
 */
function isSoleDiskOwner(db: Database, app: ApplicationRow, slug: string): boolean {
  const apps = db
    .prepare("SELECT id, num, company, role, report_file FROM applications")
    .all() as unknown as Pick<ApplicationRow, "id" | "num" | "company" | "role" | "report_file">[];
  const owners = apps.filter(
    (other) =>
      slugFromReportFile(other.report_file) === slug ||
      makePrepSlug(other.company, other.role, other.id) === slug,
  );
  return owners.length === 1 && owners[0]?.id === app.id;
}

function chooseUniqueSlug(
  db: Database,
  app: ApplicationRow,
  existingRow: PrepPackRow | undefined,
  root: string,
  diskFiles: ReadonlySet<string> | null,
): string {
  if (existingRow && PREP_SLUG_RE.test(existingRow.slug) && !RESERVED_SLUGS.has(existingRow.slug)) {
    return existingRow.slug;
  }
  const base = slugFromReportFile(app.report_file) ?? makePrepSlug(app.company, app.role, app.id);
  const isAvailable = (candidate: string): boolean => {
    if (RESERVED_SLUGS.has(candidate) || !PREP_SLUG_RE.test(candidate)) return false;
    const taken = db
      .prepare("SELECT application_id FROM prep_packs WHERE slug = ?")
      .get(candidate) as { application_id: string } | undefined;
    if (taken && taken.application_id !== app.id) return false;
    if (taken) return true;
    // A hand-written file on disk may only be adopted when this application is its one clear owner.
    // When the directory cannot be listed, probe the candidate path directly instead.
    const onDisk =
      diskFiles === null
        ? prepFileExists(root, candidate)
        : [...diskFiles].some((name) => name.toLowerCase() === `${candidate}.md`);
    if (onDisk && !isSoleDiskOwner(db, app, candidate)) return false;
    return true;
  };
  if (isAvailable(base)) return base;
  const rowCandidate = `${base.slice(0, 64)}-row${app.num}`;
  if (isAvailable(rowCandidate)) return rowCandidate;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base.slice(0, 60)}-${suffix}`;
    if (isAvailable(candidate)) return candidate;
  }
  return `pack-${randomBytes(4).toString("hex")}`;
}

export function createPrepStore(options: PrepStoreOptions): PrepStore {
  const { db, dataRoot, engineDir } = options;
  const now = options.now ?? (() => new Date());
  let writeQueue: Promise<unknown> = Promise.resolve();

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = writeQueue.then(fn, fn);
    writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function ensureOpen(): void {
    if (!db.isOpen) {
      throw new PrepStoreError(503, "db_unavailable", "Database is not open.");
    }
  }

  function loadApplication(applicationId: string): ApplicationRow | null {
    ensureOpen();
    const row = db
      .prepare(
        `SELECT id, num, company, role, location, url, score_text, status_raw, applied_date,
                notes, report_file, report_text
         FROM applications
         WHERE id = ? OR alias = ?
         LIMIT 1`,
      )
      .get(applicationId, applicationId) as ApplicationRow | undefined;
    return row ?? null;
  }

  function loadPackRow(applicationId: string): PrepPackRow | undefined {
    ensureOpen();
    return db
      .prepare(
        `SELECT application_id, slug, company, role, file_rel, sources_json, checklist_json,
                custom_notes, built_at, updated_at, version
         FROM prep_packs
         WHERE application_id = ?`,
      )
      .get(applicationId) as PrepPackRow | undefined;
  }

  function readExistingMarkdownStrict(root: string, slug: string): string | null {
    return readConfinedUtf8(root, `${PREP_REL_DIR}/${slug}.md`, MAX_PREP_MARKDOWN_BYTES);
  }

  /** Raw file bytes, validated as strict UTF-8, so backups and rollbacks keep a byte order mark. */
  function readExistingBytesStrict(root: string, slug: string): Buffer | null {
    const bytes = readConfinedBytes(root, `${PREP_REL_DIR}/${slug}.md`, MAX_PREP_MARKDOWN_BYTES);
    if (bytes !== null) decodeUtf8Strict(bytes);
    return bytes;
  }

  function toSummary(row: PrepPackRow, root: string): PrepPackSummary {
    const checklist = parseChecklist(row.checklist_json);
    const ready = hasNonEmptyConfinedFile(root, `${PREP_REL_DIR}/${row.slug}.md`);
    return {
      applicationId: row.application_id,
      slug: row.slug,
      company: row.company,
      role: row.role,
      fileRel: row.file_rel,
      ready,
      builtAt: row.built_at,
      updatedAt: row.updated_at,
      checklistDone: checklist.filter((item) => item.done).length,
      checklistTotal: checklist.length,
      sources: parseSources(row.sources_json),
      version: row.version,
    };
  }

  function listSummaries(): PrepPackSummary[] {
    ensureOpen();
    const root = resolveRealRoot(dataRoot);
    const rows = db
      .prepare(
        `SELECT application_id, slug, company, role, file_rel, sources_json, checklist_json,
                custom_notes, built_at, updated_at, version
         FROM prep_packs
         ORDER BY updated_at DESC, application_id ASC`,
      )
      .all() as unknown as PrepPackRow[];
    const byAppId = new Map<string, PrepPackSummary>();
    const ownedSlugs = new Set<string>();
    for (const row of rows) {
      ownedSlugs.add(row.slug);
      byAppId.set(row.application_id, toSummary(row, root));
    }

    // Surface unowned pre-existing interview-prep/<slug>.md matching an application
    const diskFiles = new Set(
      safeListDir(root, PREP_REL_DIR).filter(
        (name) => name.endsWith(".md") && !RESERVED_SLUGS.has(name.slice(0, -3)),
      ),
    );
    if (diskFiles.size > 0) {
      const apps = db
        .prepare("SELECT id, num, company, role, report_file FROM applications")
        .all() as unknown as Pick<
        ApplicationRow,
        "id" | "num" | "company" | "role" | "report_file"
      >[];
      for (const app of apps) {
        if (byAppId.has(app.id)) continue;
        const candidates = [
          slugFromReportFile(app.report_file),
          makePrepSlug(app.company, app.role, app.id),
        ].filter(
          (s): s is string =>
            typeof s === "string" && s.length > 0 && !ownedSlugs.has(s) && !RESERVED_SLUGS.has(s),
        );
        const matched = candidates.find(
          (slug) =>
            diskFiles.has(`${slug}.md`) &&
            apps.filter(
              (other) =>
                slugFromReportFile(other.report_file) === slug ||
                makePrepSlug(other.company, other.role, other.id) === slug,
            ).length === 1,
        );
        if (!matched) continue;
        ownedSlugs.add(matched);
        byAppId.set(app.id, {
          applicationId: app.id,
          slug: matched,
          company: app.company,
          role: app.role,
          fileRel: `${PREP_REL_DIR}/${matched}.md`,
          ready: hasNonEmptyConfinedFile(root, `${PREP_REL_DIR}/${matched}.md`),
          builtAt: null,
          updatedAt: null,
          checklistDone: 0,
          checklistTotal: DEFAULT_CHECKLIST.length,
          sources: ["Workspace markdown"],
          version: 0,
        });
      }
    }

    return [...byAppId.values()];
  }

  function getPack(applicationId: string): PrepPackDetail | null {
    ensureOpen();
    const root = resolveRealRoot(dataRoot);
    const app = loadApplication(applicationId);
    const effectiveId = app?.id ?? applicationId;
    const row = loadPackRow(effectiveId);

    if (row) {
      let markdown: string;
      try {
        markdown = readExistingMarkdownStrict(root, row.slug) ?? "";
      } catch {
        markdown = "";
      }
      const checklist = parseChecklist(row.checklist_json);
      return {
        applicationId: row.application_id,
        slug: row.slug,
        company: row.company,
        role: row.role,
        fileRel: row.file_rel,
        ready: markdown.trim().length > 0,
        builtAt: row.built_at,
        updatedAt: row.updated_at,
        sources: parseSources(row.sources_json),
        checklist,
        customNotes: row.custom_notes,
        markdown,
        toc: extractToc(markdown),
        backupCount: countBackupsForSlug(root, row.slug),
        version: row.version,
      };
    }

    if (!app) return null;
    const ownedSlugs = new Set(
      (db.prepare("SELECT slug FROM prep_packs").all() as Array<{ slug: string }>).map(
        (r) => r.slug,
      ),
    );
    const candidates = [
      slugFromReportFile(app.report_file),
      makePrepSlug(app.company, app.role, app.id),
    ].filter(
      (s): s is string =>
        typeof s === "string" && s.length > 0 && !ownedSlugs.has(s) && !RESERVED_SLUGS.has(s),
    );
    const allApps = db
      .prepare("SELECT id, num, company, role, report_file FROM applications")
      .all() as unknown as Pick<
      ApplicationRow,
      "id" | "num" | "company" | "role" | "report_file"
    >[];
    for (const slug of candidates) {
      const claimants = allApps.filter(
        (other) =>
          slugFromReportFile(other.report_file) === slug ||
          makePrepSlug(other.company, other.role, other.id) === slug,
      );
      if (claimants.length !== 1 || claimants[0]?.id !== app.id) continue;
      let markdown: string | null;
      try {
        markdown = readExistingMarkdownStrict(root, slug);
      } catch {
        continue;
      }
      if (markdown !== null) {
        return {
          applicationId: app.id,
          slug,
          company: app.company,
          role: app.role,
          fileRel: `${PREP_REL_DIR}/${slug}.md`,
          ready: markdown.trim().length > 0,
          builtAt: null,
          updatedAt: null,
          sources: ["Workspace markdown"],
          checklist: DEFAULT_CHECKLIST.map((item) => ({ ...item })),
          customNotes: "",
          markdown,
          toc: extractToc(markdown),
          backupCount: countBackupsForSlug(root, slug),
          version: 0,
        };
      }
    }
    return null;
  }

  /** Writes a backup copy of the current file, if any. Pruning happens only after a successful commit. */
  function backupIfExists(root: string, slug: string, stamp: string): boolean {
    // Only ENOENT means absent; refuse overwrite if the existing file is unreadable/corrupt/oversized.
    const existing = readExistingBytesStrict(root, slug);
    if (existing === null) return false;
    const safeStamp = stamp.replace(/[^0-9A-Za-z]/g, "").slice(0, 16);
    const backupRel = `${PREP_BACKUPS_REL_DIR}/${slug}-${safeStamp}-${randomBytes(3).toString("hex")}.md`;
    atomicWriteConfined(root, backupRel, existing, engineDir);
    return true;
  }

  /**
   * Restores the file state from before a failed save: puts the previous bytes back,
   * or removes a file that this save created for the first time.
   */
  function restorePreviousFile(root: string, fileRel: string, previous: Buffer | null): void {
    try {
      if (previous === null) {
        const dest = assertNoSymlinkSegments(root, fileRel);
        try {
          unlinkSync(dest);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      } else {
        atomicWriteConfined(root, fileRel, previous, engineDir);
      }
    } catch {
      // Best effort: the backup copy written before the save still holds the previous bytes.
    }
  }

  async function buildPack(body: PrepBuildBody): Promise<PrepPackDetail> {
    return enqueue(async () => {
      ensureOpen();
      const root = resolveRealRoot(dataRoot);
      const app = loadApplication(body.applicationId);
      if (!app) {
        throw new PrepStoreError(404, "application_not_found", "Application was not found.");
      }

      const existingRow = loadPackRow(app.id);
      const currentVersion = existingRow?.version ?? 0;
      if (existingRow && body.expectedVersion === undefined) {
        throw new PrepStoreError(
          409,
          "version_required",
          "Rebuilding an existing prep pack needs the version you last saw. Reload and try again.",
        );
      }
      if (body.expectedVersion !== undefined && body.expectedVersion !== currentVersion) {
        throw new PrepStoreError(
          409,
          "version_conflict",
          "This prep pack changed in another tab. Load the latest version before rebuilding.",
        );
      }

      const listed = tryListDir(root, PREP_REL_DIR);
      const diskFiles = listed === null ? null : new Set(listed);
      const slug = chooseUniqueSlug(db, app, existingRow, root, diskFiles);
      const fileRel = `${PREP_REL_DIR}/${slug}.md`;
      const preserveNotes = body.preserveNotes !== false;
      const customNotes = preserveNotes && existingRow ? existingRow.custom_notes : "";
      const checklist = existingRow
        ? parseChecklist(existingRow.checklist_json)
        : DEFAULT_CHECKLIST.map((item) => ({ ...item }));

      const interviews = db
        .prepare(
          `SELECT id, round, interview_date, interview_time, duration_minutes,
                  location, meeting_url, outcome, notes
           FROM interviews
           WHERE application_id = ?
           ORDER BY interview_date ASC, interview_time ASC, id ASC`,
        )
        .all(app.id) as unknown as InterviewRow[];

      const answers = db
        .prepare(
          `SELECT question, topic, answer
           FROM answer_entries
           WHERE status = 'saved' AND length(trim(answer)) > 0
           ORDER BY updated_at DESC, id ASC
           LIMIT 6`,
        )
        .all() as unknown as AnswerRow[];

      const jdText = findMatchingJd(root, slug, app.report_file, app.num);
      let storyBankText: string | null;
      try {
        storyBankText = readConfinedUtf8(
          root,
          `${PREP_REL_DIR}/story-bank.md`,
          MAX_LOCAL_SOURCE_BYTES,
        );
      } catch {
        storyBankText = null;
      }
      let profileYml: string | null;
      try {
        profileYml = readConfinedUtf8(root, "config/profile.yml", MAX_LOCAL_SOURCE_BYTES);
      } catch {
        profileYml = null;
      }

      const nowIso = now().toISOString();
      const built = buildPrepMarkdown({
        application: {
          id: app.id,
          num: app.num,
          company: app.company,
          role: app.role,
          location: app.location,
          url: app.url,
          scoreText: app.score_text,
          statusRaw: app.status_raw,
          appliedDate: app.applied_date,
          notes: app.notes,
          reportFile: app.report_file,
          reportText: app.report_text,
        },
        interviews: interviews.map((iv) => ({
          id: iv.id,
          round: iv.round,
          interviewDate: iv.interview_date,
          interviewTime: iv.interview_time,
          durationMinutes: iv.duration_minutes,
          location: iv.location,
          meetingUrl: iv.meeting_url,
          outcome: iv.outcome,
          notes: iv.notes,
        })),
        answers,
        jdText,
        storyBankText,
        profileHighlights: extractProfileHighlights(profileYml),
        checklist,
        customNotes,
        builtAtIso: nowIso,
      });

      const nextVersion = currentVersion + 1;
      // Back up before touching the database so an unreadable existing file aborts with no version change.
      const previousFile = readExistingBytesStrict(root, slug);
      const backedUp = backupIfExists(root, slug, nowIso);
      // Every step between BEGIN and COMMIT is synchronous, so no other request can join this transaction.
      let began = false;
      let published = false;
      try {
        db.exec("BEGIN IMMEDIATE");
        began = true;
        if (existingRow) {
          const res = db
            .prepare(
              `UPDATE prep_packs
               SET slug = ?, company = ?, role = ?, file_rel = ?, sources_json = ?,
                   checklist_json = ?, custom_notes = ?, built_at = ?, updated_at = ?, version = ?
               WHERE application_id = ? AND version = ?`,
            )
            .run(
              slug,
              app.company,
              app.role,
              fileRel,
              JSON.stringify(built.sources),
              JSON.stringify(checklist),
              customNotes,
              nowIso,
              nowIso,
              nextVersion,
              app.id,
              existingRow.version,
            );
          if (res.changes !== 1) {
            throw new PrepStoreError(
              409,
              "version_conflict",
              "This prep pack changed in another tab. Load the latest version before rebuilding.",
            );
          }
        } else {
          db.prepare(
            `INSERT INTO prep_packs (
               application_id, slug, company, role, file_rel, sources_json, checklist_json,
               custom_notes, built_at, updated_at, version
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            app.id,
            slug,
            app.company,
            app.role,
            fileRel,
            JSON.stringify(built.sources),
            JSON.stringify(checklist),
            customNotes,
            nowIso,
            nowIso,
            nextVersion,
          );
        }
        atomicWriteConfined(root, fileRel, built.markdown, engineDir);
        published = true;
        db.exec("COMMIT");
        began = false;
      } catch (error) {
        if (began) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore rollback error
          }
        }
        if (published) restorePreviousFile(root, fileRel, previousFile);
        if (error instanceof PrepStoreError) throw error;
        const msg = error instanceof Error ? error.message : "";
        if (/UNIQUE/i.test(msg)) {
          throw new PrepStoreError(
            409,
            "slug_conflict",
            "Another prep pack already owns that filename. Try again.",
          );
        }
        throw error;
      }

      if (backedUp) pruneBackups(root, slug);

      const detail = getPack(app.id);
      if (!detail) {
        throw new PrepStoreError(500, "pack_missing", "Built prep pack could not be loaded.");
      }
      return detail;
    });
  }

  async function patchPack(body: PrepPatchBody): Promise<PrepPackDetail> {
    return enqueue(async () => {
      ensureOpen();
      const root = resolveRealRoot(dataRoot);
      const app = loadApplication(body.applicationId);
      const effectiveId = app?.id ?? body.applicationId;
      const existing = loadPackRow(effectiveId);
      if (!existing) {
        throw new PrepStoreError(404, "pack_not_found", "Build a prep pack before editing it.");
      }
      if (existing.version !== body.expectedVersion) {
        throw new PrepStoreError(
          409,
          "version_conflict",
          "This prep pack changed in another tab. Load the latest version to review and reapply.",
        );
      }

      const nextChecklist =
        body.checklist !== undefined ? body.checklist : parseChecklist(existing.checklist_json);
      const nextNotes = body.customNotes !== undefined ? body.customNotes : existing.custom_notes;
      const nowIso = now().toISOString();

      let nextMarkdown: string | null = null;
      let needsBackup = false;
      if (body.markdown !== undefined) {
        const normalized = body.markdown.replace(/\r\n/g, "\n");
        nextMarkdown = syncChecklistAndNotesInMarkdown(normalized, nextChecklist, nextNotes);
        if (Buffer.byteLength(nextMarkdown, "utf8") > MAX_PREP_MARKDOWN_BYTES) {
          throw new PrepStoreError(
            413,
            "markdown_too_large",
            `Prep pack exceeds the ${MAX_PREP_MARKDOWN_BYTES} byte limit.`,
          );
        }
        needsBackup = true;
      } else {
        const currentMd = readExistingMarkdownStrict(root, existing.slug);
        if (currentMd !== null) {
          const synced = syncChecklistAndNotesInMarkdown(currentMd, nextChecklist, nextNotes);
          if (synced !== currentMd) {
            nextMarkdown = synced;
          }
        }
      }

      // Back up a direct markdown edit before touching the database.
      const previousFile =
        nextMarkdown !== null ? readExistingBytesStrict(root, existing.slug) : null;
      const backedUp =
        nextMarkdown !== null && needsBackup ? backupIfExists(root, existing.slug, nowIso) : false;
      // Every step between BEGIN and COMMIT is synchronous, so no other request can join this transaction.
      const nextVersion = existing.version + 1;
      let began = false;
      let published = false;
      try {
        db.exec("BEGIN IMMEDIATE");
        began = true;
        const res = db
          .prepare(
            `UPDATE prep_packs
             SET checklist_json = ?, custom_notes = ?, updated_at = ?, version = ?
             WHERE application_id = ? AND version = ?`,
          )
          .run(
            JSON.stringify(nextChecklist),
            nextNotes,
            nowIso,
            nextVersion,
            existing.application_id,
            existing.version,
          );
        if (res.changes !== 1) {
          throw new PrepStoreError(
            409,
            "version_conflict",
            "This prep pack changed in another tab. Load the latest version to review and reapply.",
          );
        }

        if (nextMarkdown !== null) {
          atomicWriteConfined(root, existing.file_rel, nextMarkdown, engineDir);
          published = true;
        }
        db.exec("COMMIT");
        began = false;
      } catch (error) {
        if (began) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore rollback error
          }
        }
        if (published) restorePreviousFile(root, existing.file_rel, previousFile);
        throw error;
      }

      if (backedUp) pruneBackups(root, existing.slug);

      const detail = getPack(existing.application_id);
      if (!detail) {
        throw new PrepStoreError(500, "pack_missing", "Updated prep pack could not be loaded.");
      }
      return detail;
    });
  }

  function getDownload(applicationId: string): { fileName: string; markdown: string } | null {
    const detail = getPack(applicationId);
    if (!detail || !detail.ready) return null;
    return {
      fileName: `interview-prep-${detail.slug}.md`,
      markdown: detail.markdown,
    };
  }

  return {
    listSummaries,
    getPack,
    buildPack,
    patchPack,
    getDownload,
  };
}
