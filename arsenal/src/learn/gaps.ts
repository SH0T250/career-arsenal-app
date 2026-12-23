import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import type { LearnGapTier } from "./schema.ts";

export interface RawSkillGap {
  skill: string;
  postings: number;
  tier: LearnGapTier;
}

const MAX_REPORTS = 500;
const MAX_REPORT_BYTES = 256 * 1024;
const MAX_CV_BYTES = 512 * 1024;
const MAX_GAPS_RETURNED = 12;

interface CacheEntry {
  fingerprint: string;
  gaps: RawSkillGap[];
}

const gapCache = new Map<string, CacheEntry>();

function isConfinedFile(realRoot: string, candidate: string): string | null {
  try {
    const lstat = lstatSync(candidate);
    if (!lstat.isFile() && !lstat.isSymbolicLink()) return null;
    const real = realpathSync(candidate);
    if (real !== realRoot && !real.startsWith(realRoot + sep)) return null;
    const stat = statSync(real);
    if (!stat.isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

function readConfinedText(
  realRoot: string,
  relPath: string,
  maxBytes: number,
): { text: string; mtimeMs: number } | null {
  const real = isConfinedFile(realRoot, join(realRoot, relPath));
  if (!real) return null;
  try {
    const stat = statSync(real);
    if (stat.size > maxBytes) return null;
    return { text: readFileSync(real, "utf8"), mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

function normalizeSkillKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9+#./s-]+/g, " ")
    .replace(/s+/g, " ")
    .trim();
}

function cleanSkillLabel(raw: string): string {
  let s = raw
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[-*•]\s+/, "")
    .trim();
  // Trim trailing parenthetical notes or colon explanations if long.
  const colonIdx = s.indexOf(":");
  if (colonIdx > 1 && colonIdx < 50) {
    s = s.slice(0, colonIdx).trim();
  }
  s = s.replace(/\s+/g, " ").trim();
  if (s.length > 80) s = s.slice(0, 80).trim();
  return s;
}

function isIgnorableSkill(label: string): boolean {
  if (!label || label.length < 2) return true;
  if (
    /^(none|n\/a|na|unknown|tbd|gap|skill|requirement|status|notes|severity|mitigation)$/i.test(
      label,
    )
  ) {
    return true;
  }
  if (/^[-|:\s]+$/.test(label)) return true;
  return false;
}

/**
 * Extracts gap skill names from a single evaluation report markdown string.
 * Supports:
 * 1. Machine Summary fenced YAML block with hard_stops / soft_gaps / gaps arrays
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

  // 1. Machine Summary YAML block
  const summaryMatch = /##\s*Machine Summary[\s\S]*?```ya?ml\s*([\s\S]*?)```/i.exec(markdown);
  if (summaryMatch?.[1]) {
    try {
      const parsed: unknown = parseYaml(summaryMatch[1]);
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
      .sort()
      .slice(0, MAX_REPORTS);
  } catch {
    return [];
  }

  if (entries.length === 0) return [];

  const cv = readConfinedText(realRoot, "cv.md", MAX_CV_BYTES);
  const profile = readConfinedText(realRoot, join("config", "profile.yml"), MAX_CV_BYTES);

  const reportFiles: { path: string; mtimeMs: number }[] = [];
  const fpParts: string[] = [`cv:${cv?.mtimeMs ?? 0}`, `profile:${profile?.mtimeMs ?? 0}`];

  for (const name of entries) {
    const real = isConfinedFile(realRoot, join(realReportsDir, name));
    if (!real) continue;
    try {
      const st = statSync(real);
      if (st.size > MAX_REPORT_BYTES) continue;
      reportFiles.push({ path: real, mtimeMs: st.mtimeMs });
      fpParts.push(`${name}:${st.mtimeMs}`);
    } catch {
      // Skip unreadable file.
    }
  }

  const fingerprint = fpParts.join("|");
  const cached = gapCache.get(realRoot);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.gaps;
  }

  const knownCorpusLower = `${cv?.text ?? ""}\n${profile?.text ?? ""}`.toLowerCase();
  const counts = new Map<string, { label: string; postings: number }>();
  let reportsParsed = 0;

  for (const file of reportFiles) {
    let md: string;
    try {
      md = readFileSync(file.path, "utf8");
    } catch {
      continue;
    }
    reportsParsed += 1;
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
