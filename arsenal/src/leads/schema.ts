import { z } from "zod";
import { isValidCalendarDate, validateHttpsUrl } from "../interviews/schema.ts";

export const LEAD_KINDS = ["posting", "linkedin_message", "onsite"] as const;
export type LeadKind = (typeof LEAD_KINDS)[number];

export const LEAD_STATUSES = ["new", "reviewing", "saved", "applied", "dismissed"] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

export const LEAD_LANES = ["career_track", "off_target", "unsorted"] as const;
export type LeadLane = (typeof LEAD_LANES)[number];

export const LEAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const MULTILINE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export const MAX_COMPANY_LENGTH = 160;
export const MAX_ROLE_LENGTH = 160;
export const MAX_LOCATION_LENGTH = 200;
export const MAX_REGION_LENGTH = 120;
export const MAX_SOURCE_LENGTH = 120;
export const MAX_SENDER_LENGTH = 120;
export const MAX_PREVIEW_LENGTH = 600;
export const MAX_NOTES_LENGTH = 4000;
export const MAX_REGION_LABEL_LENGTH = 60;
export const MAX_REGION_TERMS_LENGTH = 300;
export const MAX_REGION_TERM_COUNT = 25;

const singleLineText = (label: string, max: number, required: boolean) =>
  z
    .string({ message: `${label} must be text.` })
    .transform((value) => value.trim())
    .refine((value) => !CONTROL_CHAR_RE.test(value), `${label} contains invalid characters.`)
    .refine((value) => !required || value.length > 0, `${label} is required.`)
    .refine((value) => value.length <= max, `${label} must be at most ${max} characters.`);

const optionalSingleLineText = (label: string, max: number) =>
  singleLineText(label, max, false).optional().default("");

const optionalHttpsUrl = (label: string) =>
  z
    .union([z.string({ message: `${label} must be text.` }), z.null()])
    .optional()
    .transform((raw, ctx): string | null => {
      if (raw === undefined || raw === null) return null;
      const checked = validateHttpsUrl(raw);
      if (!checked.ok) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label}: ${checked.message}` });
        return z.NEVER;
      }
      return checked.value;
    });

const optionalDate = (label: string) =>
  z
    .union([z.string({ message: `${label} must be YYYY-MM-DD.` }), z.null()])
    .optional()
    .transform((raw, ctx): string | null => {
      if (raw === undefined || raw === null) return null;
      const trimmed = raw.trim();
      if (trimmed === "") return null;
      if (!isValidCalendarDate(trimmed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${label} must be a valid calendar date (YYYY-MM-DD).`,
        });
        return z.NEVER;
      }
      return trimmed;
    });

const multilineText = (label: string, max: number) =>
  z
    .string({ message: `${label} must be text.` })
    .optional()
    .transform((raw) => (raw ?? "").replace(/\r\n?/g, "\n").trimEnd())
    .refine((value) => !MULTILINE_CONTROL_RE.test(value), `${label} contains invalid characters.`)
    .refine((value) => value.length <= max, `${label} must be at most ${max} characters.`);

export const leadCreateSchema = z
  .object({
    kind: z.enum(LEAD_KINDS).optional().default("posting"),
    company: singleLineText("Company", MAX_COMPANY_LENGTH, true),
    role: singleLineText("Role", MAX_ROLE_LENGTH, true),
    location: optionalSingleLineText("Location", MAX_LOCATION_LENGTH),
    region: optionalSingleLineText("Region", MAX_REGION_LENGTH),
    source: optionalSingleLineText("Source", MAX_SOURCE_LENGTH),
    url: optionalHttpsUrl("Link"),
    status: z.enum(LEAD_STATUSES).optional().default("new"),
    lane: z.enum(LEAD_LANES).optional().default("unsorted"),
    remoteOk: z.boolean().optional().default(false),
    unread: z.boolean().optional().default(false),
    inmail: z.boolean().optional().default(false),
    senderName: optionalSingleLineText("Sender", MAX_SENDER_LENGTH),
    messagePreview: multilineText("Message preview", MAX_PREVIEW_LENGTH),
    postedDate: optionalDate("Posted date"),
    notes: multilineText("Notes", MAX_NOTES_LENGTH),
  })
  .strict();

export type LeadCreateInput = z.infer<typeof leadCreateSchema>;

export const leadUpdateSchema = leadCreateSchema
  .extend({
    id: z.string().regex(LEAD_ID_RE, "Lead id is not valid."),
    expectedVersion: z.number().int().positive("Expected version must be a positive integer."),
  })
  .strict();

export type LeadUpdateInput = z.infer<typeof leadUpdateSchema>;

export const leadTriageSchema = z
  .object({
    id: z.string().regex(LEAD_ID_RE, "Lead id is not valid."),
    expectedVersion: z.number().int().positive("Expected version must be a positive integer."),
    status: z.enum(LEAD_STATUSES).optional(),
    lane: z.enum(LEAD_LANES).optional(),
    unread: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) => data.status !== undefined || data.lane !== undefined || data.unread !== undefined,
    "At least one field (status, lane, or unread) is required.",
  );

export type LeadTriageInput = z.infer<typeof leadTriageSchema>;

export const leadDeleteSchema = z
  .object({
    id: z.string().regex(LEAD_ID_RE, "Lead id is not valid."),
    expectedVersion: z.number().int().positive("Expected version must be a positive integer."),
  })
  .strict();

export type LeadDeleteInput = z.infer<typeof leadDeleteSchema>;

export const leadRegionConfigSchema = z
  .object({
    expectedVersion: z
      .number()
      .int()
      .nonnegative("Expected version must be a non-negative integer."),
    label: singleLineText("Region label", MAX_REGION_LABEL_LENGTH, false),
    terms: z
      .string({ message: "Region terms must be text." })
      .transform((value) => value.trim())
      .refine((value) => !CONTROL_CHAR_RE.test(value), "Region terms contain invalid characters.")
      .refine(
        (value) => value.length <= MAX_REGION_TERMS_LENGTH,
        `Region terms must be at most ${MAX_REGION_TERMS_LENGTH} characters.`,
      )
      .refine(
        (value) => parseRegionTerms(value).length <= MAX_REGION_TERM_COUNT,
        `Region terms may include at most ${MAX_REGION_TERM_COUNT} entries.`,
      ),
  })
  .strict();

export type LeadRegionConfigInput = z.infer<typeof leadRegionConfigSchema>;

/** Splits comma- or semicolon-delimited region terms into clean deduplicated tokens. */
export function parseRegionTerms(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,;]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export interface JobLeadRecord {
  id: string;
  version: number;
  kind: LeadKind;
  company: string;
  role: string;
  location: string;
  region: string;
  source: string;
  url: string | null;
  status: LeadStatus;
  lane: LeadLane;
  remoteOk: boolean;
  unread: boolean;
  inmail: boolean;
  senderName: string;
  messagePreview: string;
  postedDate: string | null;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface LeadRegionConfig {
  version: number;
  label: string;
  terms: string;
  parsedTerms: string[];
  updatedAt: string | null;
}

export interface JobLeadsSummary {
  totalActiveCount: number;
  postingsCount: number;
  messagesCount: number;
  unreadMessagesCount: number;
  onsiteTotalCount: number;
  onsiteMatchingCount: number;
  savedCount: number;
  reviewingCount: number;
}

export interface JobLeadsPayload {
  leads: JobLeadRecord[];
  summary: JobLeadsSummary;
  regionConfig: LeadRegionConfig;
  generatedAt: string;
}
