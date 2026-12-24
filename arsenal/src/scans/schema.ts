import { z } from "zod";

export const SOURCE_HEALTH_STATES = ["failing", "partial", "ok"] as const;
export type SourceHealthState = (typeof SOURCE_HEALTH_STATES)[number];

export const SOURCE_HEALTH_BASES = ["ledger", "ledger + scan log", "note"] as const;
export type SourceHealthBasis = (typeof SOURCE_HEALTH_BASES)[number];

export const BOARD_KINDS = ["company", "board"] as const;
export type BoardKind = (typeof BOARD_KINDS)[number];

export const BOARD_ROW_STATES = ["ok", "bad", "search", "new", "off"] as const;
export type BoardRowState = (typeof BOARD_ROW_STATES)[number];

export const scanRunSchema = z
  .object({
    timestamp: z.string().min(1).max(64),
    status: z.string().min(1).max(40),
    companies: z.number().int().min(0),
    boards: z.number().int().min(0),
    found: z.number().int().min(0),
    filteredTitle: z.number().int().min(0),
    filteredLocation: z.number().int().min(0),
    dupes: z.number().int().min(0),
    newAdded: z.number().int().min(0),
    errors: z.number().int().min(0),
  })
  .strict();

export type ScanRun = z.infer<typeof scanRunSchema>;

export const sourceHealthBoardSchema = z
  .object({
    name: z.string().min(1).max(160),
    state: z.enum(SOURCE_HEALTH_STATES),
    ledgerStatus: z.string().min(1).max(60),
    checkedAt: z.string().min(1).max(64),
    lastGood: z.string().max(64).nullable(),
    lastGoodApprox: z.boolean(),
    lastError: z.string().max(300),
    since: z.string().max(64).nullable(),
    runsInARow: z.number().int().min(0),
    basis: z.enum(SOURCE_HEALTH_BASES),
    source: z.string().max(160),
    sinceFloor: z.boolean(),
  })
  .strict();

export type SourceHealthBoard = z.infer<typeof sourceHealthBoardSchema>;

export const sourceHealthNoteSchema = z
  .object({
    text: z.string().min(1).max(320),
    source: z.string().max(160),
  })
  .strict();

export type SourceHealthNote = z.infer<typeof sourceHealthNoteSchema>;

export const sourceHealthSummarySchema = z
  .object({
    asOf: z.string().max(64).nullable(),
    logDate: z.string().max(32).nullable(),
    counts: z
      .object({
        failing: z.number().int().min(0),
        partial: z.number().int().min(0),
        ok: z.number().int().min(0),
        total: z.number().int().min(0),
      })
      .strict(),
    boards: z.array(sourceHealthBoardSchema),
    notes: z.array(sourceHealthNoteSchema),
    notesUpdated: z.string().max(40),
  })
  .strict();

export type SourceHealthSummary = z.infer<typeof sourceHealthSummarySchema>;

export const jobBoardRowSchema = z
  .object({
    name: z.string().min(1).max(160),
    kind: z.enum(BOARD_KINDS),
    provider: z.string().max(80),
    url: z.string().max(2048),
    notes: z.string().max(400),
    enabled: z.boolean(),
    method: z.string().max(40),
    state: z.enum(BOARD_ROW_STATES),
    lastStatus: z.string().max(60).nullable(),
    checkedAt: z.string().max(64).nullable(),
  })
  .strict();

export type JobBoardRow = z.infer<typeof jobBoardRowSchema>;

export const aiSortCountsSchema = z
  .object({
    careerTrack: z.number().int().min(0),
    offTarget: z.number().int().min(0),
    unsorted: z.number().int().min(0),
    total: z.number().int().min(0),
  })
  .strict();

export type AiSortCounts = z.infer<typeof aiSortCountsSchema>;

export const scansResponseSchema = z
  .object({
    schedule: z.string().max(80).nullable(),
    runs: z.array(scanRunSchema),
    sourceHealth: sourceHealthSummarySchema.nullable(),
    boards: z.array(jobBoardRowSchema),
    scanLog: z.array(z.string().max(500)),
    aiSort: aiSortCountsSchema,
  })
  .strict();

export type ScansResponse = z.infer<typeof scansResponseSchema>;
