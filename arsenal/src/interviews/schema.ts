import { z } from "zod";
import type { CalendarStudyOccurrence, StudyBlockRecord } from "./study-schema.ts";

export const INTERVIEW_OUTCOMES = [
  "scheduled",
  "awaiting_outcome",
  "passed",
  "rejected",
  "cancelled",
] as const;

export type InterviewOutcome = (typeof INTERVIEW_OUTCOMES)[number];

export const INTERVIEW_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Matches arsenal/src/applications/query.ts and arsenal/public/js/router.js.
export const APPLICATION_ID_RE = /^[1-9]\d{0,15}(?:~[0-9a-f]{12}(?:~[1-9]\d{0,5})?)?$/;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const MULTILINE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export const MAX_URL_LENGTH = 2048;
export const MAX_COMPANY_LENGTH = 160;
export const MAX_ROLE_LENGTH = 160;
export const MAX_ROUND_LENGTH = 120;
export const MAX_LOCATION_LENGTH = 200;
export const MAX_NOTES_LENGTH = 4000;
export const MAX_DURATION_MINUTES = 480;
export const MIN_DURATION_MINUTES = 5;

/** Checks YYYY-MM-DD and verifies the calendar date actually exists (rejects Feb 30, etc.). */
export function isValidCalendarDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * Validates an optional HTTPS-only URL with no embedded credentials or control characters.
 * Enforces MAX_URL_LENGTH both before and after URL normalization so percent-encoded
 * Unicode URLs cannot pass on write and fail on read.
 */
export function validateHttpsUrl(
  value: string,
): { ok: true; value: string | null } | { ok: false; message: string } {
  const trimmed = value.trim();
  if (trimmed === "") return { ok: true, value: null };
  if (trimmed.length > MAX_URL_LENGTH) {
    return { ok: false, message: `Link must be at most ${MAX_URL_LENGTH} characters.` };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, message: "Link contains invalid control characters." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: "Link must be a valid https URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, message: "Link must use https." };
  }
  if (!parsed.hostname) {
    return { ok: false, message: "Link must include a host name." };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, message: "Link must not include embedded credentials." };
  }
  const normalized = parsed.toString();
  if (normalized.length > MAX_URL_LENGTH) {
    return { ok: false, message: `Link must be at most ${MAX_URL_LENGTH} characters.` };
  }
  return { ok: true, value: normalized };
}

const singleLineText = (label: string, max: number, required: boolean) =>
  z
    .string({ message: `${label} must be text.` })
    .transform((value) => value.trim())
    .refine((value) => !CONTROL_CHAR_RE.test(value), `${label} contains invalid characters.`)
    .refine((value) => !required || value.length > 0, `${label} is required.`)
    .refine((value) => value.length <= max, `${label} must be at most ${max} characters.`);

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

const requiredDate = z
  .string({ message: "Date must be YYYY-MM-DD." })
  .transform((value) => value.trim())
  .refine(isValidCalendarDate, "Date must be a valid calendar date (YYYY-MM-DD).");

const optionalDate = z
  .union([z.string({ message: "Follow-up date must be YYYY-MM-DD." }), z.null()])
  .optional()
  .transform((raw, ctx): string | null => {
    if (raw === undefined || raw === null) return null;
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    if (!isValidCalendarDate(trimmed)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Follow-up date must be a valid calendar date (YYYY-MM-DD).",
      });
      return z.NEVER;
    }
    return trimmed;
  });

const optionalTime = z
  .union([z.string({ message: "Time must be HH:MM." }), z.null()])
  .optional()
  .transform((raw, ctx): string | null => {
    if (raw === undefined || raw === null) return null;
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    if (!TIME_RE.test(trimmed)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Time must use 24-hour HH:MM format.",
      });
      return z.NEVER;
    }
    return trimmed;
  });

