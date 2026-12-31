import { z } from "zod";

export const READY_DECISIONS = ["approve", "skip", "hold"] as const;
export type ReadyDecision = (typeof READY_DECISIONS)[number];

export const READY_DECISION_INPUTS = ["approve", "skip", "hold", "clear"] as const;
export type ReadyDecisionInput = (typeof READY_DECISION_INPUTS)[number];

export const TOOL_HEALTH_RESULTS = ["pass", "fail", "noisy", "fixed", "partial"] as const;
export type ToolHealthResult = (typeof TOOL_HEALTH_RESULTS)[number];

export const COST_CYCLES = ["monthly", "annual"] as const;
export type CostCycle = (typeof COST_CYCLES)[number];

export const COST_CATEGORIES = ["career", "tools"] as const;
export type CostCategory = (typeof COST_CATEGORIES)[number];

export const COST_KINDS = ["stated", "estimate"] as const;
export type CostKind = (typeof COST_KINDS)[number];

const SAFE_FILE_RE = /^[\w][\w .&()+,'-]{0,160}\.(pdf|docx)$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const RECRUITER_COVER_SKIP_RE = /recruiter|not an application form/i;
const DRAFT_BLANK_RE = /\[(?:TODO|FILL|CONFIRM|BLANK):[^\]]*\]/gi;

export function capText(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * Bare file name inside output/: no folders, no path climb, only PDF or Word files.
 */
export function safeReadyFileName(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s || s.includes("..") || s.includes("/") || s.includes("\\") || s.includes(":")) {
    return "";
  }
  return SAFE_FILE_RE.test(s) ? s : "";
}

/**
 * Only credential-free https URLs survive. Rejects http:, javascript:, data:, and embedded logins.
 */
export function safeHttpsUrl(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return "";
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== "https:") return "";
    if (parsed.username || parsed.password) return "";
    return parsed.href;
  } catch {
    return "";
  }
}

