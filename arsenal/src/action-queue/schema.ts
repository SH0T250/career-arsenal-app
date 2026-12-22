import { z } from "zod";

export const ACTION_QUEUE_STATUSES = ["open", "done", "dismissed", "closed"] as const;
export type ActionQueueStatus = (typeof ACTION_QUEUE_STATUSES)[number];

export const ACTION_QUEUE_AUTO_RULES = ["", "mail-sweep"] as const;
export type ActionQueueAutoRule = (typeof ACTION_QUEUE_AUTO_RULES)[number];

export const MAX_ACTION_QUEUE_OPEN_ITEMS = 20;
export const MAX_ACTION_QUEUE_DONE_ITEMS = 50;
export const MAIL_SWEEP_MAX_HOURS = 72;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HASH_LINK_RE = /^#[\w/-]{1,40}$/;

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const parts = value.split("-").map(Number);
  const year = parts[0] ?? 0;
  const month = parts[1] ?? 0;
  const day = parts[2] ?? 0;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

/**
 * Only in-page hash links (#page or #page/sub) or credential-free https URLs survive.
 * Rejects javascript:, http:, data:, protocol-relative //, spaces, and embedded URL credentials.
 * Returns the normalized URL string when valid, or "" otherwise.
 */
export function sanitizeActionLink(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return "";
  if (HASH_LINK_RE.test(s)) return s;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== "https:") return "";
    if (parsed.username || parsed.password) return "";
    return parsed.href;
  } catch {
    return "";
  }
}

export function normalizeAutoRule(raw: unknown): ActionQueueAutoRule {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return s === "mail-sweep" ? "mail-sweep" : "";
}

const isoDateField = z
  .string()
  .trim()
  .refine((v) => v === "" || isValidIsoDate(v), "Date must be YYYY-MM-DD.");

const linkField = z
  .string()
  .trim()
  .max(500, "Link must be 500 characters or fewer.")
  .refine(
    (v) => v === "" || sanitizeActionLink(v) !== "",
    "Link must be a #page hash or an https URL without embedded credentials.",
  );

const autoRuleField = z.enum(ACTION_QUEUE_AUTO_RULES);

export const actionQueueCreateSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1, "Title is required.")
      .max(120, "Title must be 120 characters or fewer."),
    detail: z
      .string()
      .trim()
      .max(400, "Detail must be 400 characters or fewer.")
      .optional()
      .default(""),
    addedDate: isoDateField.optional().default(""),
    by: z
      .string()
      .trim()
      .max(40, "Added by must be 40 characters or fewer.")
      .optional()
      .default(""),
    link: linkField.optional().default(""),
    autoRule: autoRuleField.optional().default(""),
  })
  .strict();

export const actionQueueUpdateSchema = z
  .object({
    id: z.string().trim().min(1, "Item id is required.").max(60),
    version: z.number().int().min(1, "Version must be a positive integer."),
    title: z
      .string()
      .trim()
      .min(1, "Title is required.")
      .max(120, "Title must be 120 characters or fewer.")
      .optional(),
    detail: z.string().trim().max(400, "Detail must be 400 characters or fewer.").optional(),
    addedDate: isoDateField.optional(),
    by: z.string().trim().max(40, "Added by must be 40 characters or fewer.").optional(),
    link: linkField.optional(),
    autoRule: autoRuleField.optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.title !== undefined ||
      data.detail !== undefined ||
      data.addedDate !== undefined ||
      data.by !== undefined ||
      data.link !== undefined ||
      data.autoRule !== undefined,
    "At least one field must be provided to update.",
  );

export const actionQueueCheckSchema = z
  .object({
    id: z.string().trim().min(1, "Item id is required.").max(60),
    done: z.boolean(),
    version: z.number().int().min(1, "Version must be a positive integer."),
  })
  .strict();

export const actionQueueDeleteSchema = z
  .object({
    id: z.string().trim().min(1, "Item id is required.").max(60),
    version: z.number().int().min(1, "Version must be a positive integer."),
  })
  .strict();

export type ActionQueueCreateInput = z.infer<typeof actionQueueCreateSchema>;
export type ActionQueueUpdateInput = z.infer<typeof actionQueueUpdateSchema>;
export type ActionQueueCheckInput = z.infer<typeof actionQueueCheckSchema>;
export type ActionQueueDeleteInput = z.infer<typeof actionQueueDeleteSchema>;

export interface ActionQueueOpenItem {
  id: string;
  version: number;
  title: string;
  detail: string;
  added: string;
  by: string;
  link: string;
  autoRule: ActionQueueAutoRule;
}

export interface ActionQueueDoneItem {
  id: string;
  version: number;
  title: string;
  doneAt: string;
}

export interface ActionQueueCounts {
  open: number;
  totalOpen: number;
  done: number;
  autoHidden: number;
  capped: boolean;
}

export interface ActionQueueListResponse {
  ok: true;
  updated: string;
  mailScannedAt: string;
  items: ActionQueueOpenItem[];
  done: ActionQueueDoneItem[];
  counts: ActionQueueCounts;
}