const optionalDuration = z
  .union([z.number(), z.null()])
  .optional()
  .transform((raw, ctx): number | null => {
    if (raw === undefined || raw === null) return null;
    if (!Number.isInteger(raw) || raw < MIN_DURATION_MINUTES || raw > MAX_DURATION_MINUTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duration must be a whole number between ${MIN_DURATION_MINUTES} and ${MAX_DURATION_MINUTES} minutes.`,
      });
      return z.NEVER;
    }
    return raw;
  });

const optionalApplicationId = z
  .union([z.string(), z.null()])
  .optional()
  .transform((raw, ctx): string | null => {
    if (raw === undefined || raw === null) return null;
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    if (trimmed.length > 40 || !APPLICATION_ID_RE.test(trimmed)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Linked application id is not valid.",
      });
      return z.NEVER;
    }
    return trimmed;
  });

const notesField = z
  .string({ message: "Notes must be text." })
  .optional()
  .transform((raw) => (raw ?? "").replace(/\r\n?/g, "\n").trimEnd())
  .refine((value) => !MULTILINE_CONTROL_RE.test(value), "Notes contain invalid control characters.")
  .refine(
    (value) => value.length <= MAX_NOTES_LENGTH,
    `Notes must be at most ${MAX_NOTES_LENGTH} characters.`,
  );

export const interviewCreateSchema = z
  .object({
    applicationId: optionalApplicationId,
    company: singleLineText("Company", MAX_COMPANY_LENGTH, true),
    role: singleLineText("Role", MAX_ROLE_LENGTH, true),
    round: singleLineText("Round", MAX_ROUND_LENGTH, true),
    interviewDate: requiredDate,
    interviewTime: optionalTime,
    durationMinutes: optionalDuration,
    location: singleLineText("Location", MAX_LOCATION_LENGTH, false).optional().default(""),
    calendarUrl: optionalHttpsUrl("Calendar link"),
    meetingUrl: optionalHttpsUrl("Meeting link"),
    outcome: z.enum(INTERVIEW_OUTCOMES).optional().default("scheduled"),
    followUpDate: optionalDate,
    notes: notesField,
  })
  .strict();

export type InterviewCreateInput = z.infer<typeof interviewCreateSchema>;

export const interviewUpdateSchema = interviewCreateSchema
  .extend({
    id: z.string().regex(INTERVIEW_ID_RE, "Interview id is not valid."),
    expectedVersion: z.number().int().positive("Expected version must be a positive integer."),
  })
  .strict();

export type InterviewUpdateInput = z.infer<typeof interviewUpdateSchema>;

export const interviewDeleteSchema = z
  .object({
    id: z.string().regex(INTERVIEW_ID_RE, "Interview id is not valid."),
    expectedVersion: z.number().int().positive("Expected version must be a positive integer."),
  })
  .strict();

export type InterviewDeleteInput = z.infer<typeof interviewDeleteSchema>;

export interface LinkedApplicationSummary {
  id: string;
  num: number;
  company: string;
  role: string;
  status: string;
}

export interface InterviewRecord {
  id: string;
  version: number;
  applicationId: string | null;
  linkedApplication: LinkedApplicationSummary | null;
  company: string;
  role: string;
  round: string;
  interviewDate: string;
  interviewTime: string | null;
  durationMinutes: number | null;
  location: string;
  calendarUrl: string | null;
  meetingUrl: string | null;
  outcome: InterviewOutcome;
  followUpDate: string | null;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface FollowUpItem {
  interview: InterviewRecord;
  dueDate: string;
  overdue: boolean;
  reason: "follow_up_date" | "awaiting_outcome" | "past_scheduled";
}

export interface CalendarDay {
  date: string;
  isToday: boolean;
  interviews: InterviewRecord[];
  followUps: FollowUpItem[];
  studyBlocks: CalendarStudyOccurrence[];
}

export interface InterviewsSummary {
  upcomingCount: number;
  nextSevenDaysCount: number;
  nextInterview: InterviewRecord | null;
  awaitingOutcomeCount: number;
  followUpDueCount: number;
  studyMinutesTwoWeeks: number;
  activeStudyBlockCount: number;
}

export interface InterviewsPayload {
  ok: true;
  today: string;
  summary: InterviewsSummary;
  calendarDays: CalendarDay[];
  upcoming: InterviewRecord[];
  followUps: FollowUpItem[];
  past: InterviewRecord[];
  interviews: InterviewRecord[];
  studyBlocks: StudyBlockRecord[];
  applications: LinkedApplicationSummary[];
}
