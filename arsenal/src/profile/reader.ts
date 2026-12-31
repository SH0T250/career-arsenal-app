import { closeSync, fstatSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { parseDocument as parseYamlDocument } from "yaml";
import {
  notRegularFileError,
  openForRead,
  readBoundedFromFd,
  readPrefixFromFd,
} from "../applications/engine.ts";
import {
  profileResponseSchema,
  type ProfileArchetype,
  type ProfileConfig,
  type ProfileDocument,
  type ProfileDocumentBlock,
  type ProfileHeading,
  type ProfileLink,
  type ProfileProofPoint,
  type ProfileResponse,
} from "./schema.ts";

/** Maximum bytes read for config/profile.yml (256 KB). */
export const MAX_PROFILE_YAML_BYTES = 256 * 1024;

/** Maximum bytes read for each markdown profile document (256 KB). */
export const MAX_PROFILE_DOC_BYTES = 256 * 1024;

interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

function errorCode(error: unknown): string | undefined {
  try {
    const code = Reflect.get(Object(error), "code");
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function fileIdentity(path: string): FileIdentity {
  const stats = statSync(path, { bigint: true });
  return { dev: stats.dev, ino: stats.ino };
}

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function isInsideByText(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Checks that realTarget is inside realRoot using both lexical containment and
 * directory identity (walking ancestors to root). Filesystems that report inode
 * 0 fall back to strict lexical containment so inode 0 never causes a false match.
 */
function isInsideRootSafely(realRoot: string, realTarget: string): boolean {
  if (!isInsideByText(realRoot, realTarget)) return false;
  const rootId = fileIdentity(realRoot);
  if (rootId.ino === 0n) return true;
  let cursor = realTarget;
  for (;;) {
    const curId = fileIdentity(cursor);
    if (curId.ino !== 0n && sameIdentity(curId, rootId)) return true;
    const parent = dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
}

/** Decodes a possibly truncated UTF-8 buffer without leaving a broken trailing codepoint. */
function decodeUtf8Safe(buf: Buffer, truncated: boolean): string {
  let end = buf.length;
  if (truncated && end > 0) {
    // Walk back over any UTF-8 continuation bytes (10xxxxxx) at the tail.
    let i = end - 1;
    while (i >= 0 && ((buf[i] ?? 0) & 0xc0) === 0x80) i -= 1;
    if (i >= 0) {
      const lead = buf[i] ?? 0;
      const expectedLen =
        (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
      if (end - i < expectedLen) end = i;
    }
  }
  let text = buf.subarray(0, end).toString("utf8");
  if (truncated) {
    const lastNewline = text.lastIndexOf("\n");
    if (lastNewline > 0) text = text.slice(0, lastNewline);
  }
  return text;
}

type ConfinedReadResult =
  | { kind: "missing" }
  | { kind: "ok"; text: string; truncated: boolean; updatedAt: string | null }
  | { kind: "error"; message: string };

function readConfinedWorkspaceFile(
  realRoot: string | null,
  relativeSegments: readonly string[],
  maxBytes: number,
  allowTruncate: boolean,
): ConfinedReadResult {
  if (realRoot === null) return { kind: "missing" };
  const candidate = resolve(realRoot, ...relativeSegments);

  let realBefore: string;
  try {
    realBefore = realpathSync(candidate);
  } catch (error) {
    if (isMissing(error)) return { kind: "missing" };
    return { kind: "error", message: "Could not read this workspace file." };
  }

  try {
    if (!isInsideRootSafely(realRoot, realBefore)) {
      return { kind: "error", message: "File is outside the workspace." };
    }
  } catch (error) {
    if (isMissing(error)) return { kind: "missing" };
    return { kind: "error", message: "Could not verify the file location." };
  }

  try {
    if (!lstatSync(realBefore).isFile()) {
      return { kind: "error", message: "Expected a regular file in the workspace." };
    }
  } catch (error) {
    if (isMissing(error)) return { kind: "missing" };
    return { kind: "error", message: "Could not inspect this workspace file." };
  }

  let fd: number;
  try {
    fd = openForRead(realBefore, true);
  } catch (error) {
    if (isMissing(error)) return { kind: "missing" };
    return { kind: "error", message: "Could not open this workspace file." };
  }

  try {
    const fdStats = fstatSync(fd, { bigint: true });
    if (!fdStats.isFile()) {
      throw notRegularFileError();
    }

    // Re-verify confinement, path stability, and descriptor identity after opening.
    const realAfter = realpathSync(candidate);
    if (realAfter !== realBefore || !isInsideRootSafely(realRoot, realAfter)) {
      return { kind: "error", message: "File is outside the workspace." };
    }
    const afterStats = statSync(realAfter, { bigint: true });
    if (
      fdStats.ino === 0n || afterStats.ino === 0n
        ? fdStats.size !== afterStats.size || fdStats.mtimeMs !== afterStats.mtimeMs
        : fdStats.dev !== afterStats.dev || fdStats.ino !== afterStats.ino
    ) {
      return { kind: "error", message: "Workspace file changed while reading." };
    }

    const mtimeMs = Number(fdStats.mtimeMs);
    const updatedAt = Number.isFinite(mtimeMs) ? new Date(mtimeMs).toISOString() : null;
    if (allowTruncate) {
      const { buf, truncated } = readPrefixFromFd(fd, maxBytes);
      return { kind: "ok", text: decodeUtf8Safe(buf, truncated), truncated, updatedAt };
    }
    const buf = readBoundedFromFd(fd, maxBytes);
    return { kind: "ok", text: buf.toString("utf8"), truncated: false, updatedAt };
  } catch (error) {
    const code = errorCode(error);
    if (code === "EFBIG") {
      return { kind: "error", message: "File exceeds the 256 KB display limit." };
    }
    if (code === "ENOTFILE") {
      return { kind: "error", message: "Expected a regular file in the workspace." };
    }
    if (isMissing(error)) {
      return { kind: "missing" };
    }
    return { kind: "error", message: "Could not read this workspace file." };
  } finally {
    closeSync(fd);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const text = asNonEmptyString(item);
    if (text !== null) out.push(text);
  }
  return out;
}

/**
 * Normalizes a profile URL to an allowlisted http(s) link without embedded
 * credentials. Bare host paths like "github.com/jane" are normalized to
 * https://. Rejects javascript:, data:, and userinfo-bearing URLs.
 */
export function sanitizeExternalUrl(raw: unknown): string | null {
  const text = asNonEmptyString(raw);
  if (text === null) return null;
  if (/\s/.test(text)) return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)
    ? text
    : text.includes(".")
      ? `https://${text}`
      : null;
  if (candidate === null) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    for (const key of parsed.searchParams.keys()) {
      if (/^(?:pass(?:word|wd)?|pwd|secret|token|access_token|api_?key|auth|key)$/i.test(key)) {
        return null;
      }
    }
    if (
      /(?:^|[&#])(?:pass(?:word|wd)?|pwd|secret|token|access_token|api_?key)=/i.test(parsed.hash)
    ) {
      return null;
    }
    if (!parsed.hostname || !parsed.hostname.includes(".")) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function emptyConfig(
  present: boolean,
  readable: boolean,
  parseError: string | null,
  updatedAt: string | null,
): ProfileConfig {
  return {
    path: "config/profile.yml",
    present,
    readable,
    parseError,
    updatedAt,
    identity: {
      name: null,
      title: null,
      email: null,
      phone: null,
      location: null,
      timezone: null,
      yearsOfExperience: null,
      visaStatus: null,
      authorizedIn: [],
      needsSponsorship: null,
      outputLanguage: null,
      links: [],
    },
    targetRoles: {
      primary: [],
      archetypes: [],
    },
    compensation: {
      targetRange: null,
      min: null,
      max: null,
      currency: null,
      minimum: null,
      locationFlexibility: null,
    },
    narrative: {
      headline: null,
      summary: null,
      superpowers: [],
      proofPoints: [],
    },
  };
}

function parseProfileConfigYaml(text: string, updatedAt: string | null): ProfileConfig {
  let raw: unknown;
  try {
    const doc = parseYamlDocument(text, { logLevel: "silent" });
    if (doc.errors.length > 0) {
      return emptyConfig(
        true,
        false,
        "Could not parse config/profile.yml as valid YAML.",
        updatedAt,
      );
    }
    raw = doc.toJS();
  } catch {
    return emptyConfig(true, false, "Could not parse config/profile.yml as valid YAML.", updatedAt);
  }

  if (raw === null || raw === undefined) {
    return emptyConfig(true, true, null, updatedAt);
  }

  const root = asRecord(raw);
  if (root === null) {
    return emptyConfig(
      true,
      false,
      "Expected config/profile.yml to contain key-value settings.",
      updatedAt,
    );
  }

  const candidate = asRecord(root.candidate);
  const locationObj = asRecord(root.location);
  const languageObj = asRecord(root.language);
  const salaryObj = asRecord(root.salary_target);
  const compObj = asRecord(root.compensation);
  const narrativeObj = asRecord(root.narrative);
  const targetRolesObj = asRecord(root.target_roles);

  const city = asNonEmptyString(locationObj?.city);
  const country = asNonEmptyString(locationObj?.country);
  const composedLocation = city && country ? `${city}, ${country}` : (city ?? country ?? null);

  const links: ProfileLink[] = [];
  const linkSources: readonly [string, unknown][] = [
    ["LinkedIn", candidate?.linkedin ?? root.linkedin],
    ["GitHub", candidate?.github ?? root.github],
    [
      "Portfolio",
      candidate?.portfolio_url ?? candidate?.portfolio ?? root.portfolio_url ?? root.website,
    ],
    ["X", candidate?.twitter ?? root.twitter],
  ];
  for (const [label, value] of linkSources) {
    const url = sanitizeExternalUrl(value);
    if (url !== null) links.push({ label, url });
  }

  const primaryRoles = Array.isArray(root.target_roles)
    ? asStringList(root.target_roles)
    : asStringList(targetRolesObj?.primary);

  const archetypes: ProfileArchetype[] = [];
  if (Array.isArray(targetRolesObj?.archetypes)) {
    for (const entry of targetRolesObj.archetypes) {
      const rec = asRecord(entry);
      const name = asNonEmptyString(rec?.name);
      if (name === null) continue;
      archetypes.push({
        name,
        level: asNonEmptyString(rec?.level),
        fit: asNonEmptyString(rec?.fit),
      });
    }
  }

  const proofPoints: ProfileProofPoint[] = [];
  if (Array.isArray(narrativeObj?.proof_points)) {
    for (const entry of narrativeObj.proof_points) {
      const rec = asRecord(entry);
      const name = asNonEmptyString(rec?.name);
      if (name === null) continue;
      proofPoints.push({
        name,
        url: sanitizeExternalUrl(rec?.url),
        heroMetric: asNonEmptyString(rec?.hero_metric),
      });
    }
  }

  const summary =
    asNonEmptyString(root.narrative) ??
    asNonEmptyString(narrativeObj?.exit_story) ??
    asNonEmptyString(narrativeObj?.summary);

  return {
    path: "config/profile.yml",
    present: true,
    readable: true,
    parseError: null,
    updatedAt,
    identity: {
      name:
        asNonEmptyString(candidate?.full_name) ??
        asNonEmptyString(candidate?.name) ??
        asNonEmptyString(root.name),
      title: asNonEmptyString(candidate?.title) ?? asNonEmptyString(root.title),
      email: asNonEmptyString(candidate?.email) ?? asNonEmptyString(root.email),
      phone: asNonEmptyString(candidate?.phone) ?? asNonEmptyString(root.phone),
      location:
        asNonEmptyString(candidate?.location) ??
        asNonEmptyString(root.location) ??
        composedLocation,
      timezone:
        asNonEmptyString(locationObj?.timezone) ??
        asNonEmptyString(candidate?.timezone) ??
        asNonEmptyString(root.timezone),
      yearsOfExperience: asFiniteNumber(candidate?.years_of_experience ?? root.years_of_experience),
      visaStatus: asNonEmptyString(locationObj?.visa_status),
      authorizedIn: asStringList(locationObj?.authorized_in),
      needsSponsorship: asBoolean(locationObj?.needs_sponsorship),
      outputLanguage: asNonEmptyString(languageObj?.output),
      links,
    },
    targetRoles: {
      primary: primaryRoles,
      archetypes,
    },
    compensation: {
      targetRange: asNonEmptyString(compObj?.target_range),
      min: asFiniteNumber(salaryObj?.min ?? compObj?.min),
      max: asFiniteNumber(salaryObj?.max ?? compObj?.max),
      currency: asNonEmptyString(salaryObj?.currency ?? compObj?.currency),
      minimum: asNonEmptyString(compObj?.minimum),
      locationFlexibility: asNonEmptyString(compObj?.location_flexibility),
    },
    narrative: {
      headline: asNonEmptyString(narrativeObj?.headline),
      summary,
      superpowers: asStringList(narrativeObj?.superpowers),
      proofPoints,
    },
  };
}

/**
 * Strips inline markdown links and images in linear O(n) time without
 * backtracking regexes.
 */
function stripInlineLinks(input: string): string {
  let out = "";
  let i = 0;
  let nextCloseBracket = -2;
  let nextCloseParen = -2;
  while (i < input.length) {
    const ch = input[i];
    const isImage = ch === "!" && input[i + 1] === "[";
    if (isImage || ch === "[") {
      const labelStart = isImage ? i + 2 : i + 1;
      if (nextCloseBracket !== -1 && nextCloseBracket < labelStart) {
        nextCloseBracket = input.indexOf("]", labelStart);
      }
      if (nextCloseBracket !== -1 && input[nextCloseBracket + 1] === "(") {
        const urlStart = nextCloseBracket + 2;
        if (nextCloseParen !== -1 && nextCloseParen < urlStart) {
          nextCloseParen = input.indexOf(")", urlStart);
        }
        if (nextCloseParen !== -1) {
          out += input.slice(labelStart, nextCloseBracket);
          i = nextCloseParen + 1;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Strips paired delimiter spans (e.g. `, **, __, *) in linear O(n) time. */
function stripPairedDelimiter(input: string, delim: string): string {
  let out = "";
  let i = 0;
  const len = delim.length;
  while (i < input.length) {
    if (input.startsWith(delim, i)) {
      const close = input.indexOf(delim, i + len);
      if (close === -1) {
        out += input.slice(i);
        break;
      }
      if (close > i + len) {
        out += input.slice(i + len, close);
        i = close + len;
        continue;
      }
    }
    out += input[i];
    i += 1;
  }
  return out;
}

/** Strips basic inline markdown formatting into clean plain text in linear time. */
export function stripInlineMarkdown(text: string): string {
  let out = stripInlineLinks(text);
  out = stripPairedDelimiter(out, "`");
  out = stripPairedDelimiter(out, "**");
  out = stripPairedDelimiter(out, "__");
  out = stripPairedDelimiter(out, "*");
  out = out.replace(/(^|\s)_([^_\s][^_]*?)_(?=\s|$|[.,;:!?])/g, "$1$2");
  return out.replace(/\s+/g, " ").trim();
}

function slugifyHeading(
  text: string,
  usedIds: Set<string>,
  nextSuffix: Map<string, number>,
): string {
  const base =
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "section";
  if (!usedIds.has(base)) {
    usedIds.add(base);
    nextSuffix.set(base, 2);
    return base;
  }
  let suffix = nextSuffix.get(base) ?? 2;
  while (usedIds.has(`${base}-${suffix}`)) suffix += 1;
  nextSuffix.set(base, suffix + 1);
  const id = `${base}-${suffix}`;
  usedIds.add(id);
  return id;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/** Parses an ATX heading line without backtracking regexes. */
function parseHeadingLine(trimmed: string): { level: 1 | 2 | 3 | 4; text: string } | null {
  let hashes = 0;
  while (hashes < trimmed.length && hashes < 7 && trimmed[hashes] === "#") hashes += 1;
  if (hashes === 0 || hashes > 6) return null;
  const sep = trimmed[hashes];
  if (sep !== " " && sep !== "\t") return null;
  let body = trimmed.slice(hashes + 1).trim();
  // Strip optional closing ATX hashes if preceded by whitespace or entire body is hashes.
  let end = body.length;
  while (end > 0 && body[end - 1] === "#") end -= 1;
  if (end < body.length && (end === 0 || body[end - 1] === " " || body[end - 1] === "\t")) {
    body = body.slice(0, end).trim();
  }
  const text = stripInlineMarkdown(body);
  if (text.length === 0) return null;
  const level = (hashes <= 4 ? hashes : 4) as 1 | 2 | 3 | 4;
  return { level, text };
}

function isTableSeparatorLine(trimmed: string): boolean {
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return false;
  return cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

const MAX_TABLE_COLUMNS = 32;
const MAX_TABLE_CELLS = 2000;

function splitTableRow(trimmed: string): string[] {
  let line = trimmed;
  if (line.startsWith("|")) line = line.slice(1);
  if (line.endsWith("|") && !line.endsWith("\\|")) line = line.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let idx = 0; idx < line.length; idx += 1) {
    if (line[idx] === "\\" && line[idx + 1] === "|") {
      current += "|";
      idx += 1;
      continue;
    }
    if (line[idx] === "|") {
      cells.push(stripInlineMarkdown(current.trim()));
      current = "";
      if (cells.length >= MAX_TABLE_COLUMNS) return cells;
      continue;
    }
    current += line[idx];
  }
  cells.push(stripInlineMarkdown(current.trim()));
  return cells;
}

function isHorizontalRule(trimmed: string): boolean {
  return /^(?:---+|\*\*\*+|___+)$/.test(trimmed);
}

function isBlockStart(trimmed: string, nextTrimmed: string | undefined): boolean {
  if (trimmed.length === 0) return true;
  if (/^(`{3,}|~{3,})/.test(trimmed)) return true;
  if (parseHeadingLine(trimmed) !== null) return true;
  if (isHorizontalRule(trimmed)) return true;
  if (/^>\s?/.test(trimmed)) return true;
  if (/^[-*+]\s+/.test(trimmed)) return true;
  if (/^\d+\.\s+/.test(trimmed)) return true;
  if (trimmed.includes("|") && nextTrimmed !== undefined && isTableSeparatorLine(nextTrimmed)) {
    return true;
  }
  return false;
}

/**
 * Strips closed HTML comments and any unfinished trailing HTML comment (such as
 * a comment cut mid-way by preview truncation).
 */
function stripHtmlComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("<!--", i);
    if (open === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, open);
    const close = text.indexOf("-->", open + 4);
    if (close === -1) break;
    i = close + 3;
  }
  return out;
}

/** Parses a markdown document into safe structured blocks for DOM textContent rendering. */
export function parseMarkdownBlocks(rawText: string): {
  blocks: ProfileDocumentBlock[];
  headings: ProfileHeading[];
  wordCount: number;
  sectionCount: number;
  tableTruncated: boolean;
} {
  const normalized = rawText.replace(/\r\n?|\u2028|\u2029/g, "\n");
  const cleaned = stripHtmlComments(normalized);
  const lines = cleaned.split("\n");
  const blocks: ProfileDocumentBlock[] = [];
  const headings: ProfileHeading[] = [];
  const usedIds = new Set<string>();
  const nextSuffix = new Map<string, number>();
  let totalTableCells = 0;
  let tableTruncated = false;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^(`{3,}|~{3,})\s*([a-zA-Z0-9_+-]*)/.exec(trimmed);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]?.[0] ?? "`";
      const fenceLen = fenceMatch[1]?.length ?? 3;
      const language = fenceMatch[2] ? fenceMatch[2] : null;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        const nextTrim = nextLine.trim();
        let count = 0;
        while (count < nextTrim.length && nextTrim[count] === fenceChar) count += 1;
        if (count >= fenceLen && nextTrim.slice(count).trim().length === 0) {
          i += 1;
          break;
        }
        codeLines.push(nextLine);
        i += 1;
      }
      blocks.push({ type: "code", language, text: codeLines.join("\n") });
      continue;
    }

    // ATX heading
    const headingParsed = parseHeadingLine(trimmed);
    if (headingParsed !== null) {
      const id = slugifyHeading(headingParsed.text, usedIds, nextSuffix);
      const heading: ProfileHeading = { level: headingParsed.level, text: headingParsed.text, id };
      headings.push(heading);
      blocks.push({ type: "heading", ...heading });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(trimmed)) {
      blocks.push({ type: "rule" });
      i += 1;
      continue;
    }

    // Pipe table (header + separator + data rows)
    const nextTrimmed = (lines[i + 1] ?? "").trim();
    if (trimmed.includes("|") && isTableSeparatorLine(nextTrimmed)) {
      const headers = splitTableRow(trimmed).slice(0, MAX_TABLE_COLUMNS);
      const rows: string[][] = [];
      totalTableCells += headers.length;
      i += 2;
      while (i < lines.length) {
        const rowLine = (lines[i] ?? "").trim();
        if (
          rowLine.length === 0 ||
          !rowLine.includes("|") ||
          parseHeadingLine(rowLine) !== null ||
          isHorizontalRule(rowLine) ||
          /^(`{3,}|~{3,})/.test(rowLine)
        ) {
          break;
        }
        if (totalTableCells + headers.length <= MAX_TABLE_CELLS) {
          const cells = splitTableRow(rowLine);
          const normalizedRow = headers.map((_, idx) => cells[idx] ?? "");
          rows.push(normalizedRow);
          totalTableCells += headers.length;
        } else {
          tableTruncated = true;
        }
        i += 1;
      }
      if (headers.length > 0) blocks.push({ type: "table", headers, rows });
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test((lines[i] ?? "").trim())) {
        quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i += 1;
      }
      const text = stripInlineMarkdown(quoteLines.join(" "));
      if (text.length > 0) blocks.push({ type: "quote", text });
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? "").trim())) {
        const item = stripInlineMarkdown((lines[i] ?? "").trim().replace(/^[-*+]\s+/, ""));
        if (item.length > 0) items.push(item);
        i += 1;
      }
      if (items.length > 0) blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        const item = stripInlineMarkdown((lines[i] ?? "").trim().replace(/^\d+\.\s+/, ""));
        if (item.length > 0) items.push(item);
        i += 1;
      }
      if (items.length > 0) blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    // Paragraph: always advance at least one line to guarantee termination.
    const startIdx = i;
    const paraLines: string[] = [];
    while (i < lines.length) {
      const current = (lines[i] ?? "").trim();
      const upcoming = i + 1 < lines.length ? (lines[i + 1] ?? "").trim() : undefined;
      if (i > startIdx && isBlockStart(current, upcoming)) break;
      paraLines.push(current);
      i += 1;
    }
    const text = stripInlineMarkdown(paraLines.join(" "));
    if (text.length > 0) blocks.push({ type: "paragraph", text });
  }

  let wordCount = 0;
  for (const block of blocks) {
    if (block.type === "heading" || block.type === "paragraph" || block.type === "quote") {
      wordCount += countWords(block.text);
    } else if (block.type === "list") {
      for (const item of block.items) wordCount += countWords(item);
    } else if (block.type === "table") {
      for (const header of block.headers) wordCount += countWords(header);
      for (const row of block.rows) {
        for (const cell of row) wordCount += countWords(cell);
      }
    } else if (block.type === "code") {
      wordCount += countWords(block.text);
    }
  }

  const sectionCount = headings.filter((h) => h.level <= 2).length || headings.length;
  return { blocks, headings, wordCount, sectionCount, tableTruncated };
}

function readMarkdownDocument(
  realRoot: string | null,
  relativePath: string,
  segments: readonly string[],
): ProfileDocument {
  const result = readConfinedWorkspaceFile(realRoot, segments, MAX_PROFILE_DOC_BYTES, true);
  if (result.kind === "missing") {
    return {
      path: relativePath,
      present: false,
      readable: false,
      error: null,
      truncated: false,
      updatedAt: null,
      wordCount: 0,
      sectionCount: 0,
      headings: [],
      blocks: [],
    };
  }
  if (result.kind === "error") {
    return {
      path: relativePath,
      present: true,
      readable: false,
      error: result.message,
      truncated: false,
      updatedAt: null,
      wordCount: 0,
      sectionCount: 0,
      headings: [],
      blocks: [],
    };
  }
  const parsed = parseMarkdownBlocks(result.text);
  return {
    path: relativePath,
    present: true,
    readable: true,
    error: null,
    truncated: result.truncated || parsed.tableTruncated,
    updatedAt: result.updatedAt,
    wordCount: parsed.wordCount,
    sectionCount: parsed.sectionCount,
    headings: parsed.headings,
    blocks: parsed.blocks,
  };
}

/** Reads the workspace profile files under dataRoot and returns a Zod-validated snapshot. */
export function readWorkspaceProfile(dataRoot: string): ProfileResponse {
  let realRoot: string | null;
  try {
    realRoot = realpathSync(dataRoot);
  } catch {
    realRoot = null;
  }

  const yamlResult = readConfinedWorkspaceFile(
    realRoot,
    ["config", "profile.yml"],
    MAX_PROFILE_YAML_BYTES,
    false,
  );
  const config: ProfileConfig =
    yamlResult.kind === "missing"
      ? emptyConfig(false, false, null, null)
      : yamlResult.kind === "error"
        ? emptyConfig(true, false, yamlResult.message, null)
        : parseProfileConfigYaml(yamlResult.text, yamlResult.updatedAt);

  const cv = readMarkdownDocument(realRoot, "cv.md", ["cv.md"]);
  const narrative = readMarkdownDocument(realRoot, "modes/_profile.md", ["modes", "_profile.md"]);
  const brief = readMarkdownDocument(realRoot, "modes/_brief.md", ["modes", "_brief.md"]);

  const filesLoaded = [config.readable, cv.readable, narrative.readable, brief.readable].filter(
    Boolean,
  ).length;
  const hasAnyFile = config.present || cv.present || narrative.present || brief.present;

  return profileResponseSchema.parse({
    filesLoaded,
    filesTotal: 4,
    hasAnyFile,
    config,
    documents: { cv, narrative, brief },
  });
}
