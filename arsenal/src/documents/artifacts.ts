import { posix } from "node:path";
import { normalizeCompany, rowCompanyName } from "./schema.ts";

export interface ArtifactRowInput {
  num: number;
  company: string;
  via: string;
  reportNumbers?: string;
  reportFile?: string | null;
  reportLink?: string | null;
  reportTarget?: string | null;
}

export interface ArtifactLinks {
  cv: string | null;
  cover: string | null;
  payload: string | null;
}

/**
 * Strips leading zeros from a report number so "001" and "1" match as keys.
 */
export function normalizeReportNum(raw: string): string {
  const stripped = raw.trim().replace(/^0+/, "");
  return stripped || "0";
}

/**
 * Extracts the report number for a tracker row from its stored report fields.
 */
export function reportNumOf(row: ArtifactRowInput): string | null {
  if (row.reportNumbers) {
    const first = row.reportNumbers
      .split(",")
      .map((s) => s.trim())
      .find((s) => /^\d+$/.test(s));
    if (first) return normalizeReportNum(first);
  }
  for (const candidate of [row.reportFile, row.reportTarget, row.reportLink]) {
    if (!candidate) continue;
    const fileMatch = /(?:^|[/\\])(\d{1,4})-[^/\\]+\.md/i.exec(candidate);
    if (fileMatch?.[1]) return normalizeReportNum(fileMatch[1]);
    const bracketMatch = /\[(\d{1,4})\]/.exec(candidate);
    if (bracketMatch?.[1]) return normalizeReportNum(bracketMatch[1]);
  }
  return null;
}

export function padBoundary(paddedNum: string): RegExp {
  return new RegExp(`(^|[^0-9])${paddedNum}([^0-9]|$)`);
}

function sanitizeOutputRel(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed === "-" || trimmed.includes("\0")) return null;
  if (trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) return null;
  const normalized = posix.normalize(trimmed);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return null;
  return normalized;
}

/**
 * Parses data/pdf-index.tsv into a map keyed by normalized report number.
 * Supports headered TSVs (report, cv, cover, payload or kind + path) as well
 * as simple 2-column or 4-column positional TSVs.
 */
export function parseArtifactIndex(tsvText: string): Map<string, Partial<ArtifactLinks>> {
  const index = new Map<string, Partial<ArtifactLinks>>();
  if (!tsvText.trim()) return index;

  const lines = tsvText.split(/\r?\n/);
  let colReport = -1;
  let colCv = -1;
  let colCover = -1;
  let colPayload = -1;
  let colKind = -1;
  let colPath = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line || line.startsWith("#")) continue;
    const cols = line.split("\t").map((c) => c.trim());

    if (
      i === 0 &&
      cols.some((c) => /^(report|report_num|num|cv|cover|payload|path|kind)$/i.test(c))
    ) {
      const lower = cols.map((c) => c.toLowerCase());
      colReport = lower.findIndex((c) => c === "report" || c === "report_num" || c === "num");
      colCv = lower.findIndex((c) => c === "cv" || c === "cv_pdf" || c === "resume");
      colCover = lower.findIndex((c) => c === "cover" || c === "cover_pdf");
      colPayload = lower.findIndex((c) => c === "payload" || c === "cover_payload");
      colKind = lower.findIndex((c) => c === "kind" || c === "type");
      colPath = lower.findIndex((c) => c === "path" || c === "file" || c === "rel");
      continue;
    }

    const repRaw = colReport >= 0 ? cols[colReport] : cols[0];
    if (!repRaw || !/^\d+$/.test(repRaw)) continue;
    const key = normalizeReportNum(repRaw);
    const entry = index.get(key) ?? {};

    if (colCv >= 0 || colCover >= 0 || colPayload >= 0) {
      const cv = colCv >= 0 ? sanitizeOutputRel(cols[colCv]) : null;
      const cover = colCover >= 0 ? sanitizeOutputRel(cols[colCover]) : null;
      const payload = colPayload >= 0 ? sanitizeOutputRel(cols[colPayload]) : null;
      if (cv) entry.cv = cv;
      if (cover) entry.cover = cover;
      if (payload) entry.payload = payload;
    } else if (colKind >= 0 && colPath >= 0) {
      const kind = (cols[colKind] ?? "").toLowerCase();
      const rel = sanitizeOutputRel(cols[colPath]);
      if (rel) {
        if (kind === "cv" || kind === "cv-pdf" || kind === "resume") entry.cv = rel;
        else if (kind === "cover" || kind === "cover-pdf") entry.cover = rel;
        else if (kind === "payload" || kind === "cover-payload") entry.payload = rel;
      }
    } else if (cols.length >= 2) {
      if (cols.length === 2) {
        const rel = sanitizeOutputRel(cols[1]);
        if (rel) {
          const base = posix.basename(rel);
          if (/(^|-)cover\.pdf$/i.test(base)) entry.cover = rel;
          else if (/payload.*\.json$/i.test(base)) entry.payload = rel;
          else if (/\.pdf$/i.test(base)) entry.cv = rel;
        }
      } else {
        const cv = sanitizeOutputRel(cols[1]);
        const cover = sanitizeOutputRel(cols[2]);
        const payload = sanitizeOutputRel(cols[3]);
        if (cv) entry.cv = cv;
        if (cover) entry.cover = cover;
        if (payload) entry.payload = payload;
      }
    }

    if (entry.cv || entry.cover || entry.payload) {
      index.set(key, entry);
    }
  }

  return index;
}

