import { z } from "zod";

export const MAIL_ITEM_KINDS = ["action", "reply", "confirmation", "outreach", "gig"] as const;
export type MailItemKind = (typeof MAIL_ITEM_KINDS)[number];

export const MAIL_REPLY_KINDS = ["interview", "rejection", "recruiter", "other"] as const;
export type MailReplyKind = (typeof MAIL_REPLY_KINDS)[number];

export const MAIL_OUTREACH_STATES = ["awaiting_you", "replied", "you_sent", "none"] as const;
export type MailOutreachState = (typeof MAIL_OUTREACH_STATES)[number];

export const MAIL_CONFIRM_STATES = ["ok", "gap"] as const;
export type MailConfirmState = (typeof MAIL_CONFIRM_STATES)[number];

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const candidate = new Date(Date.UTC(year, month - 1, day));
  return (
    candidate.getUTCFullYear() === year &&
    candidate.getUTCMonth() === month - 1 &&
    candidate.getUTCDate() === day
  );
}

export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  return isRealCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

export function isValidScannedAt(value: string): boolean {
  const match = ISO_DATETIME_RE.exec(value);
  if (!match) return false;
  if (!isRealCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))) return false;
  const parsed = Date.parse(value.length === 10 ? `${value}T00:00:00Z` : value);
  return !Number.isNaN(parsed);
}

function cleanText(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim();
}

function cleanLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

const optionalIsoDateSchema = z
  .union([z.string(), z.null(), z.undefined()])
  .optional()
  .transform((value) => {
    if (value == null) return null;
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  })
  .refine((value) => value === null || isValidIsoDate(value), {
    message: "Date must be a valid YYYY-MM-DD value.",
  });

const optionalScannedAtSchema = z
  .union([z.string(), z.null(), z.undefined()])
  .optional()
  .transform((value) => {
    if (value == null) return null;
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  })
  .refine((value) => value === null || isValidScannedAt(value), {
    message: "Sweep date must be a valid YYYY-MM-DD or ISO timestamp.",
  });

const optionalAppNumSchema = z
  .union([z.number(), z.string(), z.null(), z.undefined()])
  .optional()
  .transform((value, ctx) => {
    if (value == null || value === "") return null;
    const num = typeof value === "number" ? value : Number(value.trim());
    if (!Number.isInteger(num) || num < 1 || num > 999_999) {
      ctx.addIssue({
        code: "custom",
        message: "Application number must be a whole number starting at 1.",
      });
      return z.NEVER;
    }
    return num;
  });

const lineField = (max: number, label: string) =>
  z
    .string()
    .optional()
    .default("")
    .transform(cleanLine)
    .refine((value) => value.length <= max, {
      message: `${label} must be ${max} characters or fewer.`,
    });

const multiLineField = (max: number, label: string) =>
  z
    .string()
    .optional()
    .default("")
    .transform(cleanText)
    .refine((value) => value.length <= max, {
      message: `${label} must be ${max} characters or fewer.`,
    });

const itemFieldsBase = z.object({
  kind: z.enum(MAIL_ITEM_KINDS),
  appNum: optionalAppNumSchema,
  eventDate: optionalIsoDateSchema,
  who: lineField(140, "Who or company"),
  firm: lineField(140, "Firm"),
  role: lineField(180, "Role"),
  channel: lineField(60, "Channel"),
  title: multiLineField(400, "Summary"),
  detail: multiLineField(2000, "Details"),
  replyKind: z
    .union([z.enum(MAIL_REPLY_KINDS), z.literal("")])
    .optional()
    .default(""),
  outreachState: z
    .union([z.enum(MAIL_OUTREACH_STATES), z.literal("")])
    .optional()
    .default(""),
  confirmState: z
    .union([z.enum(MAIL_CONFIRM_STATES), z.literal("")])
    .optional()
    .default(""),
  done: z.boolean().optional().default(false),
});

function validateKindSpecificFields(
  data: z.infer<typeof itemFieldsBase>,
  ctx: z.RefinementCtx,
): void {
  if (data.kind === "action") {
    if (!data.who) {
      ctx.addIssue({ code: "custom", path: ["who"], message: "Who is required for action items." });
    }
    if (!data.title) {
      ctx.addIssue({
        code: "custom",
        path: ["title"],
        message: "What to do is required for action items.",
      });
    }
  } else if (data.kind === "reply") {
    if (!data.who) {
      ctx.addIssue({ code: "custom", path: ["who"], message: "Company is required for replies." });
    }
    if (!data.title) {
      ctx.addIssue({
        code: "custom",
        path: ["title"],
        message: "What they said is required for replies.",
      });
    }
  } else if (data.kind === "confirmation") {
    if (data.appNum === null) {
      ctx.addIssue({
        code: "custom",
        path: ["appNum"],
        message: "Application number is required for confirmations.",
      });
    }
  } else if (data.kind === "outreach") {
    if (!data.who) {
      ctx.addIssue({
        code: "custom",
        path: ["who"],
        message: "Recruiter name is required for recruiter outreach.",
      });
    }
  } else if (data.kind === "gig") {
    if (!data.who) {
      ctx.addIssue({
        code: "custom",
        path: ["who"],
        message: "Platform name is required for gig platform entries.",
      });
    }
    if (!data.title) {
      ctx.addIssue({
        code: "custom",
        path: ["title"],
        message: "Note is required for gig platform entries.",
      });
    }
  }
}

