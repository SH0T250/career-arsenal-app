declare module "../../../*/tracker-parse.mjs" {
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

  export function resolveColumns(lines: readonly string[]): Record<string, number>;
  export function parseTrackerRow(
    line: string,
    colmap?: Record<string, number>,
  ): RawTrackerRow | null;
  export function looksLikeScoreCell(value: string): boolean;
  export function parseScore(value: string): number;
  export function splitTrackerCells(line: string): string[];
  export function trackerRowSeparator(line: string): string;
  export function isSeparatorRow(line: string): boolean;
  export function isHeaderRow(line: string): boolean;
  export function firstLinkTarget(value: string): string | null;
  export function extractTrackerReportNumbers(reportCell: string, notesCell?: string): number[];
}
