import { z } from "zod";

export const DOCUMENT_FILE_KINDS = ["cv", "cover", "prep", "jd", "report", "data"] as const;
export type DocumentFileKind = (typeof DOCUMENT_FILE_KINDS)[number];

export const KIND_ORDER: Readonly<Record<DocumentFileKind, number>> = Object.freeze({
  cv: 0,
  cover: 1,
  prep: 2,
  jd: 3,
  report: 4,
  data: 5,
});

export const DEFAULT_STAGING_FOLDER = "Not Yet Applied";

/**
 * Statuses whose packets live in the main company folder (submitted roles,
 * including assessments, interviews, offers, and later rejections). Everything
 * else sits under the staging folder.
 */
export const APPLIED_FAMILY_STATUSES: ReadonlySet<string> = new Set([
  "applied",
  "responded",
  "assessment",
  "interview",
  "offer",
  "hired",
  "rejected",
]);

export function isAppliedFamilyStatus(statusRaw: string, statusId: string | null): boolean {
  if (statusId && APPLIED_FAMILY_STATUSES.has(statusId.trim().toLowerCase())) return true;
  return APPLIED_FAMILY_STATUSES.has(statusRaw.trim().toLowerCase());
}

/**
 * Normalizes a company name to lowercase alphanumeric text so informal desktop
 * folder names (for example "Northwind" vs "Northwind Labs") can be matched.
 */
export function normalizeCompany(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 32) return true;
  }
  return false;
}

function stripControlChars(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) >= 32) out += text[i];
  }
  return out;
}

/**
 * Strips Windows and POSIX forbidden filename characters so a company name
 * becomes a single safe directory segment. Avoids Windows reserved device
 * names and collisions with the configured staging folder name.
 */
const MAX_FOLDER_LEN = 120;