function coverNameMatches(fileName: string, row: ArtifactRowInput): boolean {
  const stem = fileName
    .replace(/-cover\.pdf$/i, "")
    .replace(/[^a-z0-9]+/gi, " ")
    .trim()
    .toLowerCase();
  const companyKey = normalizeCompany(rowCompanyName(row));
  if (!stem || !companyKey) return false;
  const firstWord = companyKey.split(" ")[0] ?? "";
  if (stem.includes(companyKey)) return true;
  return firstWord.length >= 4 && stem.startsWith(firstWord);
}

/**
 * Resolves output/-relative CV, cover letter, and cover payload paths per
 * tracker row. Files claimed by the manifest are never reassigned to another
 * row by a filename guess.
 */
export function resolveArtifacts(
  rows: readonly ArtifactRowInput[],
  options: {
    index: Map<string, Partial<ArtifactLinks>>;
    outputFiles?: readonly string[];
    exists?: (rel: string) => boolean;
  },
): Record<number, ArtifactLinks> {
  const outputFiles = options.outputFiles ?? [];
  const exists = options.exists ?? (() => true);
  const live = (rel: string | null | undefined): string | null => (rel && exists(rel) ? rel : null);

  const claimed = new Set<string>();
  for (const entry of options.index.values()) {
    for (const rel of [entry.cv, entry.cover, entry.payload]) {
      if (rel) claimed.add(rel);
    }
  }

  const unclaimedCovers = outputFiles.filter(
    (f) => /-cover\.pdf$/i.test(f) && !/^cv-/i.test(f) && !claimed.has(f),
  );
  const coverOwners = new Map<string, number[]>();
  for (const row of rows) {
    for (const file of unclaimedCovers) {
      if (coverNameMatches(file, row)) {
        const list = coverOwners.get(file) ?? [];
        list.push(row.num);
        coverOwners.set(file, list);
      }
    }
  }

  const out: Record<number, ArtifactLinks> = {};
  for (const row of rows) {
    const rep = reportNumOf(row);
    const linked = (rep ? options.index.get(normalizeReportNum(rep)) : undefined) ?? {};
    const pad = rep ? rep.padStart(3, "0") : null;
    const bound = pad ? padBoundary(pad) : null;

    let cv = live(linked.cv);
    if (!cv && bound) {
      cv =
        outputFiles
          .filter(
            (f) =>
              /^cv-.*\.pdf$/i.test(f) &&
              !/-cover\.pdf$/i.test(f) &&
              bound.test(f) &&
              !claimed.has(f),
          )
          .sort()
          .at(-1) ?? null;
    }

    let cover = live(linked.cover);
    if (!cover) {
      const mine = unclaimedCovers.filter((f) => {
        const owners = coverOwners.get(f) ?? [];
        return owners.length === 1 && owners[0] === row.num;
      });
      cover = mine.length === 1 ? (mine[0] ?? null) : null;
    }

    let payload = live(linked.payload);
    if (!payload && bound) {
      payload =
        outputFiles.find(
          (f) => /^cover-payload-.*\.json$/i.test(f) && bound.test(f) && !claimed.has(f),
        ) ?? null;
    }

    if (cv || cover || payload) {
      out[row.num] = { cv, cover, payload };
    }
  }

  return out;
}
