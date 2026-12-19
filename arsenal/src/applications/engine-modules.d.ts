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
  export function isSeparatorRow(line: string): boolean;
  export function isHeaderRow(line: string): boolean;
  export function firstLinkTarget(value: string): string | null;
  export function extractTrackerReportNumbers(reportCell: string, notesCell?: string): number[];
}

declare module "../../../*/lib/dir-lock.mjs" {
  export interface DirLockHandle {
    attempts: number;
    waitMs: number;
    staleRecovered: boolean;
    release: () => void;
  }

  export function acquireDirLock(
    lockDir: string,
    options?: {
      timeoutMs?: number;
      retryMs?: number;
      staleMs?: number;
      owner?: Record<string, unknown>;
      timeoutError?: () => Error;
    },
  ): Promise<DirLockHandle>;
}

declare module "../../../*/path-resolver.mjs" {
  export function canonicalizeTrackerPath(path: string): string;
  export function storedSpelling(path: string): string;
}
