import { parse as parseYaml } from "yaml";
import { readConfinedBufferBounded, TargetingError } from "./presets.ts";
import {
  MAX_PARAM_FILE_BYTES,
  type AiSortLane,
  type BriefRuleSection,
  type ProfileRule,
} from "./schema.ts";

/**
 * Triage brief sections shown in the read-only grading rules view.
 * Excludes any omitted scoring section by design.
 */
export const BRIEF_SECTIONS = [
  "Target Archetypes",
  "Comp Strategy",
  "Compensation Strategy",
  "Location Scoring",
  "Hard DQ",
  "Hard Disqualification",
  "Quick Scoring Guide",
  "Soft Red Flags",
  "Priority Override",
] as const;

const MAX_LINES_PER_SECTION = 200;
// Only the excluded legacy categories are skipped; ordinary headings such as
// "Stack requirements" stay visible.
const EXCLUDED_HEADING_TEXT_RE = /^[*_\s]*stack(?:ing|ability)\b/i;

/**
 * Read-only display cleanup for known engine template wording. Turns internal
 * identifiers and file paths into plain words and template dashes into spaced
 * hyphens. The brief file itself is never modified.
 */
const BRIEF_DISPLAY_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  // Whole phrases first, so removing an identifier never leaves a dangling sentence.
  [
    /relative to\s+`?triage_threshold`?\s*\(\s*`?config\/profile\.yml`?\s*(?:\u2192|->)\s*`?pipeline\.triage_threshold`?\s*,?\s*default\s+(\*{0,2}[\d.]+\*{0,2})\s*(?:,?\s*which is\s+`?TRIAGE_PASS_MIN`?\s+in\s+`?lib\/score-action\.mjs`?\s*)?\)/gi,
    "relative to the triage threshold (default $1)",
  ],
  [/`?\bmodes\/_brief\.md`?\s+file\b/gi, "Triage Brief file"],
  [/`?\bmodes\/_profile\.md`?\s+file\b/gi, "Profile file"],
  [/`?\b_brief\.md`?\s+file\b/gi, "Triage Brief file"],
  [/`?\b_profile\.md`?\s+file\b/gi, "Profile file"],
  [/`?\bmodes\/_brief\.md`?/gi, "the Triage Brief"],
  [/`?\bmodes\/_profile\.md`?/gi, "the Profile file"],
  [/`?\b_brief\.md`?/gi, "the Triage Brief"],
  [/`?\b_profile\.md`?/gi, "the Profile file"],
  [
    /\(\s*`?config\/profile\.yml`?\s*(?:\u2192|->)\s*`?pipeline\.triage_threshold`?\s*\)/gi,
    "(the triage threshold)",
  ],
  [
    /\s*\(?\s*`?config\/profile\.yml`?\s*(?:\u2192|->)\s*`?pipeline\.triage_threshold`?\s*,?\s*/gi,
    " the triage threshold ",
  ],
  // Plain words for template shorthand shown in the read-only grading rules.
  [/(?<=\w)-DQ\b/g, "-disqualification"],
  [/\bDQs\b/g, "Disqualifications"],
  [/\bDQ\b/g, "Disqualification"],
  [/\bshown to user as\b/gi, "shown as"],
  [/\bcomps\b/g, "compensation"],
  [/\bcomp\b/g, "compensation"],
  [/\bComp\b/g, "Compensation"],
  [/\bcerts\b/g, "certifications"],
  [/\bcert\b/g, "certification"],
  [/\bCerts\b/g, "Certifications"],
  [/\bCert\b/g, "Certification"],
  [/,?\s*which is\s+`?TRIAGE_PASS_MIN`?\s+in\s+`?lib\/score-action\.mjs`?\)?/gi, ""],
  [/`?\bpipeline\.triage_threshold`?/gi, "triage threshold"],
  [/`?\btriage_threshold`?/gi, "triage threshold"],
  [/`?\bTRIAGE_PASS_MIN`?/g, "the triage pass minimum"],
  [/triage threshold default/gi, "triage threshold, default"],
  [/`?\bmodes\/triage\.md`?/gi, "the triage guide"],
  [/`?\bconfig\/profile\.yml`?/gi, "the workspace profile settings"],
  [/`?\bconfig\/search-profiles\.yml`?/gi, "the Search Profiles file"],
  [/`?\bportals\.yml`?/gi, "the Portals file"],
  [/\s+[\u2013\u2014]\s+/g, " - "],
  [/(\S)[\u2013\u2014](\S)/g, "$1-$2"],
  [/[\u2013\u2014]/g, "-"],
];