export function sanitizeFolder(name: string, stagingName = DEFAULT_STAGING_FOLDER): string {
  let cleaned = stripControlChars(name)
    .replace(/[<>:"/\\|?*]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "Unknown";
  if (WINDOWS_RESERVED_NAMES.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  let capped = cleaned
    .slice(0, MAX_FOLDER_LEN)
    .replace(/[. ]+$/g, "")
    .trim();
  if (!capped || capped === "." || capped === "..") return "Unknown";
  if (WINDOWS_RESERVED_NAMES.test(capped)) {
    capped = `_${capped.slice(0, MAX_FOLDER_LEN - 1)}`.replace(/[. ]+$/g, "").trim();
  }
  const suffix = " (Company)";
  if (capped.toLowerCase() === stagingName.trim().toLowerCase()) {
    const base = capped
      .slice(0, MAX_FOLDER_LEN - suffix.length)
      .replace(/[. ]+$/g, "")
      .trim();
    capped = `${base}${suffix}`;
    if (WINDOWS_RESERVED_NAMES.test(capped)) {
      capped = `_${capped.slice(0, MAX_FOLDER_LEN - 1)}`.replace(/[. ]+$/g, "").trim();
    }
  }
  return capped;
}

/**
 * Unknown employer placeholder "?" falls back to the agency or source in Via.
 */
export function rowCompanyName(row: { company: string; via: string }): string {
  const company = row.company.trim();
  const via = row.via.trim();
  if (company === "?" && via && via !== "-" && via !== "\u2014") return via;
  return company || "Unknown";
}

/**
 * Validates that a staging folder name is a single safe directory segment.
 */
export function isSafeSingleSegment(name: string): boolean {
  if (!name || name.length > 120) return false;
  if (name === "." || name === "..") return false;
  if (hasControlChars(name) || /[/\\<>:"|?*]/.test(name)) return false;
  if (/[. ]$/.test(name)) return false;
  if (WINDOWS_RESERVED_NAMES.test(name)) return false;
  return true;
}

/**
 * Classifies a mirrored packet file into one of the six display kinds, matching
 * the live dashboard badge colors and ordering.
 */
export function classifyDocumentFile(fileName: string): {
  kind: DocumentFileKind;
  label: string;
} {
  if (/^interview-prep-/i.test(fileName)) return { kind: "prep", label: "Interview prep" };
  if (/\.pdf$/i.test(fileName)) {
    if (/^(cv|resume)[-_.]/i.test(fileName) || /[-_](cv|resume)\.pdf$/i.test(fileName)) {
      return { kind: "cv", label: "Tailored resume" };
    }
    if (/^cover[-_.]/i.test(fileName) || /[-_]cover([-_]letter)?\.pdf$/i.test(fileName)) {
      return { kind: "cover", label: "Cover letter" };
    }
    const stemTokens = fileName
      .replace(/\.pdf$/i, "")
      .toLowerCase()
      .split(/[-_.]+/)
      .filter(Boolean);
    const hasCv = stemTokens.some((t) => t === "cv" || t === "resume");
    const hasCover = stemTokens.includes("cover");
    if (hasCv && !hasCover) return { kind: "cv", label: "Tailored resume" };
    if (hasCover && !hasCv) return { kind: "cover", label: "Cover letter" };
    if (hasCv && hasCover) {
      // Standard engine format is {NNN}-{company}-{kind}-{candidate}-{date}.pdf,
      // so skip leading report number + first company token when both tokens appear.
      const searchTokens = /^\d{2,4}$/.test(stemTokens[0] ?? "") ? stemTokens.slice(2) : stemTokens;
      const firstKind = searchTokens.find((t) => t === "cv" || t === "resume" || t === "cover");
      if (firstKind === "cover") return { kind: "cover", label: "Cover letter" };
      return { kind: "cv", label: "Tailored resume" };
    }
  }
  if (/(^cover-payload.*|(^|-)payload)\.json$/i.test(fileName)) {
    return { kind: "data", label: "Cover letter data" };
  }
  if (/^\d{2,4}-.*\d{4}-\d{2}-\d{2}\.md$/i.test(fileName)) {
    return { kind: "report", label: "Evaluation report" };
  }
  if (/^(jd-)?\d{2,4}-/i.test(fileName) || /^jd-/i.test(fileName)) {
    return { kind: "jd", label: "Job description" };
  }
  return { kind: "data", label: "File" };
}

/**
 * Allows only http/https posting links; rejects javascript:, file:, data:, etc.
 */
export function safePostingUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return "";
  } catch {
    return "";
  }
}

export const mirrorConfigSchema = z
  .object({
    dir: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .refine((v) => !v.includes("\0"), "Path cannot contain NUL bytes."),
    staging: z
      .string()
      .trim()
      .default(DEFAULT_STAGING_FOLDER)
      .refine(isSafeSingleSegment, "Staging folder must be a single safe folder name."),
  })
  .strict();

export type MirrorConfig = z.infer<typeof mirrorConfigSchema>;

export const documentFileSchema = z
  .object({
    name: z.string().min(1),
    rel: z.string().min(1),
    kind: z.enum(DOCUMENT_FILE_KINDS),
    label: z.string().min(1),
    url: z.string().min(1),
  })
  .strict();

export type DocumentFile = z.infer<typeof documentFileSchema>;

export const documentEntrySchema = z
  .object({
    id: z.string().min(1),
    num: z.number().int().positive(),
    company: z.string(),
    role: z.string(),
    status: z.string(),
    statusId: z.string().nullable(),
    activityDate: z.string(),
    url: z.string(),
    folder: z.string().min(1),
    rel: z.string().min(1),
    staged: z.boolean(),
    hasPrep: z.boolean(),
    files: z.array(documentFileSchema),
  })
  .strict();

export type DocumentEntry = z.infer<typeof documentEntrySchema>;

export const documentsCountsSchema = z
  .object({
    all: z.number().int().nonnegative(),
    applied: z.number().int().nonnegative(),
    staged: z.number().int().nonnegative(),
    prep: z.number().int().nonnegative(),
  })
  .strict();

export type DocumentsCounts = z.infer<typeof documentsCountsSchema>;

export const documentsPayloadSchema = z
  .object({
    ok: z.literal(true),
    configured: z.boolean(),
    dir: z.string().nullable(),
    staging: z.string().min(1),
    mirrorExists: z.boolean(),
    counts: documentsCountsSchema,
    entries: z.array(documentEntrySchema),
  })
  .strict();

export type DocumentsPayload = z.infer<typeof documentsPayloadSchema>;

export const openTargetRequestSchema = z
  .object({
    rel: z
      .string()
      .max(1024)
      .refine((v) => !v.includes("\0"), "Path cannot contain NUL bytes.")
      .optional()
      .default(""),
  })
  .strict();

export type OpenTargetRequest = z.infer<typeof openTargetRequestSchema>;

export const syncDocumentsRequestSchema = z
  .object({
    dryRun: z.boolean().optional().default(false),
  })
  .strict();

export type SyncDocumentsRequest = z.infer<typeof syncDocumentsRequestSchema>;

export const syncPacketsResultSchema = z
  .object({
    ok: z.boolean(),
    disabled: z.boolean().optional(),
    actions: z.array(z.string()),
    errors: z.array(z.string()),
  })
  .strict();

export type SyncPacketsResult = z.infer<typeof syncPacketsResultSchema>;
