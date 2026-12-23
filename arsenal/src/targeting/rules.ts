import { parse as parseYaml } from "yaml";
import { readConfinedBufferBounded, TargetingError } from "./presets.ts";
import {
  MAX_PARAM_FILE_BYTES,
  type AiSortLane,
  type BriefRuleSection,
  type ProfileRule,
} from "./schema.ts";

/**
 * Triage brief sections shown in the read-only "How postings are graded" view.
 * Excludes any omitted scoring section by design.
 */
export const BRIEF_SECTIONS = [
  "Target Archetypes",
  "Comp Strategy",
  "Location Scoring",
  "Hard DQ",
  "Quick Scoring Guide",
  "Soft Red Flags",
  "Priority Override",
] as const;

const MAX_LINES_PER_SECTION = 16;
const EXCLUDED_HEADING_TEXT_RE = /^stackability\b/i;

function plainMarkdown(value: string): string {
  return String(value)
    .replace(/\*\*|__|`/g, "")
    .replace(/(^|[\s(])_(\S(?:[^_]*?\S)?)_(?=$|[\s).,;:!?])/g, "$1$2")
    .replace(/(^|[\s(])\*(\S(?:[^*]*?\S)?)\*(?=$|[\s).,;:!?])/g, "$1$2")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .trim();
}

/** Heading text used only to recognize excluded subsections, with emphasis markers removed. */
function headingForExclusionCheck(value: string): string {
  return plainMarkdown(value).replace(/[*_]+/g, "").trim();
}

const TABLE_HEADER_CELL_RE =
  /^(#|archetype|score|verdict|target|requirement|what they buy.*|what it means)$/i;

/**
 * Parses the triage brief's scoring sections into { title, lines[] }.
 * Markdown tables become "cell: cell" lines; capped at 16 lines per section.
 * Skips nested excluded subsections inside allowed headings.
 */
export function briefRules(md: string | null | undefined): BriefRuleSection[] {
  const out: BriefRuleSection[] = [];
  let current: BriefRuleSection | null = null;
  // Heading level of the excluded subsection being skipped, or null when not skipping.
  let excludedDepth: number | null = null;

  // Drop complete HTML comments (including multiline ones) before parsing.
  // Also drop an unclosed trailing comment through the end of the text.
  const text = String(md ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!--[\s\S]*$/, "");
  for (const raw of text.split(/\r?\n/)) {
    // Up to 3 leading spaces are allowed before a Markdown heading.
    const heading = raw.match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading && (heading[1] ?? "").length <= 2) {
      const headingText = plainMarkdown(heading[2] ?? "").trim();
      const matched = BRIEF_SECTIONS.some((prefix) => headingText.startsWith(prefix));
      current = matched ? { title: plainMarkdown(headingText), lines: [] } : null;
      excludedDepth = null;
      if (current) out.push(current);
      continue;
    }
    if (!current || current.lines.length >= MAX_LINES_PER_SECTION) continue;

    const subheading = heading && (heading[1] ?? "").length >= 3 ? heading : null;
    if (subheading) {
      const level = (subheading[1] ?? "").length;
      if (excludedDepth !== null && level > excludedDepth) continue;
      excludedDepth = EXCLUDED_HEADING_TEXT_RE.test(headingForExclusionCheck(subheading[2] ?? ""))
        ? level
        : null;
      continue;
    }
    if (excludedDepth !== null) continue;

    const line = raw.trim();
    if (!line || /^<!--/.test(line) || /^\|\s*:?-{2,}/.test(line)) continue;

    if (line.startsWith("|")) {
      const cells = line
        .split("|")
        .slice(1, -1)
        .map((cell) => plainMarkdown(cell));
      if (cells.length > 0 && cells.every((cell) => TABLE_HEADER_CELL_RE.test(cell))) {
        continue;
      }
      const joined = cells.filter(Boolean).slice(0, 2).join(": ");
      if (joined) current.lines.push(joined);
    } else if (/^[-*]\s+/.test(line)) {
      const text = plainMarkdown(line.replace(/^[-*]\s+/, ""));
      if (text) current.lines.push(text);
    } else if (!/^#/.test(line)) {
      const text = plainMarkdown(line);
      if (text) current.lines.push(text);
    }
  }

  return out.filter((section) => section.lines.length > 0);
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter((item) => item.length > 0);
}

/** Excludes legacy excluded profile ids without dropping legitimate fullstack profiles. */
function isExcludedProfileId(id: string): boolean {
  return /^stack(?:[-_].*)?$/i.test(id.trim());
}

/**
 * Extracts dashboard search profiles from a parsed config/search-profiles.yml object.
 * Filters out excluded legacy profile ids while keeping engineering profiles such as fullstack.
 */
export function profileRules(cfg: unknown): ProfileRule[] {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return [];
  const root = cfg as Record<string, unknown>;
  const source =
    root.profiles && typeof root.profiles === "object" && !Array.isArray(root.profiles)
      ? (root.profiles as Record<string, unknown>)
      : root;

  const out: ProfileRule[] = [];
  for (const [id, rawEntry] of Object.entries(source)) {
    if (isExcludedProfileId(id)) continue;
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const hasProfileShape =
      "label" in entry ||
      "title_keywords" in entry ||
      "title_exclude" in entry ||
      "company_keywords" in entry;
    if (!hasProfileShape) continue;

    out.push({
      id,
      label: typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : id,
      description: typeof entry.description === "string" ? entry.description.trim() : "",
      title_keywords: asStringList(entry.title_keywords),
      title_exclude: asStringList(entry.title_exclude),
      company_keywords: asStringList(entry.company_keywords),
    });
  }
  return out;
}

/** Clean AI sort lanes matching Career Arsenal's Job Leads triage lanes. */
export function aiSortLanes(): AiSortLane[] {
  return [
    {
      id: "career_track",
      label: "Career Track",
      description:
        "Roles matching your Triage Brief, seniority, and location preferences. You can filter by lane in Job Leads.",
    },
    {
      id: "off_target",
      label: "Off Target",
      description:
        "Roles outside your target scope or seniority band, or that match a deal breaker. You can filter by lane in Job Leads.",
    },
    {
      id: "unsorted",
      label: "Unsorted",
      description:
        "Freshly scanned postings waiting for AI sort or manual triage under the active preset.",
    },
  ];
}

export async function readTargetingRules(dataRoot: string): Promise<{
  brief: BriefRuleSection[];
  profiles: ProfileRule[];
  lanes: AiSortLane[];
}> {
  const [briefBuf, profilesBuf] = await Promise.all([
    readConfinedBufferBounded(dataRoot, ["modes", "_brief.md"], MAX_PARAM_FILE_BYTES),
    readConfinedBufferBounded(dataRoot, ["config", "search-profiles.yml"], MAX_PARAM_FILE_BYTES),
  ]);

  const briefText = briefBuf ? briefBuf.toString("utf8") : null;
  const profilesText = profilesBuf ? profilesBuf.toString("utf8") : null;

  let parsedProfiles: unknown = null;
  if (profilesText) {
    try {
      parsedProfiles = parseYaml(profilesText);
    } catch {
      throw new TargetingError(
        422,
        "yaml_invalid",
        "config/search-profiles.yml is not valid YAML. Fix it in a text editor.",
      );
    }
  }

  return {
    brief: briefRules(briefText),
    profiles: profileRules(parsedProfiles),
    lanes: aiSortLanes(),
  };
}
