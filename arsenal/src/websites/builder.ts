import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { websitesDirectorySchema, type WebsiteRow, type WebsitesDirectory } from "./schema.ts";
import { buildWebsitesXlsx } from "./xlsx.ts";

/**
 * Pure TypeScript builder for the Powerful Websites directory.
 * Produces anonymous data/websites-directory.{json,csv,xlsx}:
 * - Drops links to personal files, cloud folders, private workspaces, or loopback/private network hosts
 * - Strips tracking and affiliate query parameters
 * - Applies Chicago-style Title Case to names, categories, and link statuses
 */

const SENSITIVE_PARAM_RE =
  /^(token|access_token|id_token|refresh_token|key|api_key|apikey|sig|signature|auth|authorization|code|session|sessionid|session_id|invite|password|pwd|secret)$/i;

const TRACKING_PARAM_RE =
  /^(utm_.*|fpr|ref|trk|ad_id|wa_ref|md|di|fbclid|gclid|required_extension_.*)$/i;

const PRIVATE_PATH_CLOUD_HOSTS = new Set([
  "www.notion.com",
  "notion.com",
  "onedrive.live.com",
  "icloud.com",
  "www.icloud.com",
  "notion.so",
  "www.notion.so",
  "box.com",
  "www.box.com",
]);

const SMALL_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "but",
  "by",
  "for",
  "from",
  "in",
  "into",
  "nor",
  "of",
  "on",
  "or",
  "per",
  "the",
  "to",
  "vs",
  "via",
  "with",
  "van",
  "von",
  "der",
  "de",
]);

const BREAK_TOKENS = new Set(["\u2014", "\u2013", "-", "|"]);

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Returns true if a URL points to a personal file/cloud folder, private workspace,
 * loopback address, local network hostname, or private IP range.
 */
export function isPrivateUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const path = parsed.pathname.toLowerCase();

  // Loopback, unspecified, local mDNS, private/loopback IPv6, and RFC1918 / link-local IPv4
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    isPrivateIpv4(host)
  ) {
    return true;
  }
  // Single-label hosts (https://intranet/) are local network names, never public sites.
  if (!host.includes(".") && !host.startsWith("[") && !/^\d+$/.test(host)) return true;

  if (host.startsWith("[") && host.endsWith("]")) {
    const v6 = host.slice(1, -1);
    if (
      v6 === "::" ||
      v6 === "::1" ||
      /^fe[89ab]/.test(v6) ||
      v6.startsWith("64:ff9b:") ||
      v6.startsWith("fc") ||
      v6.startsWith("fd") ||
      v6.startsWith("::ffff:")
    ) {
      return true;
    }
  }

  // Personal Google Docs, Sheets, Slides, Forms, and Drive folders/files (with optional /u/<n>)
  if (
    host === "docs.google.com" &&
    /^\/(?:a\/[^/]+\/)?(document|spreadsheets|presentation|forms|file|drawings)(?:\/u\/\d+)?\/d\//.test(
      path,
    )
  ) {
    return true;
  }
  if (
    host === "drive.google.com" &&
    /^\/(?:a\/[^/]+\/)?(file|drive(?:\/u\/\d+)?\/folders|open(?:\/|$)|uc(?:\/|$))/.test(path)
  ) {
    return true;
  }

  if (host === "drive.usercontent.google.com") return true;
  if (host === "docs.google.com" && /^\/(?:a\/[^/]+\/)?(uc|open)(?:\/|$)/.test(path)) return true;

  // Shared Google Photos albums
  if (host === "photos.app.goo.gl") return true;
  if (host === "photos.google.com" && /^\/(share|album)(?:\/|$)/.test(path)) return true;

  // Personal Dropbox home and ElevenLabs studio projects
  if (
    (host === "dropbox.com" || host === "www.dropbox.com") &&
    /^(home|s|sh|scl)(?:\/|$)/.test(path.split("/").slice(1).join("/"))
  ) {
    return true;
  }
  if (host === "dropboxusercontent.com" || host.endsWith(".dropboxusercontent.com")) return true;
  if (host === "dl.dropbox.com") return true;
  if (host === "share.icloud.com") return true;
  if (host === "paper.dropbox.com" || host.endsWith(".paper.dropbox.com")) return true;
  if (host === "mega.nz" || host.endsWith(".mega.nz")) return true;
  if (host === "we.tl" || host === "wetransfer.com" || host.endsWith(".wetransfer.com")) {
    return true;
  }
  if (
    (host === "elevenlabs.io" || host === "www.elevenlabs.io") &&
    path.startsWith("/app/studio/")
  ) {
    return true;
  }

  // Hosts that are always personal/tenant-scoped
  if (
    host === "1drv.ms" ||
    host === "sharepoint.com" ||
    host.endsWith(".sharepoint.com") ||
    host.endsWith(".notion.site") ||
    (host.endsWith(".box.com") && host !== "www.box.com")
  ) {
    return true;
  }

  // Cloud/workspace hosts whose root homepage is public but non-root paths or query params are personal
  if (PRIVATE_PATH_CLOUD_HOSTS.has(host) && (path !== "/" || parsed.search !== "")) {
    return true;
  }

  return false;
}