function displayBriefText(value: string): string {
  let out = value;
  for (const [pattern, replacement] of BRIEF_DISPLAY_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out
    .replace(/\(\s*\)/g, "")
    .replace(/\b(the|The)\s+(the|The)\s+/g, "$1 ")
    .replace(/\b(file|File)\s+file\b/g, "$1")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;:)])/g, "$1")
    .replace(/\(\s+/g, "(")
    .trim();
}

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
 * Markdown tables become readable lines: a leading row number is dropped, the first cell is
 * followed by ": ", and later cells are joined with " - ". Capped at 200 lines per section.
 * Skips nested excluded subsections inside allowed headings.
 */
export function briefRules(md: string | null | undefined): BriefRuleSection[] {
  const out: BriefRuleSection[] = [];
  let current: BriefRuleSection | null = null;
  // Heading level of the excluded subsection being skipped, or null when not skipping.
  let excludedDepth: number | null = null;
  // Kind of the last line added, so wrapped paragraph lines join the line above.
  let lastKind: "bullet" | "paragraph" | "table" | null = null;
  // True when the last entry was dropped by the line cap, so its wrapped lines are dropped too.
  let lastDropped = false;
  // True while inside a table whose header row starts with a "#" row-number column.
  let tableHasNumberColumn = false;
  const appendContinuation = (text: string): boolean => {
    if (!current || lastKind === null || lastKind === "table") return false;
    const prev = current.lines[current.lines.length - 1];
    if (prev === undefined) return false;
    current.lines[current.lines.length - 1] = prev + " " + text;
    return true;
  };

  // Drop complete HTML comments (including multiline ones) before parsing.
  // Also drop an unclosed trailing comment through the end of the text.
  const text = String(md ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!--[\s\S]*$/, "");
  const rawLines = text.split(/\r?\n/);
  for (const [lineIndex, raw] of rawLines.entries()) {
    // A table header is the row directly above the |---| delimiter row.
    const nextLine = (rawLines[lineIndex + 1] ?? "").trim();
    const isTableHeader = raw.trim().startsWith("|") && /^\|?\s*:?-{2,}/.test(nextLine);
    // Up to 3 leading spaces are allowed before a Markdown heading.
    const heading = raw.match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading && (heading[1] ?? "").length <= 2) {
      const headingText = plainMarkdown(heading[2] ?? "").trim();
      const matched = BRIEF_SECTIONS.some((prefix) => headingText.startsWith(prefix));
      current = matched ? { title: displayBriefText(headingText), lines: [] } : null;
      lastKind = null;
      excludedDepth = null;
      tableHasNumberColumn = false;
      if (current) out.push(current);
      lastDropped = false;
      continue;
    }
    if (!current) continue;

    const subheading = heading && (heading[1] ?? "").length >= 3 ? heading : null;
    if (subheading) {
      // A nested heading ends the paragraph or bullet above it.
      tableHasNumberColumn = false;
      lastKind = null;
      lastDropped = false;
      const level = (subheading[1] ?? "").length;
      if (excludedDepth !== null && level > excludedDepth) continue;
      excludedDepth = EXCLUDED_HEADING_TEXT_RE.test(headingForExclusionCheck(subheading[2] ?? ""))
        ? level
        : null;
      // Keep an ordinary nested heading as its own line, so the rules under it keep their scope.
      if (excludedDepth === null) {
        const headingLine = displayBriefText(plainMarkdown(subheading[2] ?? "").trim());
        if (headingLine && current.lines.length < MAX_LINES_PER_SECTION) {
          current.lines.push(headingLine);
        }
      }
      continue;
    }
    if (excludedDepth !== null) {
      lastKind = null;
      lastDropped = false;
      continue;
    }

    const line = raw.trim();
    if (!line.startsWith("|") && !/^\|?\s*:?-{2,}/.test(line)) tableHasNumberColumn = false;
    if (!line) {
      lastKind = null;
      lastDropped = false;
      continue;
    }
    if (/^<!--/.test(line) || /^\|\s*:?-{2,}/.test(line)) continue;

    if (line.startsWith("|")) {
      // Drop only empty boundary cells, so a row without a trailing pipe keeps its last cell.
      // Escaped pipes (\|) are cell text, not separators.
      const cells = line
        .replace(/\\\|/g, "\uE000")
        .split("|")
        .map((cell) => plainMarkdown(cell.replace(/\uE000/g, "|")));
      if (cells.length > 0 && cells[0] === "") cells.shift();
      if (cells.length > 0 && cells[cells.length - 1] === "" && /\|\s*$/.test(line)) cells.pop();
      if (
        isTableHeader ||
        (cells.length > 0 && cells.every((cell) => TABLE_HEADER_CELL_RE.test(cell)))
      ) {
        // Only a table whose header starts with "#" has a row-number column.
        tableHasNumberColumn = (cells[0] ?? "") === "#";
        continue;
      }
      // In a numbered table, drop the first column by position, even when its cell is blank.
      if (tableHasNumberColumn && cells.length > 1) cells.shift();
      const kept = cells.filter(Boolean);
      const [firstCell, ...restCells] = kept;
      const joined =
        firstCell === undefined
          ? ""
          : restCells.length > 0
            ? firstCell + ": " + restCells.join(" - ")
            : firstCell;
      if (joined && current.lines.length < MAX_LINES_PER_SECTION) current.lines.push(joined);
      lastKind = "table";
      lastDropped = false;
    } else if (/^[-*]\s+/.test(line)) {
      const text = plainMarkdown(line.replace(/^[-*]\s+/, ""));
      if (text) {
        lastDropped = current.lines.length >= MAX_LINES_PER_SECTION;
        if (!lastDropped) current.lines.push(text);
      }
      lastKind = "bullet";
    } else if (/^\d+[.)]\s+/.test(line)) {
      const text = plainMarkdown(line);
      if (text) {
        lastDropped = current.lines.length >= MAX_LINES_PER_SECTION;
        if (!lastDropped) current.lines.push(text);
      }
      lastKind = "bullet";
    } else if (!/^#/.test(line)) {
      const text = plainMarkdown(line);
      if (text && lastDropped && lastKind !== null && lastKind !== "table") {
        // Continuation of an entry the cap dropped; do not attach it to the entry above.
      } else if (text && !appendContinuation(text)) {
        lastDropped = current.lines.length >= MAX_LINES_PER_SECTION;
        if (!lastDropped) current.lines.push(text);
      }
      if (lastKind !== "bullet") lastKind = "paragraph";
    } else {
      lastKind = null;
      lastDropped = false;
    }
  }

  // Run the display cleanup again after wrapped lines are joined.
  return out
    .map((section) => ({
      title: section.title,
      lines: section.lines.map((line) => displayBriefText(line)),
    }))
    .filter((section) => section.lines.length > 0);
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item.replace(/^(?:word|stem):/i, "").trim().length > 0);
}

/** Excludes legacy excluded profile ids without dropping legitimate fullstack profiles. */
function isExcludedProfileId(id: string): boolean {
  return /^stack(?:ing|ability)?(?:[-_].*)?$/i.test(id.trim());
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
      description: "Roles that match your target roles, seniority, and location preferences.",
    },
    {
      id: "off_target",
      label: "Off-Target",
      description: "Roles that fall outside your target criteria or meet a deal breaker.",
    },
    {
      id: "unsorted",
      label: "Not Sorted",
      description:
        "Newly scanned postings that have not been sorted or reviewed yet under the active preset.",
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
        "The Search Profiles file contains invalid YAML. Fix it in a text editor.",
      );
    }
  }

  return {
    brief: briefRules(briefText),
    profiles: profileRules(parsedProfiles),
    lanes: aiSortLanes(),
  };
}
