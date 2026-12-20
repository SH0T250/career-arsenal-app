import { closeSync, fstatSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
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

function isInsideRootByIdentity(realRoot: string, realTarget: string): boolean {
  const rootId = fileIdentity(realRoot);
  let cursor = realTarget;
  for (;;) {
    if (sameIdentity(fileIdentity(cursor), rootId)) return true;
    const parent = dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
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
  let realFile: string;
  try {
    realFile = realpathSync(candidate);
  } catch (error) {
    if (isMissing(error)) return { kind: "missing" };
    return { kind: "error", message: "Could not read this workspace file." };
  }

  try {
    if (!isInsideRootByIdentity(realRoot, realFile)) {
      return { kind: "error", message: "File is outside the workspace." };
    }
  } catch (error) {
    if (isMissing(error)) return { kind: "missing" };
    return { kind: "error", message: "Could not verify the file location." };
  }

  let fd: number;
  try {
    fd = openForRead(realFile, true);
  } catch (error) {
    if (isMissing(error)) return { kind: "missing" };
    return { kind: "error", message: "Could not open this workspace file." };
  }

  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw notRegularFileError();
    }
    const updatedAt = Number.isFinite(stats.mtimeMs) ? new Date(stats.mtimeMs).toISOString() : null;
    if (allowTruncate) {
      const { buf, truncated } = readPrefixFromFd(fd, maxBytes);
      let text = buf.toString("utf8");
      if (truncated) {
        const lastNewline = text.lastIndexOf("\n");
        if (lastNewline > 0) text = text.slice(0, lastNewline);
      }
      return { kind: "ok", text, truncated, updatedAt };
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
 * Normalizes a profile URL to an allowlisted http(s) link. Bare host paths like
 * "github.com/jane" are normalized to https://. Rejects javascript:, data:, etc.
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
    raw = parseYaml(text);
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

/** Strips basic inline markdown formatting into clean plain text for textContent rendering. */
export function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/(^|\s)_([^_]+)_(?=\s|$|[.,;:!?])/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

function slugifyHeading(text: string, used: Map<string, number>): string {
  const base =
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "section";
  const count = used.get(base) ?? 0;
  used.set(base, count + 1);
  return count === 0 ? base : `${base}-${count + 1}`;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/** Parses a markdown document into safe structured blocks for DOM textContent rendering. */
export function parseMarkdownBlocks(rawText: string): {
  blocks: ProfileDocumentBlock[];
  headings: ProfileHeading[];
  wordCount: number;
  sectionCount: number;
} {
  const cleaned = rawText.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "");
  const lines = cleaned.split("\n");
  const blocks: ProfileDocumentBlock[] = [];
  const headings: ProfileHeading[] = [];
  const usedSlugs = new Map<string, number>();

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
        const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
        if (closeRe.test(nextLine.trim())) {
          i += 1;
          break;
        }
        codeLines.push(nextLine);
        i += 1;
      }
      blocks.push({ type: "code", language, text: codeLines.join("\n") });
      continue;
    }

    // ATX heading (# to ####, clamp deeper levels to 4)
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (headingMatch) {
      const rawLevel = headingMatch[1]?.length ?? 1;
      const level = (rawLevel <= 4 ? rawLevel : 4) as 1 | 2 | 3 | 4;
      const text = stripInlineMarkdown(headingMatch[2] ?? "");
      if (text.length > 0) {
        const id = slugifyHeading(text, usedSlugs);
        const heading: ProfileHeading = { level, text, id };
        headings.push(heading);
        blocks.push({ type: "heading", ...heading });
      }
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      blocks.push({ type: "rule" });
      i += 1;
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

    // Paragraph: collect contiguous non-blank plain lines
    const paraLines: string[] = [];
    while (i < lines.length) {
      const current = (lines[i] ?? "").trim();
      if (
        current.length === 0 ||
        /^(`{3,}|~{3,})/.test(current) ||
        /^#{1,6}\s+/.test(current) ||
        /^(?:---+|\*\*\*+|___+)$/.test(current) ||
        /^>\s?/.test(current) ||
        /^[-*+]\s+/.test(current) ||
        /^\d+\.\s+/.test(current)
      ) {
        break;
      }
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
    } else if (block.type === "code") {
      wordCount += countWords(block.text);
    }
  }

  const sectionCount = headings.filter((h) => h.level <= 2).length || headings.length;
  return { blocks, headings, wordCount, sectionCount };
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
    truncated: result.truncated,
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

  const filesLoaded = [config.present, cv.present, narrative.present, brief.present].filter(
    Boolean,
  ).length;

  return profileResponseSchema.parse({
    filesLoaded,
    filesTotal: 4,
    hasAnyFile: filesLoaded > 0,
    config,
    documents: { cv, narrative, brief },
  });
}