export const mailItemCreateSchema = itemFieldsBase.strict().superRefine(validateKindSpecificFields);

export const mailItemUpdateSchema = itemFieldsBase
  .extend({
    id: z.string().trim().min(1, "Item id is required.").max(120),
    expectedVersion: z.number().int().min(1, "expectedVersion must be at least 1."),
  })
  .strict()
  .superRefine(validateKindSpecificFields);

export const mailItemTriageSchema = z
  .object({
    id: z.string().trim().min(1, "Item id is required.").max(120),
    expectedVersion: z.number().int().min(1, "expectedVersion must be at least 1."),
    done: z.boolean().optional(),
    outreachState: z.enum(MAIL_OUTREACH_STATES).optional(),
    confirmState: z.enum(MAIL_CONFIRM_STATES).optional(),
    detail: z
      .string()
      .transform(cleanText)
      .refine((value) => value.length <= 2000, {
        message: "Details must be 2000 characters or fewer.",
      })
      .optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.done !== undefined ||
      data.outreachState !== undefined ||
      data.confirmState !== undefined,
    {
      message: "Provide done, outreachState, or confirmState to update.",
    },
  );

export const mailItemDeleteSchema = z
  .object({
    id: z.string().trim().min(1, "Item id is required.").max(120),
    expectedVersion: z.number().int().min(1, "expectedVersion must be at least 1."),
  })
  .strict();

export const mailMetaUpdateSchema = z
  .object({
    expectedVersion: z.number().int().min(1, "expectedVersion must be at least 1."),
    scannedAt: optionalScannedAtSchema,
    labels: z
      .record(z.string(), z.number().int().min(0).max(999_999))
      .optional()
      .default({})
      .superRefine((record, ctx) => {
        // Reject instead of silently dropping labels, so a save never reports
        // success while leaving some label counts out.
        const names = new Set<string>();
        for (const rawKey of Object.keys(record)) {
          const key = cleanLine(rawKey);
          if (!key) continue;
          if (key === "__proto__" || key === "constructor" || key === "prototype") {
            ctx.addIssue({ code: "custom", message: "That mailbox label name is not allowed." });
            continue;
          }
          if (key.length > 60) {
            ctx.addIssue({
              code: "custom",
              message: "Mailbox label names must be 60 characters or fewer.",
            });
          }
          names.add(key);
        }
        const count = names.size;
        if (count > 20) {
          ctx.addIssue({
            code: "custom",
            message: "Use 20 mailbox labels or fewer (you entered " + String(count) + ").",
          });
        }
      })
      .transform((record) => {
        const cleaned: Record<string, number> = {};
        for (const [rawKey, value] of Object.entries(record)) {
          const key = cleanLine(rawKey);
          if (!key || key === "__proto__" || key === "constructor" || key === "prototype") continue;
          cleaned[key] = value;
        }
        return cleaned;
      }),
    notes: multiLineField(1000, "Notes"),
  })
  .strict();

export type MailItemCreateInput = z.infer<typeof mailItemCreateSchema>;
export type MailItemUpdateInput = z.infer<typeof mailItemUpdateSchema>;
export type MailItemTriageInput = z.infer<typeof mailItemTriageSchema>;
export type MailItemDeleteInput = z.infer<typeof mailItemDeleteSchema>;
export type MailMetaUpdateInput = z.infer<typeof mailMetaUpdateSchema>;

export interface EmailSweepItemRecord {
  id: string;
  version: number;
  kind: MailItemKind;
  appNum: number | null;
  eventDate: string | null;
  who: string;
  firm: string;
  role: string;
  channel: string;
  title: string;
  detail: string;
  replyKind: MailReplyKind | "";
  outreachState: MailOutreachState | "";
  confirmState: MailConfirmState | "";
  done: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface EmailSweepMetaRecord {
  version: number;
  scannedAt: string | null;
  labels: Record<string, number>;
  notes: string;
  updatedAt: string;
}

export interface EmailSweepAppRef {
  id: string;
  num: number;
  company: string;
  role: string;
  statusId: string | null;
  statusLabel: string;
  appliedDate: string | null;
  date: string;
}

export interface EmailSweepSummary {
  needsAction: number;
  overdueAction: number;
  doneAction: number;
  repliesTotal: number;
  recruitersWaiting: number;
  recruitersTotal: number;
  confirmedOk: number;
  confirmedTotal: number;
  confirmationGaps: number;
  confirmationUnscanned: number;
  gigTotal: number;
}

export interface EmailSweepListResponse {
  ok: true;
  today: string;
  meta: EmailSweepMetaRecord;
  items: EmailSweepItemRecord[];
  applications: EmailSweepAppRef[];
  summary: EmailSweepSummary;
}