/**
 * Title Case for names, categories, and statuses (Chicago style).
 * Words containing capitals, digits, dots, @, or / keep their spelling
 * (e.g. ChatGPT, AI, i10x, zty.pe, Levels.fyi, Built In Chicago).
 */
export function titleCase(raw: string): string {
  const tokens = raw.trim().split(/(\s+)/);
  const wordIndices: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] && !/^\s+$/.test(tokens[i]!)) wordIndices.push(i);
  }
  const out = [...tokens];
  let afterBreak = true;

  for (let n = 0; n < wordIndices.length; n++) {
    const i = wordIndices[n]!;
    const w = tokens[i]!;
    const isLast = n === wordIndices.length - 1;
    if (/[0-9.@/]/.test(w)) {
      out[i] = w;
    } else {
      const parts = w.split("-");
      out[i] = parts
        .map((p, k) => {
          if (!p || /[A-Z]/.test(p)) return p;
          const lower = p.toLowerCase();
          const forceCap = (k === 0 && (afterBreak || isLast)) || (k > 0 && k === parts.length - 1);
          if (SMALL_WORDS.has(lower) && !forceCap) return lower;
          return p.replace(
            /^([^A-Za-z]*)([a-z])/,
            (_, pre: string, ch: string) => pre + ch.toUpperCase(),
          );
        })
        .join("-");
    }
    afterBreak = BREAK_TOKENS.has(w) || w.endsWith(":");
  }

  return out.join("");
}

/**
 * Sanitizes a URL to https:// only and strips tracking/affiliate query parameters
 * (and fragments on YouTube URLs). Returns "" for invalid or non-https URLs.
 */
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"']+/gi;

/**
 * Scrubs URLs embedded in free text: private links are removed, and the rest are
 * reduced to clean https links (credentials dropped, tracking and sensitive parameters stripped).
 */
const SCHEME_RELATIVE_URL_IN_TEXT_RE = /(^|[^\w@./:-])(\/\/[^\s<>"']+)/gi;
const BARE_URL_IN_TEXT_RE = /(^|[^\w@./:-])((?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[^\s<>"']*)/gi;

/**
 * Scrubs URLs embedded in free text: private links are removed, and the rest are
 * reduced to clean https links (credentials dropped, tracking and sensitive parameters stripped).
 * Links written without a scheme (such as docs.google.com/document/d/...) are checked too;
 * a private bare link is removed, and a public bare link is left as written.
 * Scheme-relative links (//host/path) are checked as https links.
 */
export function scrubTextUrls(text: string): string {
  const withScheme = text.replace(URL_IN_TEXT_RE, (match) => {
    const trailingMatch = /[),.;:!?\]]+$/.exec(match);
    const trailing = trailingMatch ? trailingMatch[0] : "";
    const core = trailing ? match.slice(0, match.length - trailing.length) : match;
    if (isPrivateUrl(core)) return "[private link removed]" + trailing;
    const cleaned = cleanUrl(core);
    return (cleaned || "[link removed]") + trailing;
  });
  const withRelative = withScheme.replace(
    SCHEME_RELATIVE_URL_IN_TEXT_RE,
    (_match, lead: string, rel: string) => {
      const trailingMatch = /[),.;:!?\]]+$/.exec(rel);
      const trailing = trailingMatch ? trailingMatch[0] : "";
      const core = trailing ? rel.slice(0, rel.length - trailing.length) : rel;
      const absolute = "https:" + core;
      if (isPrivateUrl(absolute)) return lead + "[private link removed]" + trailing;
      const cleaned = cleanUrl(absolute);
      return lead + (cleaned ? cleaned.slice("https:".length) : "[link removed]") + trailing;
    },
  );
  return withRelative.replace(BARE_URL_IN_TEXT_RE, (match, lead: string, bare: string) => {
    const trailingMatch = /[),.;:!?\]]+$/.exec(bare);
    const trailing = trailingMatch ? trailingMatch[0] : "";
    const core = trailing ? bare.slice(0, bare.length - trailing.length) : bare;
    if (isPrivateUrl("https://" + core)) return lead + "[private link removed]" + trailing;
    return match;
  });
}