export function isValidIsoDate(value: string): boolean {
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
 * Standing rule: every application gets a tailored cover letter, including
 * recruiter-sourced roles. A note excusing a missing letter because it goes
 * to a recruiter is flagged instead of accepted as a valid skip.
 */
export function resolvePacketCover(
  coverRaw: unknown,
  noCoverNoteRaw: unknown,
): { cover: string; coverNote: string; needsCover: boolean } {
  const cover = safeReadyFileName(coverRaw);
  if (cover) return { cover, coverNote: "", needsCover: false };
  const rawNote = capText(noCoverNoteRaw, 120);
  if (RECRUITER_COVER_SKIP_RE.test(rawNote)) {
    return {
      cover: "",
      coverNote: "Cover letter still needed. Recruiter-sourced roles get one too.",
      needsCover: true,
    };
  }
  return {
    cover: "",
    coverNote: rawNote || "No cover letter for this one",
    needsCover: true,
  };
}

export interface ReadyFileRef {
  name: string;
  url: string;
  exists: boolean;
}

export function buildFileRef(
  name: unknown,
  existsFn: (safeName: string) => boolean,
): ReadyFileRef | null {
  const safe = safeReadyFileName(name);
  if (!safe) return null;
  const kind = /\.pdf$/i.test(safe) ? "pdf" : "doc";
  return {
    name: safe,
    url: `/${kind}/${encodeURIComponent(safe)}`,
    exists: Boolean(existsFn(safe)),
  };
}

export interface DraftSegment {
  text: string;
  blank: boolean;
}

/**
 * Splits a reply draft into plain text and highlighted fill-in blanks ([TODO: ...], [FILL: ...]).
 */
export function splitReplyDraft(text: unknown): { parts: DraftSegment[]; blanks: number } {
  const raw = String(text ?? "");
  const split = raw.split(/\r?\n---\r?\n/);
  const body = (split.length > 1 ? split.slice(1).join("\n---\n") : raw).trim();
  const parts: DraftSegment[] = [];
  let last = 0;
  for (const match of body.matchAll(DRAFT_BLANK_RE)) {
    const idx = match.index ?? 0;
    if (idx > last) parts.push({ text: body.slice(last, idx), blank: false });
    parts.push({ text: match[0], blank: true });
    last = idx + match[0].length;
  }
  if (last < body.length) parts.push({ text: body.slice(last), blank: false });
  return { parts, blanks: parts.filter((p) => p.blank).length };
}

export interface ReadyPacketCard {
  row: number;
  packetId: string;
  version: number;
  source: "db" | "file";
  /** Identity of this exact packet. Decisions must send it back so stale tabs cannot decide a replacement. */
  signature: string;
  company: string;
  role: string;
  location: string;
  pay: string;
  fit: number | null;
  reason: string;
  applyUrl: string;
  applyLabel: string;
  resume: ReadyFileRef | null;
  cover: ReadyFileRef | null;
  coverNote: string;
  needsCover: boolean;
  notes: string[];
  decision: "" | ReadyDecision;
  decidedAt: string;
  held: boolean;
}

export interface ReadyReplyDraft {
  title: string;
  channel: string;
  threadUrl: string;
  parts: DraftSegment[];
  blanks: number;
  attachments: { label: string; file: ReadyFileRef }[];
  notSent: true;
}

export interface ReadyCareerCostItem {
  id: string;
  source: "db" | "file";
  service: string;
  plan: string;
  amount: number;
  tax: number;
  lastCharge: string;
  nextCharge: string;
  nextChargeKind: CostKind;
  nextAmount: number;
  nextAmountKind: CostKind;
  cycle: CostCycle;
  category: CostCategory;
  notes: string;
  sourceDate: string;
  soonest: boolean;
}

export interface ReadyCareerCostsSummary {
  updated: string;
  notes: string;
  monthlyTotal: number;
  annualMonthly: number;
  monthlyEquivalent: number;
  soonest: {
    service: string;
    plan: string;
    nextCharge: string;
    nextAmount: number;
    nextChargeKind: CostKind;
  } | null;
  items: ReadyCareerCostItem[];
}

export interface ReadyToolHealthItem {
  name: string;
  result: ToolHealthResult;
  note: string;
}

export interface ReadyToolHealth {
  updated: string;
  source: string;
  tools: ReadyToolHealthItem[];
  needsUser: { id: string; title: string; detail: string; required: boolean }[];
  failing: number;
}

export interface ReadyRecruiterItem {
  name: string;
  firm: string;
  role: string;
  location: string;
  pay: string;
  date: string;
  kind: "interview" | "recruiter";
  note: string;
}

export interface ReadyRecruiters {
  updated: string;
  note: string;
  items: ReadyRecruiterItem[];
}

export interface ReadyApproveAllUndoState {
  canUndo: boolean;
  count: number;
  /** Unique identifier of the saved Approve All batch. */
  batchId?: string;
}

export interface ReadyPayload {
  updated: string;
  title: string;
  ready: ReadyPacketCard[];
  held: ReadyPacketCard[];
  replyDraft: ReadyReplyDraft | null;
  rebuild: { row: number; company: string }[];
  counts: {
    ready: number;
    approved: number;
    pending: number;
    /** Undecided ready cards that Approve All would approve. */
    approvable: number;
    /** Undecided ready cards that Approve All skips because a cover letter is still needed. */
    incompletePending: number;
    held: number;
  };
  careerCosts: ReadyCareerCostsSummary;
  recruiters: ReadyRecruiters;
  toolHealth: ReadyToolHealth;
  undoState: ReadyApproveAllUndoState;
}

const isoDateField = z
  .string()
  .trim()
  .refine((v) => v === "" || isValidIsoDate(v), "Date must be YYYY-MM-DD.");

const httpsUrlField = z
  .string()
  .trim()
  .max(500, "URL must be 500 characters or fewer.")
  .refine(
    (v) => v === "" || safeHttpsUrl(v) !== "",
    "URL must be an https link without embedded credentials.",
  );

const safeFileField = z
  .string()
  .trim()
  .max(170, "File name is too long.")
  .refine(
    (v) => v === "" || safeReadyFileName(v) !== "",
    "File name must be a plain PDF or DOCX file name with no folders.",
  );

export const readyEmptyBodySchema = z.object({}).strict();

export const readyUndoBodySchema = z
  .object({
    batchId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const readyApproveAllSchema = z
  .object({
    // No fixed row cap: the request body byte cap bounds the list, and the update runs in one transaction.
    rows: z.array(z.number().int().min(1)).optional(),
    /** Packets the user reviewed, with their signatures, so replaced packets are never bulk approved. */
    packets: z
      .array(
        z
          .object({
            row: z.number().int().min(1),
            signature: z.string().min(1).max(128),
          })
          .strict(),
      )
      .optional(),
    /** Rows that were approvable when the confirm step started. */
    eligible: z.array(z.number().int().min(1)).optional(),
  })
  .strict();

export const readyDecisionSchema = z
  .object({
    row: z.number().int().min(1, "Row must be a positive integer."),
    decision: z.enum(READY_DECISION_INPUTS),
    packetId: z
      .string()
      .trim()
      .min(1, "Packet id is required.")
      .max(64, "Packet id must be 64 characters or fewer."),
    signature: z
      .string()
      .min(1, "Packet signature is required.")
      .max(128, "Packet signature is too long."),
  })
  .strict();

export const readyPacketCreateSchema = z
  .object({
    row: z.number().int().min(1, "Row must be a positive integer.").optional(),
    company: z
      .string()
      .trim()
      .min(1, "Company is required.")
      .max(80, "Company must be 80 characters or fewer."),
    role: z
      .string()
      .trim()
      .min(1, "Role is required.")
      .max(120, "Role must be 120 characters or fewer."),
    location: z.string().trim().max(80).optional().default(""),
    pay: z.string().trim().max(80).optional().default(""),
    fit: z.number().min(0).max(5).nullable().optional().default(null),
    reason: z.string().trim().max(300).optional().default(""),
    applyUrl: httpsUrlField.optional().default(""),
    applyLabel: z.string().trim().max(60).optional().default("Open apply page"),
    resume: safeFileField.optional().default(""),
    cover: safeFileField.optional().default(""),
    noCoverNote: z.string().trim().max(120).optional().default(""),
    notes: z.array(z.string().trim().max(400)).max(8).optional().default([]),
    defaultDecision: z.enum(["", "approve", "skip", "hold"]).optional().default(""),
  })
  .strict();

export const readyPacketDeleteSchema = z
  .object({
    row: z.number().int().min(1, "Row must be a positive integer."),
    version: z.number().int().min(1, "Version must be a positive integer."),
    packetId: z.string().trim().max(64).optional(),
  })
  .strict();

export const readyCostCreateSchema = z
  .object({
    service: z.string().trim().min(1, "Service is required.").max(80),
    plan: z.string().trim().max(120).optional().default(""),
    amount: z.number().min(0).max(100_000),
    tax: z.number().min(0).max(100_000).optional().default(0),
    nextAmount: z.number().min(0).max(100_000).nullable().optional().default(null),
    lastCharge: isoDateField.optional().default(""),
    nextCharge: isoDateField.optional().default(""),
    nextChargeKind: z.enum(COST_KINDS).optional().default("estimate"),
    nextAmountKind: z.enum(COST_KINDS).optional().default("estimate"),
    cycle: z.enum(COST_CYCLES),
    category: z.enum(COST_CATEGORIES).optional().default("career"),
    notes: z.string().trim().max(500).optional().default(""),
  })
  .strict();

export const readyCostDeleteSchema = z
  .object({
    id: z.string().trim().min(1, "Cost id is required.").max(64),
  })
  .strict();

export type ReadyDecisionPayload = z.infer<typeof readyDecisionSchema>;
export type ReadyPacketCreateInput = z.infer<typeof readyPacketCreateSchema>;
export type ReadyPacketDeleteInput = z.infer<typeof readyPacketDeleteSchema>;
export type ReadyCostCreateInput = z.infer<typeof readyCostCreateSchema>;
export type ReadyCostDeleteInput = z.infer<typeof readyCostDeleteSchema>;

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

export function resolveCareerCosts(
  rawItems: readonly ReadyCareerCostItem[],
  meta: { updated?: string; notes?: string; today?: Date | string } = {},
): ReadyCareerCostsSummary {
  const todayVal = meta.today ?? new Date();
  const todayStr =
    typeof todayVal === "string"
      ? todayVal
      : [
          todayVal.getFullYear(),
          String(todayVal.getMonth() + 1).padStart(2, "0"),
          String(todayVal.getDate()).padStart(2, "0"),
        ].join("-");

  const items: ReadyCareerCostItem[] = rawItems.map((it) => ({ ...it, soonest: false }));
  items.sort((a, b) => {
    const aHas = Boolean(a.nextCharge);
    const bHas = Boolean(b.nextCharge);
    if (aHas !== bHas) return aHas ? -1 : 1;
    return (
      String(a.nextCharge).localeCompare(String(b.nextCharge)) || a.service.localeCompare(b.service)
    );
  });
  const dated = items.filter((i) => isValidIsoDate(i.nextCharge));
  const upcoming = dated.filter((i) => i.nextCharge >= todayStr);
  const soonest = upcoming[0] ?? null;
  if (soonest) {
    // Mark only the one soonest row, even when identical rows share service, plan, and date.
    soonest.soonest = true;
  }
  const monthlyTotal = roundMoney(
    items
      .filter((i) => i.cycle === "monthly")
      .reduce((sum, i) => sum + (Number.isFinite(i.nextAmount) ? i.nextAmount : 0), 0),
  );
  const annualMonthly = roundMoney(
    items
      .filter((i) => i.cycle === "annual")
      .reduce((sum, i) => sum + (Number.isFinite(i.nextAmount) ? i.nextAmount : i.amount) / 12, 0),
  );
  return {
    updated: capText(meta.updated ?? "", 30),
    notes: capText(meta.notes ?? "", 600),
    monthlyTotal,
    annualMonthly,
    monthlyEquivalent: roundMoney(monthlyTotal + annualMonthly),
    soonest: soonest
      ? {
          service: soonest.service,
          plan: soonest.plan,
          nextCharge: soonest.nextCharge,
          nextAmount: soonest.nextAmount,
          nextChargeKind: soonest.nextChargeKind,
        }
      : null,
    items,
  };
}
