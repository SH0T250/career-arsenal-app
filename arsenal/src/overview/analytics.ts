import { z } from "zod";
import type { OverviewPulse } from "./pulse.ts";

/**
 * Overview parity Part 2 analytics:
 * - OV5 Pipeline flow (score tier -> current outcome for sent applications)
 * - OV6 Applications per week (8 Monday-to-Sunday weeks: sent, first replies, interviews)
 * - OV7 Insights (up to 3 data-backed cards from tracker, status ledger, and pulse)
 * - OV11 Pipeline board (5 active progression stages + closed summary)
 * - OV12 Next actions (prioritized pipeline next steps combined with Action Queue on client)
 *
 * Every value is computed from real local SQLite state. Nothing is estimated.
 */

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;
const MAX_BOARD_ITEMS_PER_STAGE = 6;
const MAX_INSIGHTS = 3;
const MAX_NEXT_ACTIONS = 8;

const isoDay = z.string().regex(ISO_DATE_RE);
const nonNegInt = z.number().int().nonnegative();

export const overviewFlowTierIdSchema = z.enum(["strong", "good", "explore", "unscored"]);
export type OverviewFlowTierId = z.infer<typeof overviewFlowTierIdSchema>;

export const overviewFlowOutcomeIdSchema = z.enum(["waiting", "talking", "offer", "closed"]);
export type OverviewFlowOutcomeId = z.infer<typeof overviewFlowOutcomeIdSchema>;

export const overviewFlowNodeSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    count: nonNegInt,
    share: z.number().int().min(0).max(100),
  })
  .strict();

export const overviewFlowLinkSchema = z
  .object({
    from: overviewFlowTierIdSchema,
    to: overviewFlowOutcomeIdSchema,
    count: z.number().int().positive(),
  })
  .strict();

export const overviewFlowSchema = z
  .object({
    total: nonNegInt,
    tiers: z.array(overviewFlowNodeSchema),
    outcomes: z.array(overviewFlowNodeSchema),
    links: z.array(overviewFlowLinkSchema),
  })
  .strict();

export const overviewWeeklyBucketSchema = z
  .object({
    from: isoDay,
    to: isoDay,
    applied: nonNegInt,
    replies: nonNegInt,
    interviews: nonNegInt,
  })
  .strict();

export const overviewWeeklySchema = z
  .object({
    weeks: z.array(overviewWeeklyBucketSchema).length(8),
    maxApplied: nonNegInt,
    maxSeries: nonNegInt,
    hotIndex: z.number().int().min(0).max(7).nullable(),
  })
  .strict();

export const overviewInsightToneSchema = z.enum(["gold", "violet", "mint"]);

export const overviewInsightSchema = z
  .object({
    id: z.string().min(1),
    tone: overviewInsightToneSchema,
    tag: z.string().min(1),
    title: z.string().min(1),
    body: z.string().min(1),
    cta: z.string().min(1),
    href: z.string().min(1),
  })
  .strict();

export const overviewBoardStageIdSchema = z.enum([
  "evaluated",
  "applied",
  "responded",
  "interview",
  "offer",
]);
export type OverviewBoardStageId = z.infer<typeof overviewBoardStageIdSchema>;

export const overviewBoardItemSchema = z
  .object({
    id: z.string().min(1),
    num: z.number().int().positive(),
    company: z.string(),
    role: z.string(),
    score: z.number().nullable(),
    scoreText: z.string(),
    date: z.string(),
  })
  .strict();

export const overviewBoardColumnSchema = z
  .object({
    id: overviewBoardStageIdSchema,
    label: z.string().min(1),
    count: nonNegInt,
    overflowCount: nonNegInt,
    items: z.array(overviewBoardItemSchema),
  })
  .strict();

export const overviewBoardSchema = z
  .object({
    columns: z.array(overviewBoardColumnSchema).length(5),
    activeCount: nonNegInt,
    closedCount: nonNegInt,
  })
  .strict();

export const overviewNextActionKindSchema = z.enum([
  "interview",
  "followup",
  "ready",
  "mail",
  "evaluate",
  "lead",
]);