export function cleanUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }
  if (parsed.protocol !== "https:") return "";
  // Drop embedded credentials; a link that needs a login is not a clean public link.
  if (parsed.username || parsed.password) return "";
  const kept: [string, string][] = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    if (!TRACKING_PARAM_RE.test(k) && !SENSITIVE_PARAM_RE.test(k)) kept.push([k, v]);
  }
  parsed.search = "";
  for (const [k, v] of kept) {
    parsed.searchParams.append(k, v);
  }
  if (parsed.hostname.toLowerCase().includes("youtube")) {
    parsed.hash = "";
  }
  return parsed.href;
}

export interface RawWebsiteInput {
  category: string;
  name: string;
  does?: string | undefined;
  url?: string | undefined;
  notes?: string | undefined;
  noteLinks?: string[] | undefined;
  demo?: string | undefined;
  status?: string | undefined;
  checked?: string | undefined;
}

export interface BuildDirectoryResult {
  directory: WebsitesDirectory;
  dropped: string[];
}

export function buildDirectoryFromRows(
  inputs: readonly RawWebsiteInput[],
  options: { generated?: string } = {},
): BuildDirectoryResult {
  const rows: WebsiteRow[] = [];
  const dropped: string[] = [];

  for (const item of inputs) {
    const rawName = (item.name ?? "").trim();
    if (!rawName) continue;
    const rawUrl = (item.url ?? "").trim();
    const candidateUrl =
      rawUrl && !/^https?:\/\//i.test(rawUrl) && rawUrl.includes(".")
        ? "https://" + rawUrl
        : rawUrl;
    if (candidateUrl && isPrivateUrl(candidateUrl)) {
      dropped.push(rawName);
      continue;
    }
    const url = cleanUrl(candidateUrl);
    const noteLinks = (item.noteLinks ?? [])
      .filter((u) => typeof u === "string" && u.trim() && !isPrivateUrl(u))
      .map((u) => cleanUrl(u))
      .filter(Boolean);
    const demoRaw = (item.demo ?? "").trim();
    const demo = demoRaw && !isPrivateUrl(demoRaw) ? cleanUrl(demoRaw) : "";
    const notes = scrubTextUrls(
      (item.notes ?? "")
        .replace("Sensitive access parameters and tracking parameters removed where present.", "")
        .trim(),
    );

    rows.push({
      category: scrubTextUrls(titleCase(item.category || "General")),
      name: scrubTextUrls(titleCase(rawName)),
      does: scrubTextUrls((item.does ?? "").trim()),
      url,
      notes,
      noteLinks,
      demo,
      status: scrubTextUrls(titleCase(item.status || "Not Checked")),
      checked: scrubTextUrls((item.checked ?? "").trim()),
    });
  }

  const categories = [...new Set(rows.map((r) => r.category))].sort((a, b) => a.localeCompare(b));
  const generated = options.generated ?? new Date().toISOString().slice(0, 10);

  return {
    directory: websitesDirectorySchema.parse({ generated, categories, rows }),
    dropped,
  };
}

interface SheetsLinkCell {
  hyperlink?: string | undefined;
  textFormatRuns?:
    { format?: { link?: { uri?: string | undefined } | undefined } | undefined }[] | undefined;
}

