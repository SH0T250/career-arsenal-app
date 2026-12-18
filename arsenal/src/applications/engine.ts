import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
// The engine is plain JavaScript with zero third-party deps here.
import * as trackerParse from "../../../engine/tracker-parse.mjs";

export interface RawTrackerRow {
  num: number;
  date: string;
  company: string;
  role: string;
  score: string;
  status: string;
  pdf: string;
  report: string;
  notes: string;
  url: string;
  location?: string;
  via?: string;
  raw: string;
}

export interface EngineTrackerParser {
  resolveColumns(lines: readonly string[]): Record<string, number>;
  parseTrackerRow(line: string, colmap?: Record<string, number>): RawTrackerRow | null;
  splitTrackerCells(line: string): string[];
  isSeparatorRow(line: string): boolean;
  isHeaderRow(line: string): boolean;
  firstLinkTarget(value: string): string | null;
  extractTrackerReportNumbers(reportCell: string, notesCell?: string): number[];
}

export const engineTracker = trackerParse as unknown as EngineTrackerParser;

export const canonicalStateSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  description: z.string().default(""),
  terminal: z.boolean().default(false),
});

export type CanonicalState = z.infer<typeof canonicalStateSchema>;

const statesFileSchema = z.object({
  states: z.array(canonicalStateSchema).min(1),
});

export function statesFilePath(engineDir: string): string {
  return resolve(engineDir, "templates", "states.yml");
}

/** Largest states.yml read. The shipped file is a few KB. */
export const MAX_STATES_BYTES = 1024 * 1024;

/**
 * Reads a regular file fully, refusing anything that is not a regular file
 * (a folder, or a FIFO that would block forever) and anything over maxBytes.
 * The type check uses the opened descriptor, so it describes the file read.
 */
export function readRegularFile(filePath: string, maxBytes: number): Buffer {
  const fd = openSync(filePath, "r");
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw Object.assign(new Error("Not a regular file"), { code: "ENOTFILE" });
    }
    if (stats.size > maxBytes) {
      throw Object.assign(new Error("File is over the size limit"), { code: "EFBIG" });
    }
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks);
  } finally {
    closeSync(fd);
  }
}

/** Parses states.yml text (already read) into the canonical state list. */
export function parseCanonicalStates(text: string): CanonicalState[] {
  const parsed: unknown = parseYaml(text);
  return statesFileSchema.parse(parsed).states.map((state) => ({
    ...state,
    id: state.id.toLowerCase(),
  }));
}

/** Loads the engine's canonical state list from engine/templates/states.yml. */
export function loadCanonicalStates(engineDir: string): CanonicalState[] {
  const text = readRegularFile(statesFilePath(engineDir), MAX_STATES_BYTES).toString("utf8");
  return parseCanonicalStates(text);
}

/**
 * Case-folds a status cell the same way engine/tracker-utils.mjs does:
 * strips markdown bold, trims, NFKC-normalizes, lowercases, and drops U+0307
 * (combining dot above produced by lowercasing Turkish dotted capital I).
 */
export function foldStatusInput(input: string): string {
  return input
    .replace(/\*\*/g, "")
    .trim()
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\u0307/gu, "");
}

const STATUS_DATE_RE = /\s*(?:[-\u2013\u2014,:/(]\s*)?(?:\bon\s+)?\d{4}-\d{2}-\d{2}\)?(.*)$/i;
const LEADING_STATUS_DATE_RE = /^\d{4}-\d{2}-\d{2}\b[\s,:\u2013\u2014-]*/;

/** Strips markdown bold and leading/trailing YYYY-MM-DD dates from a status cell. */
export function stripStatusDecoration(input: string): string {
  return input
    .replace(/\*\*/g, "")
    .trim()
    .replace(LEADING_STATUS_DATE_RE, "")
    .replace(STATUS_DATE_RE, "")
    .trim();
}

function matchState(clean: string, states: readonly CanonicalState[]): CanonicalState | null {
  if (!clean) return null;
  for (const state of states) {
    if (state.label.toLowerCase() === clean) return state;
    if (state.id.toLowerCase() === clean) return state;
    if (state.aliases.some((alias) => alias.toLowerCase() === clean)) return state;
  }
  return null;
}

/**
 * Resolves a tracker Status cell (with optional bold, dates and aliases) to its
 * canonical state, or null. Mirrors resolveCanonicalStateId in tracker-utils.mjs.
 */
export function resolveCanonicalState(
  input: string,
  states: readonly CanonicalState[],
): CanonicalState | null {
  return matchState(foldStatusInput(stripStatusDecoration(input)), states);
}

/**
 * Resolves a ledger state cell. Like the engine's ledger parser, it does not
 * strip dates, so a dated cell is unknown here exactly as it is in the engine.
 */
export function resolveLedgerState(
  input: string,
  states: readonly CanonicalState[],
): CanonicalState | null {
  return matchState(foldStatusInput(input), states);
}

const NUMERIC_SCORE_RE = /^(\d+(?:[.,]\d+)?)\s*\/\s*5$/;

/**
 * Parses a numeric score cell like "4.4/5" or "**4,1/5**" into a number.
 * Sentinels like "-", "N/A", "DUP", or empty cells return null.
 */
export function parseNumericScore(scoreCell: string): number | null {
  const clean = scoreCell.replace(/\*\*/g, "").trim();
  if (!clean) return null;
  const match = NUMERIC_SCORE_RE.exec(clean);
  if (!match?.[1]) return null;
  const value = Number.parseFloat(match[1].replace(",", "."));
  return Number.isFinite(value) ? value : null;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True when value is a real calendar date in YYYY-MM-DD form. */
export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}
