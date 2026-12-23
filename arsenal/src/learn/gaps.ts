import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import type { LearnGapTier } from "./schema.ts";

export interface RawSkillGap {
  skill: string;
  postings: number;
  tier: LearnGapTier;
}

const MAX_REPORT_BYTES = 256 * 1024;
const MAX_CV_BYTES = 512 * 1024;
const MAX_GAPS_RETURNED = 12;

interface CacheEntry {
  fingerprint: string;
  gaps: RawSkillGap[];
}

const gapCache = new Map<string, CacheEntry>();

const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;

/**
 * Descriptor-verified confined file reader. Resolves realpath inside realRoot,
 * opens with O_NOFOLLOW when available, verifies fstat is a regular file within
 * maxBytes and matches the resolved path identity (dev + ino).
 */
export function readConfinedFileText(
  realRoot: string,
  candidatePath: string,
  maxBytes: number,
): { text: string; mtimeMs: number } | null {
  let real: string;
  try {
    const ls = lstatSync(candidatePath);
    if (!ls.isFile() && !ls.isSymbolicLink()) return null;
    real = realpathSync(candidatePath);
    if (real !== realRoot && !real.startsWith(realRoot + sep)) return null;
  } catch {
    return null;
  }

  let fd: number | null = null;
  try {
    const expected = statSync(real);
    if (!expected.isFile() || expected.size > maxBytes) return null;
    fd = openSync(real, constants.O_RDONLY | NOFOLLOW_FLAG);
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.size > maxBytes) return null;
    if (actual.dev !== expected.dev || actual.ino !== expected.ino) return null;
    const text = readFileSync(fd, "utf8");
    return { text, mtimeMs: actual.mtimeMs };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function normalizeSkillKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9+#./\s-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanSkillLabel(raw: string): string {
  let s = raw
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[-*•]\s+/, "")
    .trim();
  const colonIdx = s.indexOf(":");
  if (colonIdx > 1 && colonIdx < 50) {
    s = s.slice(0, colonIdx).trim();
  }
  s = s.replace(/\s+/g, " ").trim();
  if (s.length > 60) return "";
  return s;
}

function isIgnorableSkill(label: string): boolean {
  if (!label || label.length < 2) return true;
  if (
    /^(none|n\/a|na|unknown|tbd|gap|skill|requirement|status|notes|severity|mitigation|interview risk|hard stop|soft gap)$/i.test(
      label,
    )
  ) {
    return true;
  }
  if (/^[-|:\s]+$/.test(label)) return true;
  // Skip prose sentences (more than 6 words or ending in sentence punctuation).
  if (label.split(/\s+/).length > 6 || /[.!?]$/.test(label)) return true;
  return false;
}

/**
 * Extracts gap skill names from a single evaluation report markdown string.
 * Supports:
 * 1. Machine Summary fenced YAML block (bounded to that section)
 * 2. Markdown ## Gaps / ## Skill Gaps / ### Gaps bullet lists or markdown tables
 */
export function extractReportGaps(markdown: string): string[] {
  const found = new Map<string, string>();
  const add = (raw: string): void => {
    const label = cleanSkillLabel(raw);
    if (isIgnorableSkill(label)) return;
    const key = normalizeSkillKey(label);
    if (!key || key.length < 2) return;
    if (!found.has(key)) found.set(key, label);
  };

  // 1. Machine Summary YAML block bounded to the Machine Summary section only
  const sectionMatch = /(?:^|\r?\n)##\s*Machine Summary\b([\s\S]*?)(?=\r?\n##\s|$)/i.exec(markdown);
  if (sectionMatch?.[1]) {
    const yamlMatch = /```ya?ml\s*([\s\S]*?)```/i.exec(sectionMatch[1]);
    if (yamlMatch?.[1]) {
      try {
        const parsed: unknown = parseYaml(yamlMatch[1]);
        if (parsed && typeof parsed === "object") {
          const obj = parsed as Record<string, unknown>;
          for (const field of ["hard_stops", "soft_gaps", "gaps", "missing_skills"]) {
            const val = obj[field];
            if (Array.isArray(val)) {
              for (const item of val) {
                if (typeof item === "string") add(item);
                else if (
                  item &&
                  typeof item === "object" &&
                  "skill" in item &&
                  typeof item.skill === "string"
                ) {
                  add(item.skill);
                }
              }
            }
          }
        }
      } catch {
        // Ignore malformed YAML in a single report.
      }
    }
  }

  // 2. Markdown Gaps section (bullets or first column of a markdown table)
  const lines = markdown.split(/\r?\n/);
  let inGapSection = false;
  for (const line of lines) {
    const heading = /^(#{2,4})\s+(.+)$/.exec(line);
    if (heading?.[2]) {
      const title = heading[2].trim().toLowerCase();
      inGapSection = /\b(gap|gaps|missing skills?|skill gaps?)\b/.test(title);
      continue;
    }
    if (!inGapSection) continue;
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
    if (bullet?.[1]) {
      add(bullet[1]);
      continue;
    }
    const row = /^\s*\|\s*([^|]+)\|/.exec(line);
    if (row?.[1]) {
      const cell = row[1].trim();
      if (!/^[-:\s]+$/.test(cell)) add(cell);
    }
  }

  return [...found.values()];
}

function classifyTier(postings: number, totalReports: number): LearnGapTier {
  const share = totalReports > 0 ? postings / totalReports : 0;
  if (postings >= 5 || share >= 0.4) return "critical";
  if (postings >= 3 || share >= 0.25) return "high";
  if (postings >= 2 || share >= 0.12) return "medium";
  return "low";
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripMarkdownComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, " ");
}

function extractYamlStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) extractYamlStrings(item, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      extractYamlStrings(v, out);
    }
  }
}

function isKnownInProfile(skill: string, knownCorpusLower: string): boolean {
  if (!knownCorpusLower) return false;
  const lower = skill.toLowerCase().trim();
  if (lower.length < 2) return false;
  const pattern = new RegExp(`(^|[^a-z0-9+#])${escapeRegExp(lower)}([^a-z0-9+#]|$)`, "i");
  return pattern.test(knownCorpusLower);
}

/**
 * Computes aggregated skill gaps from confined evaluation reports under dataRoot,
 * filtering out skills already mentioned in cv.md or config/profile.yml.
 */
export function readSkillGaps(dataRoot: string): RawSkillGap[] {
  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(dataRoot));
  } catch {
    return [];
  }

  const reportsDirCandidate = join(realRoot, "reports");
  let realReportsDir: string | null = null;
  try {
    const ls = lstatSync(reportsDirCandidate);
    if (ls.isDirectory() || ls.isSymbolicLink()) {
      const rp = realpathSync(reportsDirCandidate);
      if (rp === realRoot || rp.startsWith(realRoot + sep)) {
        if (statSync(rp).isDirectory()) realReportsDir = rp;
      }
    }
  } catch {
    realReportsDir = null;
  }

  if (!realReportsDir) return [];

  let entries: string[];
  try {
    entries = readdirSync(realReportsDir)
      .filter((name) => name.endsWith(".md") && !name.startsWith("."))
      .sort();
  } catch {
    return [];
  }

  if (entries.length === 0) return [];

  const cv = readConfinedFileText(realRoot, join(realRoot, "cv.md"), MAX_CV_BYTES);
  const profile = readConfinedFileText(
    realRoot,
    join(realRoot, "config", "profile.yml"),
    MAX_CV_BYTES,
  );

  const reportTexts: string[] = [];
  const fpParts: string[] = [`cv:${cv?.mtimeMs ?? 0}`, `profile:${profile?.mtimeMs ?? 0}`];

  for (const name of entries) {
    const read = readConfinedFileText(realRoot, join(realReportsDir, name), MAX_REPORT_BYTES);
    if (!read) continue;
    reportTexts.push(read.text);
    fpParts.push(`${name}:${read.mtimeMs}`);
  }

  const fingerprint = fpParts.join("|");
  const cached = gapCache.get(realRoot);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.gaps;
  }

  const knownParts: string[] = [];
  if (cv?.text) knownParts.push(stripMarkdownComments(cv.text));
  if (profile?.text) {
    try {
      const parsed: unknown = parseYaml(profile.text);
      extractYamlStrings(parsed, knownParts);
    } catch {
      // Ignore malformed profile.yml rather than matching raw YAML comments.
    }
  }
  const knownCorpusLower = knownParts.join("\n").toLowerCase();

  const counts = new Map<string, { label: string; postings: number }>();
  const reportsParsed = reportTexts.length;

  for (const md of reportTexts) {
    const skills = extractReportGaps(md);
    for (const skill of skills) {
      if (isKnownInProfile(skill, knownCorpusLower)) continue;
      const key = normalizeSkillKey(skill);
      const prev = counts.get(key);
      if (prev) {
        prev.postings += 1;
      } else {
        counts.set(key, { label: skill, postings: 1 });
      }
    }
  }

  const gaps: RawSkillGap[] = [...counts.values()]
    .sort((a, b) => b.postings - a.postings || a.label.localeCompare(b.label))
    .slice(0, MAX_GAPS_RETURNED)
    .map((entry) => ({
      skill: entry.label,
      postings: entry.postings,
      tier: classifyTier(entry.postings, reportsParsed),
    }));

  gapCache.set(realRoot, { fingerprint, gaps });
  return gaps;
}

export function clearSkillGapCache(): void {
  gapCache.clear();
}
