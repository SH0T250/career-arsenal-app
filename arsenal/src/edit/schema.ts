import { z } from "zod";
import { APPLICATION_ID_RE } from "../applications/query.ts";
import { toolIdSchema } from "../tools/schema.ts";

export const MAX_PANEL_TITLE_LENGTH = 60;
export const MAX_TOOL_NOTE_LENGTH = 200;
export const HISTORY_KEEP = 100;
export const HISTORY_VISIBLE = 25;

export const WARROOM_PANEL_IDS = ["hero", "kpis", "attention", "breakdown", "activity"] as const;

export type WarroomPanelId = (typeof WARROOM_PANEL_IDS)[number];

export type WarroomPanelGroup = "hero" | "kpis" | "main" | "side";

export interface WarroomPanelMeta {
  readonly id: WarroomPanelId;
  readonly name: string;
  readonly group: WarroomPanelGroup;
  readonly defaultTitle: string | null;
}

export const WARROOM_PANELS: readonly WarroomPanelMeta[] = [
  { id: "hero", name: "Overview header", group: "hero", defaultTitle: null },
  { id: "kpis", name: "Key numbers", group: "kpis", defaultTitle: null },
  { id: "attention", name: "Needs attention", group: "main", defaultTitle: "Needs attention" },
  {
    id: "breakdown",
    name: "Pipeline breakdown",
    group: "side",
    defaultTitle: "Pipeline breakdown",
  },
  { id: "activity", name: "Recent activity", group: "side", defaultTitle: "Recent activity" },
] as const;

export const warroomPanelIdSchema = z.enum(WARROOM_PANEL_IDS);

export const warroomPanelEntrySchema = z
  .object({
    title: z.string().max(MAX_PANEL_TITLE_LENGTH).optional(),
    hidden: z.boolean().optional(),
    order: z.number().int().min(0).max(20).optional(),
  })
  .strict();

export type WarroomPanelEntry = z.infer<typeof warroomPanelEntrySchema>;

export const warroomLayoutSchema = z
  .object({
    version: z.literal(1),
    panels: z
      .object({
        hero: warroomPanelEntrySchema.optional(),
        kpis: warroomPanelEntrySchema.optional(),
        attention: warroomPanelEntrySchema.optional(),
        breakdown: warroomPanelEntrySchema.optional(),
        activity: warroomPanelEntrySchema.optional(),
      })
      .strict(),
  })
  .strict();

export type WarroomLayout = z.infer<typeof warroomLayoutSchema>;

export const resolvedWarroomPanelSchema = z
  .object({
    id: warroomPanelIdSchema,
    name: z.string(),
    group: z.enum(["hero", "kpis", "main", "side"]),
    order: z.number().int().nonnegative(),
    hidden: z.boolean(),
    title: z.string().nullable(),
    defaultTitle: z.string().nullable(),
  })
  .strict();

export type ResolvedWarroomPanel = z.infer<typeof resolvedWarroomPanelSchema>;

export const editLayoutBodySchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("reset-layout"),
    })
    .strict(),
  z
    .object({
      op: z.literal("panel-title"),
      id: warroomPanelIdSchema,
      title: z.string().nullable().optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("panel-hidden"),
      id: warroomPanelIdSchema,
      hidden: z.boolean(),
    })
    .strict(),
  z
    .object({
      op: z.literal("panel-move"),
      id: warroomPanelIdSchema,
      dir: z.enum(["up", "down"]),
    })
    .strict(),
]);

export type EditLayoutBody = z.infer<typeof editLayoutBodySchema>;

export const editToolBodySchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("hide"),
      id: toolIdSchema,
    })
    .strict(),
  z
    .object({
      op: z.literal("show"),
      id: toolIdSchema,
    })
    .strict(),
  z
    .object({
      op: z.literal("note"),
      id: toolIdSchema,
      note: z.string().nullable().optional(),
    })
    .strict(),
]);

export type EditToolBody = z.infer<typeof editToolBodySchema>;

export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Checks that a YYYY-MM-DD string represents a real calendar date. */
export function isRealIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [yStr, mStr, dStr] = value.split("-");
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export const editFollowupBodySchema = z
  .object({
    id: z.string().regex(APPLICATION_ID_RE, "Invalid application id."),
    // Only an explicit null clears a saved date; a missing or blank date is refused.
    date: z.union(
      [z.string().trim().min(1, "Provide a follow-up date, or null to clear it."), z.null()],
      { error: "Provide a follow-up date, or null to clear it." },
    ),
  })
  .strict();

export type EditFollowupBody = z.infer<typeof editFollowupBodySchema>;

export const editUndoBodySchema = z
  .object({
    id: z.string().min(1).max(120).optional(),
    dismissBlocked: z.literal(true).optional(),
  })
  .strict()
  .refine((v) => v.dismissBlocked !== true || v.id !== undefined, {
    message: "Skipping a blocked change requires its backup id.",
  });

export type EditUndoBody = z.infer<typeof editUndoBodySchema>;

export const editHistoryItemSchema = z
  .object({
    id: z.string(),
    at: z.string(),
    file: z.string(),
    label: z.string(),
    undone: z.boolean(),
  })
  .strict();

export type EditHistoryItem = z.infer<typeof editHistoryItemSchema>;

export const editStateResponseSchema = z
  .object({
    ok: z.literal(true),
    layout: warroomLayoutSchema,
    followups: z.record(z.string(), z.string()),
    history: z.array(editHistoryItemSchema),
    nextUndo: z
      .object({
        id: z.string(),
        label: z.string(),
      })
      .strict()
      .nullable(),
  })
  .strict();

export type EditStateResponse = z.infer<typeof editStateResponseSchema>;

export const editHistoryResponseSchema = z
  .object({
    ok: z.literal(true),
    items: z.array(editHistoryItemSchema),
  })
  .strict();

export type EditHistoryResponse = z.infer<typeof editHistoryResponseSchema>;

export const editMutationResponseSchema = z
  .object({
    ok: z.literal(true),
    label: z.string(),
    state: editStateResponseSchema.omit({ ok: true }),
  })
  .strict();

export type EditMutationResponse = z.infer<typeof editMutationResponseSchema>;

export const editUndoResponseSchema = z
  .object({
    ok: z.literal(true),
    undid: z.string(),
    file: z.string(),
    state: editStateResponseSchema.omit({ ok: true }),
  })
  .strict();

export type EditUndoResponse = z.infer<typeof editUndoResponseSchema>;
