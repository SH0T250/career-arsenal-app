import { z } from "zod";

/**
 * The three allow-listed files that define what the scanner hunts for and how
 * postings are triaged. Presets snapshot and swap these exact files.
 */
export const PRESET_FILES = ["modes/_profile.md", "modes/_brief.md", "portals.yml"] as const;
export type PresetFileName = (typeof PRESET_FILES)[number];

/** Maximum byte size for a single parameter file write (500 KB decimal, matching live dashboard). */
export const MAX_PARAM_FILE_BYTES = 500_000;

export const presetFileNameSchema = z.enum(PRESET_FILES);

export const presetSummarySchema = z
  .object({
    slug: z.string().min(1).max(40),
    name: z.string().min(1).max(60),
    saved: z.string(),
    revision: z.string().regex(/^[0-9a-f]{32}$/),
  })
  .strict();

export const presetHistoryEntrySchema = z
  .object({
    slug: z.string().min(1).max(40),
    at: z.string(),
  })
  .strict();

export const portalQueryItemSchema = z
  .object({
    name: z.string(),
    query: z.string(),
  })
  .strict();

export const targetingParamsSchema = z
  .object({
    target_roles: z.array(z.string()),
    comp: z.string().nullable(),
    location: z.string().nullable(),
    queriesEnabled: z.number().int().nonnegative(),
    boardsEnabled: z.number().int().nonnegative(),
    boardsTotal: z.number().int().nonnegative(),
    queries: z.array(portalQueryItemSchema),
  })
  .strict();

export const presetsResponseSchema = z
  .object({
    ok: z.literal(true),
    active: z.string().nullable(),
    presets: z.array(presetSummarySchema),
    history: z.array(presetHistoryEntrySchema),
    generation: z.number().int().nonnegative(),
    liveRevision: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .nullable(),
    params: targetingParamsSchema.nullable(),
    paramsError: z.string().nullable(),
  })
  .strict();

export const paramFileReadResponseSchema = z
  .object({
    ok: z.literal(true),
    name: presetFileNameSchema,
    content: z.string(),
    exists: z.boolean(),
    active: z.string().nullable(),
    revision: z.string().regex(/^[0-9a-f]{32}$/),
    generation: z.number().int().nonnegative(),
    liveRevision: z.string().regex(/^[0-9a-f]{32}$/),
  })
  .strict();

export const paramFileWriteBodySchema = z
  .object({
    name: presetFileNameSchema,
    content: z
      .string()
      .refine(
        (value) => Buffer.byteLength(value, "utf8") <= MAX_PARAM_FILE_BYTES,
        "Content must be a string under 500 KB.",
      ),
    expectedActive: z.string().max(40).nullable(),
    expectedRevision: z
      .string()
      .regex(/^[0-9a-f]{32}$/, "The file revision is invalid. Reload the file and try again."),
    expectedGeneration: z.number().int().nonnegative(),
  })
  .strict();

export const paramFileWriteResponseSchema = z
  .object({
    ok: z.literal(true),
    name: presetFileNameSchema,
    active: z.string().nullable(),
    revision: z.string().regex(/^[0-9a-f]{32}$/),
    generation: z.number().int().nonnegative(),
    previousLiveRevision: z.string().regex(/^[0-9a-f]{32}$/),
    liveRevision: z.string().regex(/^[0-9a-f]{32}$/),
  })
  .strict();

const expectedActiveSchema = z.string().max(40).nullable();
const expectedLiveRevisionSchema = z
  .string()
  .regex(/^[0-9a-f]{32}$/, "The workspace revision is invalid. Reload the page and try again.");

export const savePresetBodySchema = z
  .object({
    name: z.string().trim().min(1, "Preset name is required.").max(60, "Preset name is too long."),
    overwrite: z.boolean().optional(),
    expectedActive: expectedActiveSchema,
    expectedLiveRevision: expectedLiveRevisionSchema,
    expectedSnapshotRevision: expectedLiveRevisionSchema.nullable().optional(),
  })
  .strict()
  .refine((body) => body.overwrite !== true || body.expectedSnapshotRevision !== undefined, {
    message: "Overwriting a preset needs the version you reviewed.",
    path: ["expectedSnapshotRevision"],
  });

export const switchPresetBodySchema = z
  .object({
    slug: z.string().min(1, "Preset slug is required.").max(60, "Preset slug is too long."),
    expectedActive: expectedActiveSchema,
    expectedLiveRevision: expectedLiveRevisionSchema,
  })
  .strict();

export const resetPresetBodySchema = z
  .object({
    expectedActive: expectedActiveSchema,
    expectedLiveRevision: expectedLiveRevisionSchema,
  })
  .strict();

export const presetMutationResponseSchema = z
  .object({
    ok: z.literal(true),
    slug: z.string().min(1),
    note: z.string().optional(),
  })
  .strict();

export const briefRuleSectionSchema = z
  .object({
    title: z.string(),
    lines: z.array(z.string()),
  })
  .strict();

export const profileRuleSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    description: z.string(),
    title_keywords: z.array(z.string()),
    title_exclude: z.array(z.string()),
    company_keywords: z.array(z.string()),
  })
  .strict();

export const aiSortLaneSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    description: z.string(),
  })
  .strict();

export const targetingRulesResponseSchema = z
  .object({
    ok: z.literal(true),
    brief: z.array(briefRuleSectionSchema),
    profiles: z.array(profileRuleSchema),
    lanes: z.array(aiSortLaneSchema),
  })
  .strict();

export type PresetSummary = z.infer<typeof presetSummarySchema>;
export type PresetHistoryEntry = z.infer<typeof presetHistoryEntrySchema>;
export type PortalQueryItem = z.infer<typeof portalQueryItemSchema>;
export type TargetingParams = z.infer<typeof targetingParamsSchema>;
export type PresetsResponse = z.infer<typeof presetsResponseSchema>;
export type ParamFileReadResponse = z.infer<typeof paramFileReadResponseSchema>;
export type BriefRuleSection = z.infer<typeof briefRuleSectionSchema>;
export type ProfileRule = z.infer<typeof profileRuleSchema>;
export type AiSortLane = z.infer<typeof aiSortLaneSchema>;
export type TargetingRulesResponse = z.infer<typeof targetingRulesResponseSchema>;
