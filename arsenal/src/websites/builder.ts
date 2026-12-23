import { lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { websitesDirectorySchema, type WebsiteRow, type WebsitesDirectory } from "./schema.ts";
import { buildWebsitesXlsx } from "./xlsx.ts";

/**
 * Pure TypeScript builder for the Powerful Websites directory.
 * Produces anonymous data/websites-directory.{json,csv,xlsx}:
 * - Drops links to personal files, cloud folders, employer logins, or loopback hosts
 * - Strips tracking and affiliate query parameters
 * - Applies Chicago-style Title Case to names, categories, and link statuses
 */

const PRIVATE_URL_RE =
  /docs\.google\.com\/(document|spreadsheets)\/d\/|dropbox\.com\/home\/|elevenlabs\.io\/app\/studio\/|readypayonline\.com|^https?:\/\/(127\.0\.0\.1|localhost)(?::|\/|\?|$)/i;

const TRACKING_PARAM_RE =
  /^(utm_.*|fpr|ref|trk|ad_id|wa_ref|md|di|fbclid|gclid|required_extension_.*)$/i;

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

export function isPrivateUrl(raw: string): boolean {
  return PRIVATE_URL_RE.test(raw.trim());
}

/**
 * Title Case for names, categories, and statuses (Chicago style).
 * Words containing capitals, digits, dots, @, or / keep their spelling
 * (e.g. ChatGPT, AI, i10x, zty.pe, Levels.fyi, Built In Austin).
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
  const kept: [string, string][] = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    if (!TRACKING_PARAM_RE.test(k)) kept.push([k, v]);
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
  does?: string;
  url?: string;
  notes?: string;
  noteLinks?: string[];
  demo?: string;
  status?: string;
  checked?: string;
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
    const notes = (item.notes ?? "")
      .replace("Sensitive access parameters and tracking parameters removed where present.", "")
      .trim();

    rows.push({
      category: titleCase(item.category || "General"),
      name: titleCase(rawName),
      does: (item.does ?? "").trim(),
      url,
      notes,
      noteLinks,
      demo,
      status: titleCase(item.status || "Not Checked"),
      checked: (item.checked ?? "").trim(),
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
  hyperlink?: string;
  textFormatRuns?: { format?: { link?: { uri?: string } } }[];
}

interface SheetsLinksExport {
  sheets?: { data?: { rowData?: { values?: SheetsLinkCell[] }[] }[] }[];
}

/**
 * Compatibility importer for the Google Sheets export shape used by the live dashboard's
 * websites-import.py (values.json + links.json).
 */
export function buildDirectoryFromSheetsExport(
  valuesExport: { values?: string[][] },
  linksExport: SheetsLinksExport,
  options: { generated?: string } = {},
): BuildDirectoryResult {
  const vals = (valuesExport.values ?? []).filter((r) => Array.isArray(r) && r.length > 1 && r[1]);
  const links = linksExport.sheets?.[0]?.data?.[0]?.rowData ?? [];
  if (vals.length !== links.length) {
    throw new Error(
      "Row count mismatch between values (" +
        String(vals.length) +
        ") and links (" +
        String(links.length) +
        ").",
    );
  }

  const inputs: RawWebsiteInput[] = vals.map((row, idx) => {
    const padded = [...row];
    while (padded.length < 10) padded.push("");
    const cells = links[idx]?.values ?? [];
    const cell = (i: number): SheetsLinkCell => cells[i] ?? {};
    const url = cell(2).hyperlink || (padded[3] ? "https://" + padded[3] : "");
    const noteLinks = (cell(3).textFormatRuns ?? [])
      .map((run) => run.format?.link?.uri ?? "")
      .filter(Boolean);
    return {
      category: padded[0] ?? "",
      name: padded[1] ?? "",
      does: padded[2] ?? "",
      url,
      notes: padded[4] ?? "",
      noteLinks,
      demo: cell(4).hyperlink ?? "",
      status: padded[7] ?? "",
      checked: padded[9] ?? "",
    };
  });

  return buildDirectoryFromRows(inputs, options);
}

function csvEscape(value: string): string {
  // Neutralize spreadsheet formula triggers if a cell starts with =, +, -, or @.
  const safe = /^[=+\-@]/.test(value) ? "'" + value : value;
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

function writeAtomicConfined(
  realDataDir: string,
  filename: string,
  content: string | Buffer,
): void {
  const target = join(realDataDir, filename);
  try {
    const ls = lstatSync(target);
    if (ls.isSymbolicLink() || !ls.isFile()) {
      throw new Error("Refusing to overwrite non-regular file: " + filename);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  const tmp = join(dirname(target), "." + filename + "." + randomUUID() + ".tmp");
  try {
    if (typeof content === "string") {
      writeFileSync(tmp, content, "utf8");
    } else {
      writeFileSync(tmp, content);
    }
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

export function writeWebsitesDirectory(dataRoot: string, directory: WebsitesDirectory): void {
  const validated = websitesDirectorySchema.parse(directory);
  const realRoot = realpathSync(resolve(dataRoot));
  const dataDir = join(realRoot, "data");
  mkdirSync(dataDir, { recursive: true });
  const realDataDir = realpathSync(dataDir);
  if (realDataDir !== realRoot && !realDataDir.startsWith(realRoot + sep)) {
    throw new Error("Data directory resolves outside data root.");
  }

  writeAtomicConfined(
    realDataDir,
    "websites-directory.json",
    JSON.stringify(validated, null, 2) + "\n",
  );
  writeAtomicConfined(realDataDir, "websites-directory.csv", formatWebsitesCsv(validated.rows));
  writeAtomicConfined(
    realDataDir,
    "websites-directory.xlsx",
    buildWebsitesXlsx(validated.rows, validated.categories),
  );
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
