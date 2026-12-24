import { z } from "zod";
import { INTERVIEW_ID_RE, isValidCalendarDate, validateHttpsUrl } from "./schema.ts";

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const MULTILINE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export const MAX_STUDY_TITLE_LENGTH = 120;
export const MAX_STUDY_NOTES_LENGTH = 1000;
export const MIN_STUDY_DURATION_MINUTES = 15;
export const MAX_STUDY_DURATION_MINUTES = 480;
export const MAX_DAY_END_MINUTES = 23 * 60 + 59; // 23:59 so endTime stays on the same calendar day

/** Parses validated HH:MM into minutes since midnight. */
export function timeToMinutes(timeStr: string): number {
  const [h, m] = timeStr.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** Formats minutes since midnight (0..1439) as 24-hour HH:MM. */
export function minutesToTime(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(MAX_DAY_END_MINUTES, Math.trunc(totalMinutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** Computes end time HH:MM from validated startTime and durationMinutes. */
export function computeStudyEndTime(startTime: string, durationMinutes: number): string {
  return minutesToTime(timeToMinutes(startTime) + durationMinutes);
}

/** True when startTime + durationMinutes finishes on or before 23:59. */
export function fitsWithinSameDay(startTime: string, durationMinutes: number): boolean {
  return timeToMinutes(startTime) + durationMinutes <= MAX_DAY_END_MINUTES;
}

const studyTitleField = z
  .string({ message: "Title must be text." })
  .transform((value) => value.trim())
  .refine((value) => !CONTROL_CHAR_RE.test(value), "Title contains invalid characters.")
  .refine((value) => value.length > 0, "Title is required.")
  .refine(
    (value) => value.length <= MAX_STUDY_TITLE_LENGTH,
    `Title must be at most ${MAX_STUDY_TITLE_LENGTH} characters.`,
  );

const studyDaysField = z
  .array(
    z
      .number({ message: "Days must be weekday numbers 0 through 6." })
      .int("Days must be whole weekday numbers 0 through 6.")
      .min(0, "Days must be between 0 (Sunday) and 6 (Saturday).")
      .max(6, "Days must be between 0 (Sunday) and 6 (Saturday)."),
    { message: "Select at least one day of the week." },
  )
  .min(1, "Select at least one day of the week.")
  .max(7, "At most 7 days can be selected.")
  .transform((days) => [...new Set(days)].sort((a, b) => a - b));

const studyStartTimeField = z
  .string({ message: "Start time must be HH:MM." })
  .transform((value) => value.trim())
  .refine((value) => TIME_RE.test(value), "Start time must use 24-hour HH:MM format.");

const studyDurationField = z
  .number({ message: "Duration must be a whole number of minutes." })
  .int("Duration must be a whole number of minutes.")
  .min(
    MIN_STUDY_DURATION_MINUTES,
    `Duration must be between ${MIN_STUDY_DURATION_MINUTES} and ${MAX_STUDY_DURATION_MINUTES} minutes.`,
  )
  .max(
    MAX_STUDY_DURATION_MINUTES,
    `Duration must be between ${MIN_STUDY_DURATION_MINUTES} and ${MAX_STUDY_DURATION_MINUTES} minutes.`,
  );

function parseNullableStartDate(raw: string | null, ctx: z.RefinementCtx): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (!isValidCalendarDate(trimmed)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Start date must be a valid calendar date (YYYY-MM-DD).",
    });
    return z.NEVER;
  }
  return trimmed;
}

function parseNullableCalendarUrl(raw: string | null, ctx: z.RefinementCtx): string | null {
  if (raw === null) return null;
  const checked = validateHttpsUrl(raw);
  if (!checked.ok) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Calendar link: ${checked.message}`,
    });
    return z.NEVER;
  }
  return checked.value;
}

const optionalStartDateField = z
  .union([z.string({ message: "Start date must be YYYY-MM-DD." }), z.null()])
  .optional()
  .transform((raw, ctx): string | null =>
    raw === undefined ? null : parseNullableStartDate(raw, ctx),
  );

const patchStartDateField = z
  .union([z.string({ message: "Start date must be YYYY-MM-DD." }), z.null()])
  .optional()
  .transform((raw, ctx): string | null | undefined =>
    raw === undefined ? undefined : parseNullableStartDate(raw, ctx),
  );

const optionalCalendarUrlField = z
  .union([z.string({ message: "Calendar link must be text." }), z.null()])
  .optional()
  .transform((raw, ctx): string | null =>
    raw === undefined ? null : parseNullableCalendarUrl(raw, ctx),
  );

const patchCalendarUrlField = z
  .union([z.string({ message: "Calendar link must be text." }), z.null()])
  .optional()
  .transform((raw, ctx): string | null | undefined =>
    raw === undefined ? undefined : parseNullableCalendarUrl(raw, ctx),
  );

const studyNotesField = z
  .string({ message: "Notes must be text." })
  .optional()
  .transform((raw) => (raw ?? "").replace(/\r\n?/g, "\n").trimEnd())
  .refine((value) => !MULTILINE_CONTROL_RE.test(value), "Notes contain invalid control characters.")
  .refine(
    (value) => value.length <= MAX_STUDY_NOTES_LENGTH,
    `Notes must be at most ${MAX_STUDY_NOTES_LENGTH} characters.`,
  );

export const studyBlockCreateSchema = z
  .object({
    title: studyTitleField,
    days: studyDaysField,
    startTime: studyStartTimeField,
    durationMinutes: studyDurationField,
    startDate: optionalStartDateField,
    calendarUrl: optionalCalendarUrlField,
    notes: studyNotesField,
    enabled: z.boolean({ message: "Active flag must be true or false." }).optional().default(true),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!fitsWithinSameDay(data.startTime, data.durationMinutes)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["durationMinutes"],
        message: "Study block must finish by 23:59 on the same day.",
      });
    }
  });

export type StudyBlockCreateInput = z.infer<typeof studyBlockCreateSchema>;

export const studyBlockUpdateSchema = z
  .object({
    id: z.string().regex(INTERVIEW_ID_RE, "Study block id is not valid."),
    expectedVersion: z.number().int().positive("Expected version must be a positive integer."),
    title: studyTitleField.optional(),
    days: studyDaysField.optional(),
    startTime: studyStartTimeField.optional(),
    durationMinutes: studyDurationField.optional(),
    startDate: patchStartDateField,
    calendarUrl: patchCalendarUrlField,
    notes: z
      .string({ message: "Notes must be text." })
      .transform((raw) => raw.replace(/\r\n?/g, "\n").trimEnd())
      .refine(
        (value) => !MULTILINE_CONTROL_RE.test(value),
        "Notes contain invalid control characters.",
      )
      .refine(
        (value) => value.length <= MAX_STUDY_NOTES_LENGTH,
        `Notes must be at most ${MAX_STUDY_NOTES_LENGTH} characters.`,
      )
      .optional(),
    enabled: z.boolean({ message: "Active flag must be true or false." }).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasUpdate =
      data.title !== undefined ||
      data.days !== undefined ||
      data.startTime !== undefined ||
      data.durationMinutes !== undefined ||
      data.startDate !== undefined ||
      data.calendarUrl !== undefined ||
      data.notes !== undefined ||
      data.enabled !== undefined;
    if (!hasUpdate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide at least one field to update.",
      });
    }
    if (
      data.startTime !== undefined &&
      data.durationMinutes !== undefined &&
      !fitsWithinSameDay(data.startTime, data.durationMinutes)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["durationMinutes"],
        message: "Study block must finish by 23:59 on the same day.",
      });
    }
  });

export type StudyBlockUpdateInput = z.infer<typeof studyBlockUpdateSchema>;

export const studyBlockDeleteSchema = z
  .object({
    id: z.string().regex(INTERVIEW_ID_RE, "Study block id is not valid."),
    expectedVersion: z.number().int().positive("Expected version must be a positive integer."),
  })
  .strict();

export type StudyBlockDeleteInput = z.infer<typeof studyBlockDeleteSchema>;

export interface StudyBlockRecord {
  id: string;
  version: number;
  title: string;
  days: number[];
  startTime: string;
  endTime: string;
  durationMinutes: number;
  startDate: string | null;
  calendarUrl: string | null;
  notes: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CalendarStudyOccurrence {
  blockId: string;
  title: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  calendarUrl: string | null;
}
