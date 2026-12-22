import { posix } from "node:path";
import { normalizeCompany, rowCompanyName } from "./schema.ts";

export interface ArtifactRowInput {
  id: string;
  num: number;
  company: string;
  role?: string;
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
  const stripped = raw.trim().replace(/^0+(?=\d)/, "");
  return stripped || "0";
}

/**
 * Extracts the report number for a tracker row from its stored report fields.
 * SQLite stores report_numbers as a JSON array of strings (e.g. ["1","2"]).
 */
export function reportNumOf(row: ArtifactRowInput): string | null {
  for (const candidate of [row.reportFile, row.reportTarget, row.reportLink]) {
    if (!candidate || /\bhttps?:\/\//i.test(candidate)) continue;
    const fileMatch = /(?:^|[/\\])(\d{1,4})-[^/\\]+\.md/i.exec(candidate);
    if (fileMatch?.[1]) return normalizeReportNum(fileMatch[1]);
    const bracketMatch = /\[(\d{1,4})\]/.exec(candidate);
    if (bracketMatch?.[1]) return normalizeReportNum(bracketMatch[1]);
  }
  if (row.reportNumbers) {
    const trimmed = row.reportNumbers.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const text = String(item ?? "").trim();
            if (/^\d+$/.test(text)) return normalizeReportNum(text);
          }
        }
      } catch {
        // Fall through to CSV split.
      }
    }
    const first = trimmed
      .split(",")
      .map((s) => s.trim())
      .find((s) => /^\d+$/.test(s));
    if (first) return normalizeReportNum(first);
  }
  return null;
}

export function padBoundary(paddedNum: string): RegExp {
  return new RegExp(`(^|[^0-9])${paddedNum}([^0-9]|$)`);
}

function sanitizeOutputRel(raw: string | undefined): string | null {
  if (!raw) return null;
  let trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed === "-" || trimmed.includes("\0")) return null;
  if (trimmed.startsWith("output/")) {
    trimmed = trimmed.slice("output/".length);
  }
  if (!trimmed || trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) return null;
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.some((seg) => seg === "." || seg === ".." || seg.includes(":"))) return null;
  const normalized = posix.normalize(parts.join("/"));
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return null;
  return normalized;
}

/**
 * Parses data/pdf-index.tsv into a map keyed by normalized report number.
 * Supports:
 *   1. The engine's 6-column format: report \t pdf \t html \t format \t date \t kind
 *      (where pdf/html start with "output/" and kind is "cv" or "cover")
 *   2. Headered TSVs (report, cv, cover, payload or kind + path)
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
  let isEngineSixCol = false;
  let seenFirstDataLine = false;

  const headerToken =
    /^(report|report_num|num|pdf|html|format|date|cv|cv_pdf|resume|cover|cover_pdf|payload|cover_payload|path|file|rel|kind|type)$/i;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]?.trim();
    if (!rawLine) continue;
    const isComment = rawLine.startsWith("#");
    const candidateLine = isComment ? rawLine.replace(/^#+\s*/, "") : rawLine;
    const cols = candidateLine.split("\t").map((c) => c.trim());

    const headerCols = cols.map((c) => c.replace(/\s*\([^)]*\)\s*$/, "").trim());
    const isHeaderRow =
      !seenFirstDataLine &&
      headerCols.length >= 2 &&
      headerCols.some((c) => /^(report|report_num|num)$/i.test(c)) &&
      (isComment
        ? headerCols.every((c) => headerToken.test(c))
        : !/^\d+$/.test(headerCols[0] ?? "") &&
          headerCols.every((c) => !c.includes("/") && !c.includes("\\") && !/^\d+$/.test(c)));

    if (isHeaderRow) {
      seenFirstDataLine = true;
      const lower = headerCols.map((c) => c.toLowerCase());
      if (lower[0] === "report" && lower[1] === "pdf") {
        isEngineSixCol = true;
        continue;
      }
      colReport = lower.findIndex((c) => c === "report" || c === "report_num" || c === "num");
      colCv = lower.findIndex((c) => c === "cv" || c === "cv_pdf" || c === "resume");
      colCover = lower.findIndex((c) => c === "cover" || c === "cover_pdf");
      colPayload = lower.findIndex((c) => c === "payload" || c === "cover_payload");
      colKind = lower.findIndex((c) => c === "kind" || c === "type");
      colPath = lower.findIndex((c) => c === "path" || c === "file" || c === "rel");
      continue;
    }

    if (isComment) continue;

    seenFirstDataLine = true;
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
    } else if (isEngineSixCol || cols.length >= 5 || (cols[1] ?? "").startsWith("output/")) {
      // Engine format: report \t pdf \t html \t format \t date \t kind
      const pdfRel = sanitizeOutputRel(cols[1]);
      const htmlOrPayload = cols[2] ?? "";
      const kind = (cols[5] ?? "").toLowerCase();
      if (kind === "cover") {
        if (pdfRel) entry.cover = pdfRel;
        if (/\.json$/i.test(htmlOrPayload)) {
          const payloadRel = sanitizeOutputRel(htmlOrPayload);
          if (payloadRel) entry.payload = payloadRel;
        }
      } else if (pdfRel) {
        entry.cv = pdfRel;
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

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function coverNameMatches(fileName: string, row: ArtifactRowInput): boolean {
  const companyTokens = tokens(rowCompanyName(row));
  if (companyTokens.join("").length < 4) return false;
  if (row.role && row.role.trim()) {
    const own = new Set([...companyTokens, ...tokens(row.role)]);
    const rep = reportNumOf(row);
    const stem = fileName.replace(/\.pdf$/i, "").replace(/\d{4}-\d{2}-\d{2}/g, " ");
    const fileTokens = new Set(
      tokens(stem).filter(
        (t) => t !== "cover" && !(rep && /^\d+$/.test(t) && normalizeReportNum(t) === rep),
      ),
    );
    return fileTokens.size === own.size && [...fileTokens].every((t) => own.has(t));
  }
  const stem = fileName
    .replace(/-cover\.pdf$/i, "")
    .replace(/[^a-z0-9]+/gi, " ")
    .trim()
    .toLowerCase();
  const companyKey = normalizeCompany(rowCompanyName(row));
  return Boolean(stem && companyKey && stem.includes(companyKey));
}

/**
 * Resolves output/-relative CV, cover letter, and cover payload paths keyed
 * by stable row.id. Files claimed by the manifest are never reassigned to
 * another row by a filename guess.
 */
export function resolveArtifacts(
  rows: readonly ArtifactRowInput[],
  options: {
    index: Map<string, Partial<ArtifactLinks>>;
    outputFiles?: readonly string[];
    exists?: (rel: string) => boolean;
  },
): Record<string, ArtifactLinks> {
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
  const coverOwners = new Map<string, string[]>();
  for (const row of rows) {
    for (const file of unclaimedCovers) {
      if (coverNameMatches(file, row)) {
        const list = coverOwners.get(file) ?? [];
        list.push(row.id);
        coverOwners.set(file, list);
      }
    }
  }

  const out: Record<string, ArtifactLinks> = {};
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
        return owners.length === 1 && owners[0] === row.id;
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
      out[row.id] = { cv, cover, payload };
    }
  }

  return out;
}