/** Sheets values export: a values array of row arrays. */
const sheetsValuesSchema = z
  .object({
    range: z.string().optional(),
    majorDimension: z.string().optional(),
    values: z.array(z.array(z.unknown())),
  })
  .loose();

/** Reads the sheet name of an A1 range such as "Sheet1!A2:J40" or "'My Sheet'!A1", or null. */
function a1Sheet(range: string): string | null {
  const bang = range.lastIndexOf("!");
  if (bang <= 0) return null;
  let name = range.slice(0, bang).trim();
  if (name.startsWith("'") && name.endsWith("'") && name.length >= 2) {
    name = name.slice(1, -1).replace(/''/g, "'");
  }
  return name || null;
}

/**
 * Reads the first row and column (1-based) of an A1 range such as "Sheet1!A2:J40".
 * Returns null when the range has no explicit start cell.
 */
function a1Start(range: string): { row: number; column: number } | null {
  const bang = range.lastIndexOf("!");
  const cells = bang >= 0 ? range.slice(bang + 1) : range;
  const m = /^\$?([A-Za-z]+)\$?(\d+)/.exec(cells.trim());
  if (!m || !m[1] || !m[2]) return null;
  let column = 0;
  for (const ch of m[1].toUpperCase()) column = column * 26 + (ch.charCodeAt(0) - 64);
  return { row: Number(m[2]), column };
}

const sheetsLinkCellSchema = z
  .object({
    hyperlink: z.string().optional(),
    textFormatRuns: z
      .array(
        z
          .object({
            format: z
              .object({ link: z.object({ uri: z.string().optional() }).loose().optional() })
              .loose()
              .optional(),
          })
          .loose(),
      )
      .optional(),
  })
  .loose();

/** Sheets links export: sheets[0].data[0].rowData array. */
const sheetsLinksSchema = z
  .object({
    sheets: z
      .array(
        z
          .object({
            data: z
              .array(
                z
                  .object({
                    rowData: z.array(
                      z.object({ values: z.array(sheetsLinkCellSchema).optional() }).loose(),
                    ),
                  })
                  .loose(),
              )
              .min(1),
          })
          .loose(),
      )
      .min(1),
  })
  .loose();

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  throw new Error("values export contains a cell that is not text, a number, or a boolean.");
}

/**
 * Compatibility importer for the Google Sheets export shape (values.json + links.json).
 * Validates both export shapes, pairs rows by their original index before skipping
 * blank rows, and rejects imports that would produce no rows, so swapped or
 * malformed export files can never overwrite an existing directory with nothing.
 */
