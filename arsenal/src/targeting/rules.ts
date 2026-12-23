import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { isMissingError } from "../server/files.ts";
import { assertSafeTargetPath } from "./presets.ts";
import type { AiSortLane, BriefRuleSection, ProfileRule } from "./schema.ts";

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

function plainMarkdown(value: string): string {
  return String(value)
    .replace(/\*\*|__|`/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .trim();
}

const TABLE_HEADER_CELL_RE =
  /^(#|archetype|score|verdict|target|requirement|what they buy.*|what it means)$/i;

/**
 * Parses the triage brief's scoring sections into { title, lines[] }.
 * Markdown tables become "cell: cell" lines; capped at 16 lines per section.
 */
export function briefRules(md: string | null | undefined): BriefRuleSection[] {
  const out: BriefRuleSection[] = [];
  let current: BriefRuleSection | null = null;

  for (const raw of String(md ?? "").split(/\r?\n/)) {
    const heading = raw.match(/^##\s+(.+)/);
    if (heading) {
      const headingText = (heading[1] ?? "").trim();
      const matched = BRIEF_SECTIONS.some((prefix) => headingText.startsWith(prefix));
      current = matched ? { title: plainMarkdown(headingText), lines: [] } : null;
      if (current) out.push(current);
      continue;
    }
    if (!current || current.lines.length >= MAX_LINES_PER_SECTION) continue;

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

function isExcludedProfileId(id: string): boolean {
  return /stack/i.test(id);
}

/**
 * Extracts dashboard search profiles from a parsed config/search-profiles.yml object.
 * Filters out any excluded profile id so legacy files never surface excluded lanes.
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
      label: "Career track",
      description:
        "Roles matching your target brief, seniority, and location policy. Ranked first in Job Leads.",
    },
    {
      id: "off_target",
      label: "Off target",
      description:
        "Roles outside your target scope, seniority band, or hard dealbreakers. Kept out of your main queue.",
    },
    {
      id: "unsorted",
      label: "Unsorted",
      description:
        "Freshly scanned postings awaiting AI sort or manual triage under the active preset.",
    },
  ];
}

async function readConfinedOptionalText(
  dataRoot: string,
  relSegments: readonly string[],
): Promise<string | null> {
  const target = await assertSafeTargetPath(dataRoot, relSegments);
  try {
    return await readFile(target, "utf8");
  } catch (error) {
    if (isMissingError(error)) return null;
    throw error;
  }
}

export async function readTargetingRules(dataRoot: string): Promise<{
  brief: BriefRuleSection[];
  profiles: ProfileRule[];
  lanes: AiSortLane[];
}> {
  const [briefText, profilesText] = await Promise.all([
    readConfinedOptionalText(dataRoot, ["modes", "_brief.md"]),
    readConfinedOptionalText(dataRoot, ["config", "search-profiles.yml"]),
  ]);

  let parsedProfiles: unknown = null;
  if (profilesText) {
    try {
      parsedProfiles = parseYaml(profilesText);
    } catch {
      parsedProfiles = null;
    }
  }

  return {
    brief: briefRules(briefText),
    profiles: profileRules(parsedProfiles),
    lanes: aiSortLanes(),
  };
}
