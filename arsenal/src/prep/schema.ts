import { z } from "zod";
import { APPLICATION_ID_RE } from "../applications/query.ts";

export const MAX_PREP_MARKDOWN_BYTES = 512 * 1024;
export const MAX_PREP_NOTES_LENGTH = 8_000;
export const MAX_CHECKLIST_ITEMS = 24;
export const MAX_CHECKLIST_LABEL_LENGTH = 200;

export const PREP_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,94}[a-z0-9])?$/;

export const applicationIdSchema = z
  .string()
  .min(1, "Application id is required.")
  .max(80, "Application id is too long.")
  .regex(APPLICATION_ID_RE, "Application id has an unsupported format.");

export const prepChecklistItemSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z0-9-]+$/, "Checklist item id must be lowercase letters, digits, or hyphens."),
    label: z.string().trim().min(1).max(MAX_CHECKLIST_LABEL_LENGTH),
    done: z.boolean(),
  })
  .strict();

export type PrepChecklistItem = z.infer<typeof prepChecklistItemSchema>;

export const prepTocItemSchema = z
  .object({
    level: z.union([z.literal(2), z.literal(3)]),
    id: z.string().min(1).max(120),
    text: z.string().min(1).max(200),
  })
  .strict();

export type PrepTocItem = z.infer<typeof prepTocItemSchema>;

export const prepPackSummarySchema = z
  .object({
    applicationId: applicationIdSchema,
    slug: z.string().min(1).max(100),
    company: z.string(),
    role: z.string(),
    fileRel: z.string(),
    ready: z.boolean(),
    builtAt: z.string().nullable(),
    updatedAt: z.string().nullable(),
    checklistDone: z.number().int().nonnegative(),
    checklistTotal: z.number().int().nonnegative(),
    sources: z.array(z.string()),
    version: z.number().int().nonnegative(),
  })
  .strict();

export type PrepPackSummary = z.infer<typeof prepPackSummarySchema>;

export const prepPackDetailSchema = z
  .object({
    applicationId: applicationIdSchema,
    slug: z.string().min(1).max(100),
    company: z.string(),
    role: z.string(),
    fileRel: z.string(),
    ready: z.boolean(),
    builtAt: z.string().nullable(),
    updatedAt: z.string().nullable(),
    sources: z.array(z.string()),
    checklist: z.array(prepChecklistItemSchema).max(MAX_CHECKLIST_ITEMS),
    customNotes: z.string().max(MAX_PREP_NOTES_LENGTH),
    markdown: z.string(),
    toc: z.array(prepTocItemSchema),
    backupCount: z.number().int().nonnegative(),
    version: z.number().int().nonnegative(),
  })
  .strict();

export type PrepPackDetail = z.infer<typeof prepPackDetailSchema>;

export const prepListResponseSchema = z
  .object({
    ok: z.literal(true),
    items: z.array(prepPackSummarySchema),
    byApplicationId: z.record(z.string(), prepPackSummarySchema),
  })
  .strict();

export type PrepListResponse = z.infer<typeof prepListResponseSchema>;

export const prepDetailResponseSchema = z
  .object({
    ok: z.literal(true),
    pack: prepPackDetailSchema,
  })
  .strict();

export type PrepDetailResponse = z.infer<typeof prepDetailResponseSchema>;

export const prepBuildBodySchema = z
  .object({
    applicationId: applicationIdSchema,
    preserveNotes: z.boolean().optional(),
    expectedVersion: z.number().int().min(0).optional(),
  })
  .strict();

export type PrepBuildBody = z.infer<typeof prepBuildBodySchema>;

export const prepPatchBodySchema = z
  .object({
    applicationId: applicationIdSchema,
    expectedVersion: z.number().int().min(1),
    checklist: z.array(prepChecklistItemSchema).max(MAX_CHECKLIST_ITEMS).optional(),
    customNotes: z.string().max(MAX_PREP_NOTES_LENGTH).optional(),
    markdown: z
      .string()
      .refine((v) => v.trim().length > 0, "Markdown cannot be empty.")
      .optional(),
  })
  .strict()
  .refine(
    (v) => v.checklist !== undefined || v.customNotes !== undefined || v.markdown !== undefined,
    { message: "Provide checklist, customNotes, or markdown to update." },
  );

export type PrepPatchBody = z.infer<typeof prepPatchBodySchema>;

export const DEFAULT_CHECKLIST: readonly PrepChecklistItem[] = [
  {
    id: "review-jd",
    label: "Review job description and core requirements",
    done: false,
  },
  {
    id: "check-logistics",
    label: "Verify interview time zone, meeting link, and audio/video setup",
    done: false,
  },
  {
    id: "prep-stories",
    label: "Select 3 concrete stories from your story bank tied to this role",
    done: false,
  },
  {
    id: "prepare-questions",
    label: "Prepare 3 role-specific questions for the interviewer",
    done: false,
  },
  {
    id: "review-comp",
    label: "Review compensation target, notice period, and logistics",
    done: false,
  },
  {
    id: "send-followup",
    label: "Send a concise thank-you note within 24 hours",
    done: false,
  },
];
