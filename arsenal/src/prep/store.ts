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
import { buildPrepMarkdown } from "./builder.ts";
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
const MAX_LOCAL_SOURCE_BYTES = 256 * 1024;
const MAX_BACKUPS_PER_SLUG = 10;
const RETRY_DELAYS_MS = [15, 35, 75, 150] as const;
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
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
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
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

function readConfinedUtf8(root: string, relPath: string, maxBytes: number): string | null {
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
    const decoder = new TextDecoder("utf-8", { fatal: true });
    return decoder.decode(buf.subarray(0, offset)).replace(/^\uFEFF/, "");
  } catch (error) {
    if (error instanceof PrepStoreError) throw error;
    throw new PrepStoreError(400, "invalid_utf8", "File is not valid UTF-8 text.");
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

async function renameWithRetry(src: string, dest: string): Promise<void> {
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
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

async function atomicWriteConfined(
  root: string,
  relPath: string,
  content: string,
  engineDir?: string,
): Promise<void> {
  const bytes = Buffer.from(content, "utf8");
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
    await renameWithRetry(tmpPath, dest);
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

function safeListDir(root: string, relDir: string): string[] {
  try {
    const abs = assertNoSymlinkSegments(root, relDir);
    const st = lstatSync(abs);
    if (!st.isDirectory() || st.isSymbolicLink()) return [];
    return readdirSync(abs);
  } catch {
    return [];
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
    return out.length > 0 ? out : DEFAULT_CHECKLIST.map((item) => ({ ...item }));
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

function countBackupsForSlug(root: string, slug: string): number {
  const prefix = `${slug}-`;
  return safeListDir(root, PREP_BACKUPS_REL_DIR).filter(
    (name) => name.startsWith(prefix) && name.endsWith(".md"),
  ).length;
}

function pruneBackups(root: string, slug: string): void {
  const prefix = `${slug}-`;
  const files = safeListDir(root, PREP_BACKUPS_REL_DIR)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".md"))
    .sort();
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
    const trimmed = line.trim();
    const match =
      /^(target_roles|location|compensation_target|work_mode|seniority)\s*:\s*(.+)$/.exec(trimmed);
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

function findMatchingJd(root: string, slug: string, reportFile: string | null): string | null {
  const jdFiles = safeListDir(root, "jds").filter((name) => /\.(md|txt)$/i.test(name));
  const reportSlug = reportFile
    ? reportFile
        .replace(/^\d+-/, "")
        .replace(/\.(md|txt)$/i, "")
        .toLowerCase()
    : null;
  const candidates = [
    `${slug}.md`,
    `${slug}.txt`,
    ...(reportSlug ? [`${reportSlug}.md`, `${reportSlug}.txt`] : []),
  ];
  for (const name of candidates) {
    if (jdFiles.includes(name)) {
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
    .slice(0, 72);
  return stem && PREP_SLUG_RE.test(stem) ? stem : null;
}

function chooseSlug(
  db: Database,
  app: ApplicationRow,
  existingRow: PrepPackRow | undefined,
): string {
  if (existingRow && PREP_SLUG_RE.test(existingRow.slug)) {
    return existingRow.slug;
  }
  const preferred =
    slugFromReportFile(app.report_file) ?? makePrepSlug(app.company, app.role, app.id);
  const taken = db
    .prepare("SELECT application_id FROM prep_packs WHERE slug = ?")
    .get(preferred) as { application_id: string } | undefined;
  if (!taken || taken.application_id === app.id) return preferred;
  return makePrepSlug(app.company, `${app.role}-row${app.num}`, app.id);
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

  function readExistingMarkdown(root: string, slug: string): string | null {
    try {
      return readConfinedUtf8(root, `${PREP_REL_DIR}/${slug}.md`, MAX_PREP_MARKDOWN_BYTES);
    } catch {
      return null;
    }
  }

  function toSummary(row: PrepPackRow, root: string): PrepPackSummary {
    const checklist = parseChecklist(row.checklist_json);
    const md = readExistingMarkdown(root, row.slug);
    return {
      applicationId: row.application_id,
      slug: row.slug,
      company: row.company,
      role: row.role,
      fileRel: row.file_rel,
      ready: md !== null && md.trim().length > 0,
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
    for (const row of rows) {
      byAppId.set(row.application_id, toSummary(row, root));
    }

    // Also surface any hand-written interview-prep/<slug>.md matching an application
    const diskFiles = new Set(
      safeListDir(root, PREP_REL_DIR).filter(
        (name) => name.endsWith(".md") && name !== "story-bank.md",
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
        ].filter((s): s is string => Boolean(s));
        const matched = candidates.find((slug) => diskFiles.has(`${slug}.md`));
        if (!matched) continue;
        byAppId.set(app.id, {
          applicationId: app.id,
          slug: matched,
          company: app.company,
          role: app.role,
          fileRel: `${PREP_REL_DIR}/${matched}.md`,
          ready: true,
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
      const markdown = readExistingMarkdown(root, row.slug) ?? "";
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
    const candidates = [
      slugFromReportFile(app.report_file),
      makePrepSlug(app.company, app.role, app.id),
    ].filter((s): s is string => Boolean(s));
    for (const slug of candidates) {
      const markdown = readExistingMarkdown(root, slug);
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

  async function backupIfExists(root: string, slug: string, stamp: string): Promise<void> {
    const existing = readExistingMarkdown(root, slug);
    if (existing === null) return;
    const safeStamp = stamp.replace(/[^0-9A-Za-z]/g, "").slice(0, 16);
    const backupRel = `${PREP_BACKUPS_REL_DIR}/${slug}-${safeStamp}-${randomBytes(3).toString("hex")}.md`;
    await atomicWriteConfined(root, backupRel, existing, engineDir);
    pruneBackups(root, slug);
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
      const slug = chooseSlug(db, app, existingRow);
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

      const jdText = findMatchingJd(root, slug, app.report_file);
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

      await backupIfExists(root, slug, nowIso);
      await atomicWriteConfined(root, fileRel, built.markdown, engineDir);

      const nextVersion = (existingRow?.version ?? 0) + 1;
      db.prepare(
        `INSERT INTO prep_packs (
           application_id, slug, company, role, file_rel, sources_json, checklist_json,
           custom_notes, built_at, updated_at, version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(application_id) DO UPDATE SET
           slug = excluded.slug,
           company = excluded.company,
           role = excluded.role,
           file_rel = excluded.file_rel,
           sources_json = excluded.sources_json,
           checklist_json = excluded.checklist_json,
           custom_notes = excluded.custom_notes,
           built_at = excluded.built_at,
           updated_at = excluded.updated_at,
           version = excluded.version`,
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
          "This prep pack changed in another tab. Reload to get the latest version.",
        );
      }

      const nextChecklist =
        body.checklist !== undefined ? body.checklist : parseChecklist(existing.checklist_json);
      const nextNotes = body.customNotes !== undefined ? body.customNotes : existing.custom_notes;
      const nowIso = now().toISOString();

      if (body.markdown !== undefined) {
        const normalized = body.markdown.replace(/\r\n/g, "\n");
        if (Buffer.byteLength(normalized, "utf8") > MAX_PREP_MARKDOWN_BYTES) {
          throw new PrepStoreError(
            413,
            "markdown_too_large",
            `Prep pack exceeds the ${MAX_PREP_MARKDOWN_BYTES} byte limit.`,
          );
        }
        await backupIfExists(root, existing.slug, nowIso);
        await atomicWriteConfined(root, existing.file_rel, normalized, engineDir);
      }

      const nextVersion = existing.version + 1;
      db.prepare(
        `UPDATE prep_packs
         SET checklist_json = ?, custom_notes = ?, updated_at = ?, version = ?
         WHERE application_id = ? AND version = ?`,
      ).run(
        JSON.stringify(nextChecklist),
        nextNotes,
        nowIso,
        nextVersion,
        existing.application_id,
        existing.version,
      );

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