export const overviewNextActionToneSchema = z.enum(["warn", "accent", "violet", "gold", "neutral"]);

export const overviewNextActionSchema = z
  .object({
    id: z.string().min(1),
    kind: overviewNextActionKindSchema,
    title: z.string().min(1),
    detail: z.string(),
    badge: z.string().min(1),
    tone: overviewNextActionToneSchema,
    href: z.string().min(1),
  })
  .strict();

export type OverviewFlow = z.infer<typeof overviewFlowSchema>;
export type OverviewWeekly = z.infer<typeof overviewWeeklySchema>;
export type OverviewInsight = z.infer<typeof overviewInsightSchema>;
export type OverviewBoard = z.infer<typeof overviewBoardSchema>;
export type OverviewNextAction = z.infer<typeof overviewNextActionSchema>;

export interface AnalyticsAppInput {
  id: string;
  num: number;
  company: string;
  role: string;
  date: string;
  effectiveDate: string | null;
  score: number | null;
  scoreText: string;
  statusId: string | null;
  terminal: boolean;
  duplicateNum?: boolean;
}

export interface AnalyticsEventInput {
  num: number;
  date: string;
  toState: string;
}

const FLOW_TIERS: ReadonlyArray<readonly [OverviewFlowTierId, string]> = [
  ["strong", "Strong Fit (4.0+)"],
  ["good", "Good Fit (3.0-3.9)"],
  ["explore", "Explore (<3.0)"],
  ["unscored", "Unscored"],
];

const FLOW_OUTCOMES: ReadonlyArray<readonly [OverviewFlowOutcomeId, string]> = [
  ["waiting", "Waiting"],
  ["talking", "Talking"],
  ["offer", "Offer"],
  ["closed", "Closed"],
];

const BOARD_STAGES: ReadonlyArray<readonly [OverviewBoardStageId, string]> = [
  ["evaluated", "Evaluated"],
  ["applied", "Applied"],
  ["responded", "Responded"],
  ["interview", "Interview"],
  ["offer", "Offer"],
];

const REPLY_STATES = new Set([
  "responded",
  "assessment",
  "screening",
  "interview",
  "offer",
  "hired",
  "rejected",
]);