export function buildDirectoryFromSheetsExport(
  valuesExport: unknown,
  linksExport: unknown,
  options: { generated?: string } = {},
): BuildDirectoryResult {
  const valuesParsed = sheetsValuesSchema.safeParse(valuesExport);
  if (!valuesParsed.success) {
    throw new Error("values export is not a Sheets values export (missing values array).");
  }
  const linksParsed = sheetsLinksSchema.safeParse(linksExport);
  if (!linksParsed.success) {
    throw new Error(
      "links export is not a Sheets links export (missing sheets[0].data[0].rowData).",
    );
  }
  const vals = valuesParsed.data.values;
  const links = linksParsed.data.sheets[0]?.data?.[0]?.rowData ?? [];
  if (
    valuesParsed.data.majorDimension !== undefined &&
    valuesParsed.data.majorDimension !== "ROWS"
  ) {
    throw new Error("values export must use row orientation (majorDimension ROWS).");
  }
  const grid = linksParsed.data.sheets[0]?.data?.[0] as
    { startRow?: unknown; startColumn?: unknown } | undefined;
  const valuesSheet =
    valuesParsed.data.range === undefined ? null : a1Sheet(valuesParsed.data.range);
  const linksSheetRaw = (
    linksParsed.data.sheets[0] as { properties?: { title?: unknown } } | undefined
  )?.properties?.title;
  const linksSheet = typeof linksSheetRaw === "string" ? linksSheetRaw : null;
  if (
    valuesSheet !== null &&
    linksSheet !== null &&
    valuesSheet.toLowerCase() !== linksSheet.toLowerCase()
  ) {
    throw new Error(
      "values and links exports come from different sheets (" +
        valuesSheet +
        " and " +
        linksSheet +
        "). Export both from the same sheet.",
    );
  }

  const linksStartRow = typeof grid?.startRow === "number" ? grid.startRow + 1 : 1;
  const linksStartColumn = typeof grid?.startColumn === "number" ? grid.startColumn + 1 : 1;
  const valuesStart =
    valuesParsed.data.range === undefined ? null : a1Start(valuesParsed.data.range);
  const valuesStartRow = valuesStart?.row ?? 1;
  const valuesStartColumn = valuesStart?.column ?? 1;
  if (valuesStartRow !== linksStartRow || valuesStartColumn !== linksStartColumn) {
    throw new Error(
      "values and links exports start at different cells (values row " +
        String(valuesStartRow) +
        ", column " +
        String(valuesStartColumn) +
        "; links row " +
        String(linksStartRow) +
        ", column " +
        String(linksStartColumn) +
        "). Export both from the same range.",
    );
  }

  if (vals.length !== links.length) {
    throw new Error(
      "Row count mismatch between values (" +
        String(vals.length) +
        ") and links (" +
        String(links.length) +
        ").",
    );
  }

  const inputs: RawWebsiteInput[] = [];
  vals.forEach((row, idx) => {
    const padded = row.map(cellText);
    if (padded.length <= 1 || !(padded[1] ?? "").trim()) return;
    // Skip a header row (export range starting at A1) so it never becomes a bogus website.
    if (
      (padded[1] ?? "").trim().toLowerCase() === "website" &&
      (padded[0] ?? "").trim().toLowerCase() === "category"
    ) {
      return;
    }
    while (padded.length < 10) padded.push("");
    const cells = links[idx]?.values ?? [];
    const cell = (i: number): SheetsLinkCell => cells[i] ?? {};
    const fallback = (padded[3] ?? "").trim();
    const url =
      cell(2).hyperlink ||
      (!fallback ? "" : /^https?:\/\//i.test(fallback) ? fallback : "https://" + fallback);
    const noteLinks = (cell(3).textFormatRuns ?? [])
      .map((run) => run.format?.link?.uri ?? "")
      .filter(Boolean);
    inputs.push({
      category: padded[0] ?? "",
      name: padded[1] ?? "",
      does: padded[2] ?? "",
      url,
      notes: padded[4] ?? "",
      noteLinks,
      demo: cell(4).hyperlink ?? "",
      status: padded[7] ?? "",
      checked: padded[9] ?? "",
    });
  });

  const result = buildDirectoryFromRows(inputs, options);
  if (result.directory.rows.length === 0) {
    throw new Error(
      "Sheets import produced no website rows; refusing to write an empty directory.",
    );
  }
  return result;
}

function csvEscape(value: string): string {
  // Neutralize spreadsheet formula triggers including leading whitespace, tab, or CR.
  const safe = /^[\t\r]|^[\s]*[=+\-@]/.test(value) ? "'" + value : value;
  if (/[",\r\n]/.test(safe)) {
    return '"' + safe.replace(/"/g, '""') + '"';
  }
  return safe;
}

export function formatWebsitesCsv(rows: readonly WebsiteRow[]): string {
  const lines: string[] = [
    [
      "Category",
      "Website",
      "What It Does",
      "URL",
      "Notes",
      "Extra Links",
      "Demo",
      "Link Status",
      "Checked",
    ]
      .map(csvEscape)
      .join(","),
  ];
  for (const r of rows) {
    lines.push(
      [
        r.category,
        r.name,
        r.does,
        r.url,
        r.notes,
        r.noteLinks.join(" "),
        r.demo,
        r.status,
        r.checked,
      ]
        .map(csvEscape)
        .join(","),
    );
  }
  // UTF-8 BOM + CRLF matches Excel CSV expectations.
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

const OUTPUT_FILES = [
  "websites-directory.json",
  "websites-directory.csv",
  "websites-directory.xlsx",
] as const;

// Match the server read limits so a written file is always downloadable.
const MAX_OUTPUT_JSON_BYTES = 8 * 1024 * 1024;
const MAX_OUTPUT_DOWNLOAD_BYTES = 16 * 1024 * 1024;

function isUnderRoot(realRoot: string, child: string): boolean {
  const rel = relative(realRoot, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Ignore cleanup errors.
  }
}

const PUBLISH_LOCK_FILE = ".websites-directory.publish.lock";
const PUBLISH_LOCK_WAIT_MS = 30_000;
const PUBLISH_LOCK_STALE_MS = 5 * 60_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Serializes publication across processes with an exclusive lock file, so two imports
 * running at the same time can never interleave their renames. A lock left behind by a
 * crashed import is removed once it is older than five minutes.
 */
function acquirePublishLock(realDataDir: string): number {
  const lockPath = join(realDataDir, PUBLISH_LOCK_FILE);
  const deadline = Date.now() + PUBLISH_LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeSync(fd, String(process.pid) + "\n");
      return fd;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let released = false;
    try {
      const ls = lstatSync(lockPath);
      if (ls.isFile() && Date.now() - ls.mtimeMs > PUBLISH_LOCK_STALE_MS) {
        unlinkSync(lockPath);
        released = true;
      }
    } catch (err) {
      // Released between checks: retry at once. Any other error (for example a Windows
      // sharing violation) falls through to the deadline and the retry delay.
      released = (err as NodeJS.ErrnoException).code === "ENOENT";
    }
    if (released) continue;
    if (Date.now() > deadline) {
      throw new Error(
        "Another websites import is publishing to this data folder. Try again in a moment.",
      );
    }
    sleepSync(50);
  }
}

function releasePublishLock(realDataDir: string, fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Ignore close errors.
  }
  removeQuietly(join(realDataDir, PUBLISH_LOCK_FILE));
}

function assertRegularOrMissing(target: string, filename: string): void {
  try {
    const ls = lstatSync(target);
    if (ls.isSymbolicLink() || !ls.isFile()) {
      throw new Error("Refusing to overwrite non-regular file: " + filename);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
}

/**
 * Writes the JSON, CSV, and XLSX outputs as one publication:
 * 1. Stage every output as a temp file and check its size against the server limits.
 * 2. Copy existing outputs to backups.
 * 3. Rename each staged file into place; on any failure restore every backup so the
 *    three files never mix an old and a new directory (for example when a workbook
 *    is locked on Windows).
 */
export function writeWebsitesDirectory(dataRoot: string, directory: WebsitesDirectory): void {
  const validated = websitesDirectorySchema.parse(directory);
  const realRoot = realpathSync(resolve(dataRoot));
  const dataDir = join(realRoot, "data");
  mkdirSync(dataDir, { recursive: true });
  const realDataDir = realpathSync(dataDir);
  if (!isUnderRoot(realRoot, realDataDir)) {
    throw new Error("Data directory resolves outside data root.");
  }

  const lockFd = acquirePublishLock(realDataDir);
  try {
    const contents: (string | Buffer)[] = [
      JSON.stringify(validated, null, 2) + "\n",
      formatWebsitesCsv(validated.rows),
      buildWebsitesXlsx(validated.rows, validated.categories),
    ];
    const sizes = contents.map((c) =>
      typeof c === "string" ? Buffer.byteLength(c, "utf8") : c.length,
    );
    if ((sizes[0] ?? 0) > MAX_OUTPUT_JSON_BYTES) {
      throw new Error("websites-directory.json exceeds the 8 MB server limit.");
    }
    for (const i of [1, 2]) {
      if ((sizes[i] ?? 0) > MAX_OUTPUT_DOWNLOAD_BYTES) {
        throw new Error(OUTPUT_FILES[i] + " exceeds the 16 MB download limit.");
      }
    }

    const targets = OUTPUT_FILES.map((f) => join(realDataDir, f));
    targets.forEach((t, i) => assertRegularOrMissing(t, OUTPUT_FILES[i] ?? ""));

    const staged: string[] = [];
    const backups = new Map<number, string>();
    const published: number[] = [];
    try {
      contents.forEach((content, i) => {
        const tmp = join(realDataDir, "." + OUTPUT_FILES[i] + "." + randomUUID() + ".tmp");
        staged.push(tmp);
        if (typeof content === "string") {
          writeFileSync(tmp, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
        } else {
          writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
        }
      });

      targets.forEach((target, i) => {
        if (!existsSync(target)) return;
        const backup = join(realDataDir, "." + OUTPUT_FILES[i] + "." + randomUUID() + ".bak");
        copyFileSync(target, backup);
        backups.set(i, backup);
      });

      // Publish the downloads first and the JSON last. Readers rebuild downloads from the
      // JSON, so until the JSON is renamed they keep seeing the previous directory, and a
      // failure before that point never exposes a new JSON with old or missing downloads.
      for (const i of [1, 2, 0]) {
        const tmp = staged[i];
        const target = targets[i];
        if (!tmp || !target) continue;
        renameSync(tmp, target);
        published.push(i);
      }
      for (const tmp of staged) removeQuietly(tmp);
      staged.length = 0;
    } catch (err) {
      const unrestored: string[] = [];
      const unremoved: string[] = [];
      for (const i of published) {
        const target = targets[i];
        if (!target) continue;
        const backup = backups.get(i);
        try {
          if (backup) copyFileSync(backup, target);
          else unlinkSync(target);
        } catch {
          if (backup) unrestored.push(backup);
          else unremoved.push(OUTPUT_FILES[i] ?? target);
        }
      }
      for (const backup of unrestored) {
        for (const [i, path] of backups) if (path === backup) backups.delete(i);
      }
      if (unrestored.length > 0 || unremoved.length > 0) {
        const parts = ["Publishing the websites directory failed and rollback was incomplete."];
        if (unrestored.length > 0) {
          parts.push(
            "Some previous files could not be restored. Recovery copies were kept in the data folder: " +
              unrestored.map((b) => basename(b)).join(", ") +
              ".",
          );
        }
        if (unremoved.length > 0) {
          parts.push(
            "Some newly published files could not be removed, so the directory may be partial: " +
              unremoved.join(", ") +
              ".",
          );
        }
        throw new Error(parts.join(" "), { cause: err });
      }
      throw err;
    } finally {
      for (const tmp of staged) removeQuietly(tmp);
      for (const backup of backups.values()) removeQuietly(backup);
    }
  } finally {
    releasePublishLock(realDataDir, lockFd);
  }
}

/** Neutral, public, non-personal sample directory for tests and quick starts. */
export const SAMPLE_WEBSITE_ROWS: readonly RawWebsiteInput[] = [
  {
    category: "Job Boards",
    name: "Levels.fyi",
    does: "Verified compensation bands, leveling guides, and open roles across tech and engineering.",
    url: "https://www.levels.fyi/",
    notes: "Filter by location and level before negotiating.",
    noteLinks: ["https://www.levels.fyi/t/software-engineer"],
    demo: "",
    status: "Reachable",
    checked: "2026-12-18",
  },
  {
    category: "Job Boards",
    name: "Hiring Cafe",
    does: "Direct company career-page aggregator without duplicate staffing listings.",
    url: "https://hiring.cafe/",
    notes: "Strong remote and salary filter controls.",
    noteLinks: [],
    demo: "",
    status: "Reachable",
    checked: "2026-12-18",
  },
  {
    category: "AI Training & Data Work",
    name: "DataAnnotation",
    does: "Self-paced AI response evaluation and coding review tasks.",
    url: "https://www.dataannotation.tech/",
    notes: "Requires passing an initial qualification assessment.",
    noteLinks: [],
    demo: "",
    status: "Sign-in needed",
    checked: "2026-12-18",
  },
  {
    category: "Salary & Research",
    name: "Bureau of Labor Statistics",
    does: "Official occupational wage percentiles and regional employment outlook.",
    url: "https://www.bls.gov/oes/",
    notes: "Free public baseline for salary research.",
    noteLinks: [],
    demo: "",
    status: "Reachable",
    checked: "2026-12-18",
  },
  {
    category: "Resume & Interview Prep",
    name: "Tech Interview Handbook",
    does: "Open-source interview preparation guides, checklists, and behavioral templates.",
    url: "https://www.techinterviewhandbook.org/",
    notes: "Maintained by community engineers.",
    noteLinks: [],
    demo: "https://www.techinterviewhandbook.org/software-engineering-interview-guide/",
    status: "Reachable",
    checked: "2026-12-18",
  },
];
