import { z } from "zod";

export const toolStatusSchema = z.enum(["green", "yellow", "red", "gray"]);
export type ToolStatus = z.infer<typeof toolStatusSchema>;

export const TOOL_IDS = [
  "node",
  "database",
  "tracker",
  "scan",
  "ai-sort",
  "targeting",
  "playwright",
  "alerts",
  "email-sweep",
  "calendar",
] as const;

export const toolIdSchema = z.enum(TOOL_IDS);
export type ToolId = z.infer<typeof toolIdSchema>;

export const toolDetailSchema = z
  .object({
    name: z.string(),
    status: z.string(),
    why: z.string(),
  })
  .strict();

export type ToolDetail = z.infer<typeof toolDetailSchema>;

export const toolSourceSchema = z.enum(["check", "connector-status.json"]);
export type ToolSource = z.infer<typeof toolSourceSchema>;

export const toolItemSchema = z
  .object({
    id: toolIdSchema,
    name: z.string(),
    purpose: z.string(),
    where: z.string(),
    connector: z.boolean(),
    source: toolSourceSchema,
    status: toolStatusSchema,
    reason: z.string(),
    checked: z.string().nullable(),
    details: z.array(toolDetailSchema),
    hidden: z.boolean(),
    note: z.string(),
    checking: z.boolean(),
  })
  .strict();

export type ToolItem = z.infer<typeof toolItemSchema>;

export const toolsCountsSchema = z
  .object({
    green: z.number().int().nonnegative(),
    yellow: z.number().int().nonnegative(),
    red: z.number().int().nonnegative(),
    gray: z.number().int().nonnegative(),
  })
  .strict();

export type ToolsCounts = z.infer<typeof toolsCountsSchema>;

export const toolsResponseSchema = z
  .object({
    updated: z.string().nullable(),
    nextRefreshMinutes: z.number().int().positive(),
    running: z.boolean(),
    connectorUpdated: z.string().nullable(),
    counts: toolsCountsSchema,
    tools: z.array(toolItemSchema),
  })
  .strict();

export type ToolsResponse = z.infer<typeof toolsResponseSchema>;

export const recheckBodySchema = z
  .object({
    id: z.union([z.literal("all"), toolIdSchema]).optional(),
  })
  .strict();

export type RecheckBody = z.infer<typeof recheckBodySchema>;

export const recheckResponseSchema = z
  .object({
    ok: z.literal(true),
    started: z.union([z.literal("all"), toolIdSchema]),
    data: toolsResponseSchema,
  })
  .strict();

export type RecheckResponse = z.infer<typeof recheckResponseSchema>;

export const prefsOpBodySchema = z.discriminatedUnion("op", [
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
      note: z.string().max(400),
    })
    .strict(),
]);

export type PrefsOpBody = z.infer<typeof prefsOpBodySchema>;

export const prefsResponseSchema = z
  .object({
    ok: z.literal(true),
    label: z.string(),
    data: toolsResponseSchema,
  })
  .strict();

export type PrefsResponse = z.infer<typeof prefsResponseSchema>;