function parseUtcDay(iso: string): Date | null {
  const m = ISO_DATE_RE.exec(iso.trim());
  if (!m) return null;
  const year = Number.parseInt(m[1] ?? "0", 10);
  const month = Number.parseInt(m[2] ?? "0", 10);
  const day = Number.parseInt(m[3] ?? "0", 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return d;
}

function formatUtcDay(d: Date): string {
  const year = String(d.getUTCFullYear()).padStart(4, "0");
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function addUtcDays(iso: string, delta: number): string {
  const d = parseUtcDay(iso);
  if (!d) return iso;
  d.setUTCDate(d.getUTCDate() + delta);
  return formatUtcDay(d);
}

function weekStartMonday(iso: string): string {
  const d = parseUtcDay(iso);
  if (!d) return iso;
  const offset = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - offset);
  return formatUtcDay(d);
}

function daysBetween(laterIso: string, earlierIso: string): number {
  const a = parseUtcDay(laterIso);
  const b = parseUtcDay(earlierIso);
  if (!a || !b) return 0;
  return Math.round((a.getTime() - b.getTime()) / DAY_MS);
}

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** "Dec 25" from a YYYY-MM-DD day, or the original text when it is not a valid day. */
function humanDay(iso: string): string {
  const d = parseUtcDay(iso);
  if (!d) return iso;
  const month = SHORT_MONTHS[d.getUTCMonth()];
  return month ? `${month} ${d.getUTCDate()}` : iso;
}

/** "2:00 PM" from "HH:MM", or the original text when it is not a valid clock time. */
function humanClock(time: string): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) return time;
  const h = Number(m[1]);
  if (h > 23 || Number(m[2]) > 59) return time;
  return `${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
}

function tierOfScore(score: number | null): OverviewFlowTierId {
  if (score === null || !Number.isFinite(score)) return "unscored";
  if (score >= 4.0) return "strong";
  if (score >= 3.0) return "good";
  return "explore";
}

function outcomeOfStatus(statusId: string | null, terminal: boolean): OverviewFlowOutcomeId | null {
  if (statusId === null) return null;
  const s = statusId.toLowerCase();
  if (s === "evaluated" || s === "skip" || s === "discarded" || s === "draft") return null;
  if (s === "applied" || s === "speculative") return "waiting";
  if (s === "responded" || s === "interview" || s === "assessment" || s === "screening") {
    return "talking";
  }
  if (s === "offer" || s === "hired") return "offer";
  if (s === "rejected" || s === "withdrawn" || s === "ghosted" || s === "closed" || terminal) {
    return "closed";
  }
  return null;
}

/**
 * Tracker numbers with a surviving reply, interview, offer, or rejection event on or before
 * today. A role moved back to Applied can still have replied earlier, so follow-up copy must
 * not claim that no reply was logged for these numbers.
 */
function repliedTrackerNums(events: readonly AnalyticsEventInput[], todayIso: string): Set<number> {
  const replied = new Set<number>();
  for (const ev of events) {
    const date = ev.date.trim();
    if (!parseUtcDay(date) || date > todayIso) continue;
    if (REPLY_STATES.has(ev.toState.trim().toLowerCase())) replied.add(ev.num);
  }
  return replied;
}

/**
 * OV5: Pipeline flow from score tier to current outcome for sent applications.
 */
export function buildOverviewFlow(apps: readonly AnalyticsAppInput[]): OverviewFlow {
  const tierCounts = new Map<OverviewFlowTierId, number>();
  const outcomeCounts = new Map<OverviewFlowOutcomeId, number>();
  const linkCounts = new Map<string, number>();
  let total = 0;

  for (const app of apps) {
    const to = outcomeOfStatus(app.statusId, app.terminal);
    if (to === null) continue;
    const from = tierOfScore(app.score);
    tierCounts.set(from, (tierCounts.get(from) ?? 0) + 1);
    outcomeCounts.set(to, (outcomeCounts.get(to) ?? 0) + 1);
    const key = `${from}>${to}`;
    linkCounts.set(key, (linkCounts.get(key) ?? 0) + 1);
    total += 1;
  }

  const tiers = FLOW_TIERS.map(([id, label]) => {
    const count = tierCounts.get(id) ?? 0;
    return {
      id,
      label,
      count,
      share: total > 0 ? Math.round((count / total) * 100) : 0,
    };
  }).filter((node) => node.count > 0);

  const outcomes = FLOW_OUTCOMES.map(([id, label]) => {
    const count = outcomeCounts.get(id) ?? 0;
    return {
      id,
      label,
      count,
      share: total > 0 ? Math.round((count / total) * 100) : 0,
    };
  }).filter((node) => node.count > 0);

  const links: Array<{ from: OverviewFlowTierId; to: OverviewFlowOutcomeId; count: number }> = [];
  for (const [from] of FLOW_TIERS) {
    for (const [to] of FLOW_OUTCOMES) {
      const count = linkCounts.get(`${from}>${to}`) ?? 0;
      if (count > 0) links.push({ from, to, count });
    }
  }

  return overviewFlowSchema.parse({ total, tiers, outcomes, links });
}

/**
 * OV6: Applications per week (8 Monday-to-Sunday weeks ending with todayIso).
 * Uses surviving status events (each tracker number counted once per column in
 * the week it first reached that milestone), plus a fallback to effectiveDate
 * for sent applications with no "applied" status event.
 */
export function buildOverviewWeekly(
  apps: readonly AnalyticsAppInput[],
  events: readonly AnalyticsEventInput[],
  todayIso: string,
): OverviewWeekly {
  const lastStart = weekStartMonday(todayIso);
  const weeks = Array.from({ length: 8 }, (_, i) => {
    const from = addUtcDays(lastStart, -7 * (7 - i));
    return {
      from,
      to: addUtcDays(from, 6),
      applied: 0,
      replies: 0,
      interviews: 0,
    };
  });
  const indexByStart = new Map(weeks.map((w, i) => [w.from, i]));
  // Tracker numbers shared by more than one row (or flagged as duplicates) cannot be
  // matched to a single row, so their status events are ignored in every column and
  // each sent row falls back to its own applied date, counted once per row id.
  const rowsByNum = new Map<number, number>();
  const duplicatedNums = new Set<number>();
  for (const app of apps) {
    rowsByNum.set(app.num, (rowsByNum.get(app.num) ?? 0) + 1);
    if (app.duplicateNum) duplicatedNums.add(app.num);
  }
  for (const [num, rows] of rowsByNum) {
    if (rows > 1) duplicatedNums.add(num);
  }

  const seenApplied = new Set<number>();
  const seenReplies = new Set<number>();
  const seenInterviews = new Set<number>();

  const record = (
    seen: Set<number>,
    col: "applied" | "replies" | "interviews",
    num: number,
    iso: string,
  ): void => {
    if (seen.has(num)) return;
    if (!parseUtcDay(iso) || iso.trim() > todayIso) return;
    seen.add(num);
    const idx = indexByStart.get(weekStartMonday(iso));
    if (idx !== undefined) {
      const bucket = weeks[idx];
      if (bucket) bucket[col] += 1;
    }
  };

  for (const ev of events) {
    const date = ev.date.trim();
    if (!parseUtcDay(date) || date > todayIso) continue;
    if (duplicatedNums.has(ev.num)) continue;
    const state = ev.toState.trim().toLowerCase();
    if (state === "applied") record(seenApplied, "applied", ev.num, date);
    if (REPLY_STATES.has(state)) record(seenReplies, "replies", ev.num, date);
    if (state === "interview") record(seenInterviews, "interviews", ev.num, date);
  }

  const seenFallbackIds = new Set<string>();
  for (const app of apps) {
    const outcome = outcomeOfStatus(app.statusId, app.terminal);
    if (outcome === null) continue;
    if (app.effectiveDate === null || app.effectiveDate > todayIso) continue;
    if (app.duplicateNum || duplicatedNums.has(app.num)) {
      if (seenFallbackIds.has(app.id) || !parseUtcDay(app.effectiveDate)) continue;
      seenFallbackIds.add(app.id);
      const idx = indexByStart.get(weekStartMonday(app.effectiveDate));
      if (idx !== undefined) {
        const bucket = weeks[idx];
        if (bucket) bucket.applied += 1;
      }
      continue;
    }
    if (!seenApplied.has(app.num)) {
      record(seenApplied, "applied", app.num, app.effectiveDate);
    }
  }

  const maxApplied = weeks.reduce((m, w) => Math.max(m, w.applied), 0);
  const maxSeries = weeks.reduce((m, w) => Math.max(m, w.applied, w.replies, w.interviews), 0);
  let hotIndex: number | null = null;
  if (maxApplied > 0) {
    hotIndex = 0;
    for (let i = 1; i < weeks.length; i += 1) {
      const current = weeks[i];
      const best = weeks[hotIndex];
      if (current && best && current.applied >= best.applied) {
        hotIndex = i;
      }
    }
  }

  return overviewWeeklySchema.parse({ weeks, maxApplied, maxSeries, hotIndex });
}

/**
 * OV7: Up to 3 plain-language, data-backed insight cards.
 */
export function buildOverviewInsights(
  apps: readonly AnalyticsAppInput[],
  weekly: OverviewWeekly,
  pulse: OverviewPulse,
  todayIso: string,
  events: readonly AnalyticsEventInput[] = [],
): OverviewInsight[] {
  const out: OverviewInsight[] = [];

  const repliedNums = repliedTrackerNums(events, todayIso);
  const waiting14 = apps.filter(
    (app) =>
      app.statusId === "applied" &&
      !repliedNums.has(app.num) &&
      app.effectiveDate !== null &&
      daysBetween(todayIso, app.effectiveDate) >= 14,
  );
  if (waiting14.length > 0) {
    const count = waiting14.length;
    out.push({
      id: "waiting-14d",
      tone: "gold",
      tag: "Attention",
      title:
        count === 1
          ? "1 application waiting 14 days or more"
          : `${count} applications waiting 14 days or more`,
      body:
        count === 1
          ? "No reply has been logged yet. Consider sending a brief follow-up."
          : "No reply has been logged on these roles yet. Consider sending brief follow-ups.",
      cta: "Review Applied Roles",
      href: "#applications",
    });
  }

  // Compare completed Monday-to-Sunday weeks only. Before Sunday the current
  // week is partial, so last week is compared against the four full weeks
  // before it, and the body says the current week is still in progress.
  const todayDate = parseUtcDay(todayIso);
  const currentWeekComplete = todayDate !== null && todayDate.getUTCDay() === 0;
  const paceIndex = currentWeekComplete ? 7 : 6;
  const priorFour = weekly.weeks.slice(paceIndex - 4, paceIndex);
  const avg = priorFour.reduce((sum, w) => sum + w.applied, 0) / 4;
  const paceWeek = weekly.weeks[paceIndex]?.applied ?? 0;
  const thisWeek = weekly.weeks[7]?.applied ?? 0;
  if (avg > 0 || paceWeek > 0 || thisWeek > 0) {
    const avgLabel = Number.isInteger(avg) ? String(avg) : avg.toFixed(1);
    const paceLabel = paceWeek >= avg ? "at or above" : "below";
    const partialNote = ` This week is still in progress, with ${thisWeek} sent so far.`;
    // Someone who only started applying this week has nothing in last week to
    // compare, so describe this week instead of "0 sent last week".
    const onlyThisWeek = !currentWeekComplete && paceWeek === 0 && avg === 0 && thisWeek > 0;
    out.push({
      id: "weekly-pace",
      tone: "violet",
      tag: "Pace",
      title: onlyThisWeek
        ? `${thisWeek} sent so far this week`
        : currentWeekComplete
          ? `${paceWeek} sent this week, ${paceLabel} your 4-week average`
          : `${paceWeek} sent last week, ${paceLabel} your 4-week average`,
      body: onlyThisWeek
        ? "No applications were sent in the previous five weeks. This week is still in progress."
        : currentWeekComplete
          ? `Your previous four weeks averaged ${avgLabel} applications per week.`
          : `The four weeks before last week averaged ${avgLabel} applications per week.${partialNote}`,
      cta: "Open Applications",
      href: "#applications",
    });
  }

  const highEvaluated = apps.filter(
    (app) => app.statusId === "evaluated" && app.score !== null && app.score >= 4.0,
  );
  if (highEvaluated.length > 0) {
    const count = highEvaluated.length;
    out.push({
      id: "high-score-evaluated",
      tone: "mint",
      tag: "Opportunity",
      title:
        count === 1
          ? "1 role scored 4.0 or higher, not sent yet"
          : `${count} roles scored 4.0 or higher, not sent yet`,
      body: "Evaluated and waiting on your decision to apply or skip.",
      cta: "Review High Fits",
      href: "#applications",
    });
  }

  if (pulse.interviews.nextSevenDays > 0) {
    const count = pulse.interviews.nextSevenDays;
    out.push({
      id: "upcoming-interviews",
      tone: "mint",
      tag: "Interviews",
      title:
        count === 1
          ? "1 interview scheduled in the next 7 days"
          : `${count} interviews scheduled in the next 7 days`,
      body:
        pulse.interviews.next !== null
          ? `Next up: ${pulse.interviews.next.company} on ${humanDay(pulse.interviews.next.date)}.`
          : "Review your prep pack and schedule before the call.",
      cta: "Open Interviews",
      href: "#interviews",
    });
  }

  if (out.length < MAX_INSIGHTS && pulse.ready.pending > 0) {
    const count = pulse.ready.pending;
    out.push({
      id: "ready-pending",
      tone: "gold",
      tag: "Ready to Send",
      title:
        count === 1
          ? "1 application packet waiting for review"
          : `${count} application packets waiting for review`,
      body: "Approve or hold prepared packets before sending them out.",
      cta: "Open Ready to Send",
      href: "#ready",
    });
  }

  // An upcoming interview is time-sensitive, so keep it ahead of the pace card
  // and never let lower-urgency cards push it out of the top 3.
  const interviewAt = out.findIndex((insight) => insight.id === "upcoming-interviews");
  if (interviewAt >= 0) {
    const [interview] = out.splice(interviewAt, 1);
    if (interview) {
      const paceAt = out.findIndex((insight) => insight.id === "weekly-pace");
      out.splice(paceAt >= 0 ? paceAt : Math.min(1, out.length), 0, interview);
    }
  }

  return z.array(overviewInsightSchema).parse(out.slice(0, MAX_INSIGHTS));
}

function compareBoardItems(a: AnalyticsAppInput, b: AnalyticsAppInput): number {
  const aScore = a.score ?? -1;
  const bScore = b.score ?? -1;
  if (aScore !== bScore) return bScore - aScore;
  const aDate = a.effectiveDate ?? a.date;
  const bDate = b.effectiveDate ?? b.date;
  if (aDate !== bDate) return aDate > bDate ? -1 : 1;
  return b.num - a.num;
}

/**
 * OV11: Pipeline board grouped into 5 active stages plus a closed summary count.
 */
export function buildOverviewBoard(apps: readonly AnalyticsAppInput[]): OverviewBoard {
  const grouped = new Map<OverviewBoardStageId, AnalyticsAppInput[]>();
  for (const [id] of BOARD_STAGES) grouped.set(id, []);

  let closedCount = 0;

  for (const app of apps) {
    const s = app.statusId?.toLowerCase() ?? null;
    if (
      s === "evaluated" ||
      s === "applied" ||
      s === "responded" ||
      s === "interview" ||
      s === "offer"
    ) {
      grouped.get(s)?.push(app);
    } else if (s === "speculative") {
      // A create-a-role pitch in flight sits with sent applications until a reply.
      grouped.get("applied")?.push(app);
    } else if (s === "assessment" || s === "screening") {
      grouped.get("responded")?.push(app);
    } else if (
      app.terminal ||
      s === "rejected" ||
      s === "skip" ||
      s === "discarded" ||
      s === "withdrawn" ||
      s === "ghosted" ||
      s === "closed"
    ) {
      closedCount += 1;
    }
  }

  // Same rule as the Part 1 Active KPI: a role with a known status that is not terminal.
  // Offer is terminal but still needs a decision, so it stays in the Offer column.
  // Hired is terminal and finished, so it is archived with the closed roles.
  const activeCount = apps.filter((app) => app.statusId !== null && !app.terminal).length;

  const columns = BOARD_STAGES.map(([id, label]) => {
    const list = (grouped.get(id) ?? []).sort(compareBoardItems);
    const visible = list.slice(0, MAX_BOARD_ITEMS_PER_STAGE).map((app) => ({
      id: app.id,
      num: app.num,
      company: app.company,
      role: app.role,
      score: app.score,
      scoreText: app.scoreText,
      date: app.effectiveDate ?? app.date,
    }));
    return {
      id,
      label,
      count: list.length,
      overflowCount: Math.max(0, list.length - visible.length),
      items: visible,
    };
  });

  return overviewBoardSchema.parse({ columns, activeCount, closedCount });
}

/** Stale follow-ups: oldest applied date first, then higher score first. */
function compareStaleFollowUps(a: AnalyticsAppInput, b: AnalyticsAppInput): number {
  const aDate = a.effectiveDate ?? a.date;
  const bDate = b.effectiveDate ?? b.date;
  if (aDate !== bDate) return aDate < bDate ? -1 : 1;
  const aScore = a.score ?? -1;
  const bScore = b.score ?? -1;
  if (aScore !== bScore) return bScore - aScore;
  return a.num - b.num;
}

/**
 * OV12: Prioritized pipeline next actions (merged with open Action Queue items
 * on the Overview page).
 */
export function buildOverviewNextActions(
  apps: readonly AnalyticsAppInput[],
  pulse: OverviewPulse,
  todayIso: string,
  events: readonly AnalyticsEventInput[] = [],
): OverviewNextAction[] {
  const actions: OverviewNextAction[] = [];

  if (pulse.interviews.soon > 0 && pulse.interviews.next !== null) {
    actions.push({
      id: "next-interview-soon",
      kind: "interview",
      title: `Prepare for ${pulse.interviews.next.company}`,
      detail: `Scheduled ${humanDay(pulse.interviews.next.date)}${pulse.interviews.next.time ? ` at ${humanClock(pulse.interviews.next.time)}` : ""}`,
      badge: pulse.interviews.soonToday > 0 ? "Today" : "Tomorrow",
      tone: "warn",
      href: "#interviews",
    });
  }

  const totalFollowUps = pulse.interviews.followUpsDue + pulse.interviews.followUpsOverdue;
  if (totalFollowUps > 0) {
    actions.push({
      id: "next-interview-followups",
      kind: "followup",
      title:
        totalFollowUps === 1
          ? "Send 1 interview follow-up"
          : `Send ${totalFollowUps} interview follow-ups`,
      detail:
        pulse.interviews.followUpsOverdue > 0
          ? `${pulse.interviews.followUpsOverdue} overdue`
          : "Due today in Interviews",
      badge: pulse.interviews.followUpsOverdue > 0 ? "Overdue" : "Due today",
      tone: pulse.interviews.followUpsOverdue > 0 ? "warn" : "gold",
      href: "#interviews",
    });
  }

  if (pulse.ready.pending > 0) {
    const count = pulse.ready.pending;
    actions.push({
      id: "next-ready-review",
      kind: "ready",
      title: count === 1 ? "Review 1 ready packet" : `Review ${count} ready packets`,
      detail: "Approve or hold packets in Ready to Send",
      badge: "Ready",
      tone: "accent",
      href: "#ready",
    });
  }

  if (pulse.mail.openActions > 0) {
    const count = pulse.mail.openActions;
    actions.push({
      id: "next-mail-actions",
      kind: "mail",
      title: count === 1 ? "Clear 1 email action" : `Clear ${count} email actions`,
      detail: "Replies or deadlines flagged in Email Sweep",
      badge: "Email",
      tone: "violet",
      href: "#mail",
    });
  }

  if (pulse.leads.unreadMessages > 0) {
    const count = pulse.leads.unreadMessages;
    actions.push({
      id: "next-leads-unread",
      kind: "lead",
      title: count === 1 ? "Read 1 unread lead message" : `Read ${count} unread lead messages`,
      detail: "Check Job Leads for recruiter outreach",
      badge: "Leads",
      tone: "accent",
      href: "#leads",
    });
  }

  const repliedNums = repliedTrackerNums(events, todayIso);
  const staleApplied = apps
    .filter(
      (app) =>
        app.statusId === "applied" &&
        !repliedNums.has(app.num) &&
        app.effectiveDate !== null &&
        daysBetween(todayIso, app.effectiveDate) >= 14,
    )
    .sort(compareStaleFollowUps)
    .slice(0, 2);
  for (const app of staleApplied) {
    const days = app.effectiveDate ? daysBetween(todayIso, app.effectiveDate) : 14;
    actions.push({
      id: `next-followup-${app.id}`,
      kind: "followup",
      title: `Follow up with ${app.company}`,
      detail: `${app.role} (${days}d since applied)`,
      badge: "14d+",
      tone: "gold",
      href: `#applications/${encodeURIComponent(app.id)}`,
    });
  }

  const topEvaluated = apps
    .filter((app) => app.statusId === "evaluated")
    .sort(compareBoardItems)
    .slice(0, 2);
  for (const app of topEvaluated) {
    actions.push({
      id: `next-evaluate-${app.id}`,
      kind: "evaluate",
      title: `Decide on ${app.company}`,
      detail: app.role,
      badge: app.scoreText || "Evaluated",
      tone: "neutral",
      href: `#applications/${encodeURIComponent(app.id)}`,
    });
  }

  return z.array(overviewNextActionSchema).parse(actions.slice(0, MAX_NEXT_ACTIONS));
}
