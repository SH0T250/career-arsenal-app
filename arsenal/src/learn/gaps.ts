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
import { extractSkills } from "../../../engine/skill-extract.mjs";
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

/** Label text for a gap entry: trailing sentence punctuation and list markers removed. */
function gapLabelText(raw: string): string {
  return raw
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[-*\u2022]\s+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?;:,]+$/, "")
    .trim();
}

/** True for an "Interview risk" or "Mitigation" note under a Gaps entry, which is advice, not a gap. */
function isGapNote(text: string): boolean {
  return /^(interview risk|mitigation|cover[- ]letter phrase)\b/i.test(text);
}

/**
 * Extracts gap skill names from a single evaluation report markdown string.
 * Supports:
 * 1. Machine Summary fenced YAML block (bounded to that section)
 * 2. Markdown ## Gaps / ## Skill Gaps / ### Gaps bullet lists, bold lead-in
 *    paragraphs, or markdown tables
 *
 * Like the live dashboard (which runs the engine upskill analyzer), gap text is
 * scanned with the engine skill vocabulary, so prose such as "LLM serving at
 * scale (vLLM / TGI) is not on the CV" yields "LLM". A short gap label that names
 * no vocabulary skill (for example "Primavera P6") is kept as written.
 */
export function extractReportGaps(markdown: string): string[] {
  const phrases: string[] = [];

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
                if (typeof item === "string") phrases.push(item);
                else if (
                  item &&
                  typeof item === "object" &&
                  "skill" in item &&
                  typeof item.skill === "string"
                ) {
                  phrases.push(item.skill);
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

  // 2. Markdown Gaps section (bullets, bold lead-in paragraphs, or first table column)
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
      const text = gapLabelText(bullet[1]);
      if (!isGapNote(text)) phrases.push(bullet[1]);
      continue;
    }
    const boldLead = /^\s*\*\*(.+?)\*\*/.exec(line);
    if (boldLead?.[1]) {
      const text = gapLabelText(boldLead[1]);
      if (!isGapNote(text)) phrases.push(boldLead[1]);
      continue;
    }
    const row = /^\s*\|\s*([^|]+)\|/.exec(line);
    if (row?.[1]) {
      const cell = row[1].trim();
      if (!/^[-:\s]+$/.test(cell)) phrases.push(cell);
    }
  }

  const found = new Map<string, string>();
  const remember = (label: string): void => {
    const key = normalizeSkillKey(label);
    if (!key || key.length < 2) return;
    if (!found.has(key)) found.set(key, label);
  };

  for (const phrase of phrases) {
    const label = gapLabelText(phrase);
    if (!label) continue;
    // A short label written as the skill itself keeps its own wording.
    const shortLabel = cleanSkillLabel(label);
    if (shortLabel && !isIgnorableSkill(shortLabel) && !label.includes(";")) {
      // A short descriptive phrase that names vocabulary skills ("LLM serving stack
      // (vLLM / TGI)") contributes those skills instead of the whole phrase.
      const named = [...extractSkills(shortLabel)];
      if (
        shortLabel.split(/\s+/).length > 3 &&
        named.length > 0 &&
        !named.some((skill) => normalizeSkillKey(skill) === normalizeSkillKey(shortLabel))
      ) {
        for (const skill of named) remember(skill);
        continue;
      }
      remember(shortLabel);
      continue;
    }
    // Otherwise treat the entry as prose and pull known skill names out of it.
    for (const skill of extractSkills(label)) remember(skill);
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

function extractYamlStrings(value: unknown, out: string[], includeKeys = false): void {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) extractYamlStrings(item, out, includeKeys);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const childIncludeKeys = includeKeys || /^skills?$/i.test(k);
      if (includeKeys && k.length >= 2) out.push(k);
      extractYamlStrings(v, out, childIncludeKeys);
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

  const statConfinedMtime = (candidate: string, maxBytes: number): number => {
    try {
      const ls = lstatSync(candidate);
      if (!ls.isFile() && !ls.isSymbolicLink()) return 0;
      const real = realpathSync(candidate);
      if (real !== realRoot && !real.startsWith(realRoot + sep)) return 0;
      const st = statSync(real);
      return st.isFile() && st.size <= maxBytes ? st.mtimeMs : 0;
    } catch {
      return 0;
    }
  };

  const limitedEntries = entries.slice(0, 2000);
  const cvMtime = statConfinedMtime(join(realRoot, "cv.md"), MAX_CV_BYTES);
  const profileMtime = statConfinedMtime(join(realRoot, "config", "profile.yml"), MAX_CV_BYTES);
  const fpParts: string[] = [`cv:${cvMtime}`, `profile:${profileMtime}`];
  for (const name of limitedEntries) {
    const mtime = statConfinedMtime(join(realReportsDir, name), MAX_REPORT_BYTES);
    if (mtime > 0) fpParts.push(`${name}:${mtime}`);
  }

  const fingerprint = fpParts.join("|");
  const cached = gapCache.get(realRoot);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.gaps;
  }

  const cv =
    cvMtime > 0 ? readConfinedFileText(realRoot, join(realRoot, "cv.md"), MAX_CV_BYTES) : null;
  const profile =
    profileMtime > 0
      ? readConfinedFileText(realRoot, join(realRoot, "config", "profile.yml"), MAX_CV_BYTES)
      : null;

  const reportTexts: string[] = [];
  for (const name of limitedEntries) {
    const read = readConfinedFileText(realRoot, join(realReportsDir, name), MAX_REPORT_BYTES);
    if (!read) continue;
    reportTexts.push(read.text);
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
