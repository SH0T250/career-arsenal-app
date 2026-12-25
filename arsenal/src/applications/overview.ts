import { z } from "zod";
import {
  buildOverviewPulse,
  overviewPulseSchema,
  type OverviewPulseOptions,
} from "../overview/pulse.ts";
import {
  buildOverviewBoard,
  buildOverviewFlow,
  buildOverviewInsights,
  buildOverviewNextActions,
  buildOverviewWeekly,
  overviewBoardSchema,
  overviewFlowSchema,
  overviewInsightSchema,
  overviewNextActionSchema,
  overviewWeeklySchema,
  type AnalyticsAppInput,
  type AnalyticsEventInput,
  type OverviewBoard,
  type OverviewFlow,
  type OverviewInsight,
  type OverviewNextAction,
  type OverviewWeekly,
} from "../overview/analytics.ts";
import type { Database } from "../db/database.ts";
import { withReadSnapshot } from "./query.ts";
import {
  META_ISSUE_COUNT,
  META_SYNCED_AT,
  META_TRACKER_FOUND,
  getMeta,
  loadStoredStates,
} from "./sync.ts";

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_ATTENTION_ITEMS = 8;
const MAX_ACTIVITY_ITEMS = 10;
const FOLLOWUP_DAYS = 14;
const RECENT_DAYS = 7;

export const overviewKpisSchema = z
  .object({
    total: z.number().int().nonnegative(),
    active: z.number().int().nonnegative(),
    interviewing: z.number().int().nonnegative(),
    offers: z.number().int().nonnegative(),
    recent7d: z.number().int().nonnegative(),
    scoredCount: z.number().int().nonnegative(),
    averageScore: z.number().nullable(),
    topScore: z.number().nullable(),
  })
  .strict();

export const overviewStatusBucketSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    terminal: z.boolean(),
    count: z.number().int().nonnegative(),
    share: z.number().int().min(0).max(100),
  })
  .strict();

export const overviewAttentionReasonSchema = z.enum([
  "offer",
  "interview",
  "responded",
  "evaluated",
  "applied_followup",
  "applied_recent",
  "active",
]);

export const overviewAttentionItemSchema = z
  .object({
    id: z.string().min(1),
    num: z.number().int().positive(),
    company: z.string(),
    role: z.string(),
    date: z.string(),
    appliedDate: z.string().nullable(),
    appliedDateApprox: z.boolean(),
    score: z.number().nullable(),
    scoreText: z.string(),
    statusId: z.string().nullable(),
    statusLabel: z.string(),
    terminal: z.boolean(),
    reasonCode: overviewAttentionReasonSchema,
    reasonLabel: z.string(),
  })
  .strict();

export const overviewActivityItemSchema = z
  .object({
    key: z.string().min(1),
    kind: z.enum(["status_event", "application"]),
    applicationId: z.string().nullable(),
    num: z.number().int().nonnegative(),
    company: z.string().nullable(),
    role: z.string().nullable(),
    date: z.string(),
    from: z.string().nullable(),
    to: z.string(),
    statusId: z.string().nullable(),
    terminal: z.boolean(),
    source: z.string(),
    note: z.string(),
    ambiguous: z.boolean(),
  })
  .strict();

export const overviewResponseSchema = z
  .object({
    ok: z.literal(true),
    trackerFound: z.boolean(),
    syncedAt: z.string().nullable(),
    issues: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    kpis: overviewKpisSchema,
    breakdown: z.array(overviewStatusBucketSchema),
    attention: z.array(overviewAttentionItemSchema),
    activity: z.array(overviewActivityItemSchema),
    pulse: overviewPulseSchema,
    flow: overviewFlowSchema,
    weekly: overviewWeeklySchema,
    insights: z.array(overviewInsightSchema),
    board: overviewBoardSchema,
    nextActions: z.array(overviewNextActionSchema),
  })
  .strict();

export type { OverviewBoard, OverviewFlow, OverviewInsight, OverviewNextAction, OverviewWeekly };

export type OverviewKpis = z.infer<typeof overviewKpisSchema>;
export type OverviewStatusBucket = z.infer<typeof overviewStatusBucketSchema>;
export type OverviewAttentionReason = z.infer<typeof overviewAttentionReasonSchema>;
export type OverviewAttentionItem = z.infer<typeof overviewAttentionItemSchema>;
export type OverviewActivityItem = z.infer<typeof overviewActivityItemSchema>;
export type OverviewResponse = z.infer<typeof overviewResponseSchema>;

const appOverviewRowSchema = z.object({
  id: z.string(),
  num: z.number().int(),
  date: z.string(),
  applied_date: z.string().nullable(),
  applied_date_approx: z.number().int(),
  company: z.string(),
  role: z.string(),
  score: z.number().nullable(),
  score_text: z.string(),
  status_id: z.string().nullable(),
  status_raw: z.string(),
  duplicate_num: z.number().int(),
});

const statusEventOverviewRowSchema = z.object({
  id: z.number().int(),
  num: z.number().int(),
  date: z.string(),
  from_state: z.string().nullable(),
  to_state: z.string(),
  source: z.string(),
  note: z.string(),
  line_no: z.number().int(),
});

type AppOverviewRow = z.infer<typeof appOverviewRowSchema>;
type StatusEventRow = z.infer<typeof statusEventOverviewRowSchema>;

function cutoffIsoDate(now: Date, days: number): string {
  const local = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
  const year = String(local.getFullYear()).padStart(4, "0");
  const month = String(local.getMonth() + 1).padStart(2, "0");
  const day = String(local.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Validates both YYYY-MM-DD shape and real calendar date (rejects e.g. 2026-02-30). */
function isValidCalendarIsoDate(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  const match = ISO_DATE_RE.exec(trimmed);
  if (!match) return false;
  const year = Number.parseInt(match[1] ?? "0", 10);
  const month = Number.parseInt(match[2] ?? "0", 10);
  const day = Number.parseInt(match[3] ?? "0", 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

function effectiveIsoDate(row: AppOverviewRow): string | null {
  if (isValidCalendarIsoDate(row.applied_date)) return row.applied_date.trim();
  if (isValidCalendarIsoDate(row.date)) return row.date.trim();
  return null;
}

/**
 * Replays status-log retractions and corrections per tracker number in file
 * order (matching sync.ts resolveAppliedDate / engine replayObservations):
 * a "-" to_state pops the latest surviving event, and a "correction" source
 * replaces the latest surviving event with the same to_state in place.
 */
function replaySurvivingEvents(events: readonly StatusEventRow[]): StatusEventRow[] {
  const byNum = new Map<number, StatusEventRow[]>();
  const ordered = [...events].sort((a, b) =>
    a.line_no !== b.line_no ? a.line_no - b.line_no : a.id - b.id,
  );
  for (const ev of ordered) {
    let stack = byNum.get(ev.num);
    if (!stack) {
      stack = [];
      byNum.set(ev.num, stack);
    }
    if (ev.to_state.trim() === "-") {
      stack.pop();
      continue;
    }
    if (ev.source === "correction") {
      let replaced = false;
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        const existing = stack[i];
        if (existing && existing.to_state === ev.to_state) {
          const preservedFrom =
            ev.from_state !== null && ev.from_state.trim() !== "" && ev.from_state.trim() !== "-"
              ? ev.from_state
              : existing.from_state;
          stack[i] = { ...ev, from_state: preservedFrom };
          replaced = true;
          break;
        }
      }
      if (!replaced) stack.push(ev);
      continue;
    }
    stack.push(ev);
  }
  const surviving: StatusEventRow[] = [];
  for (const stack of byNum.values()) {
    for (const ev of stack) surviving.push(ev);
  }
  return surviving;
}

function classifyAttention(
  row: AppOverviewRow,
  cutoff14d: string,
): { priority: number; reasonCode: OverviewAttentionReason; reasonLabel: string } {
  const statusId = row.status_id;
  if (statusId === "offer") {
    return { priority: 0, reasonCode: "offer", reasonLabel: "Review offer" };
  }
  if (statusId === "interview") {
    return { priority: 1, reasonCode: "interview", reasonLabel: "Interview in progress" };
  }
  if (statusId === "responded") {
    return { priority: 2, reasonCode: "responded", reasonLabel: "Reply to response" };
  }
  if (statusId === "evaluated") {
    return { priority: 3, reasonCode: "evaluated", reasonLabel: "Ready to apply" };
  }
  if (statusId === "applied") {
    const applied = effectiveIsoDate(row);
    if (applied !== null && applied <= cutoff14d) {
      return { priority: 4, reasonCode: "applied_followup", reasonLabel: "Follow up (14+ days)" };
    }
    return { priority: 5, reasonCode: "applied_recent", reasonLabel: "Awaiting response" };
  }
  return { priority: 6, reasonCode: "active", reasonLabel: "Check status" };
}

function compareScoresDesc(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

function compareIsoDesc(a: string | null, b: string | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

/**
 * Builds the read-only War Room Overview payload inside one SQLite read
 * snapshot, so KPIs, status breakdown, next-action queue, and recent activity
 * never mix two workspace syncs.
 */
export function queryOverview(db: Database, options: OverviewPulseOptions = {}): OverviewResponse {
  return withReadSnapshot(db, () => {
    const now = options.now ? options.now() : new Date();
    const todayIso = cutoffIsoDate(now, 0);
    const cutoff7d = cutoffIsoDate(now, RECENT_DAYS);
    const cutoff14d = cutoffIsoDate(now, FOLLOWUP_DAYS);

    const states = loadStoredStates(db) ?? [];
    const labelById = new Map(states.map((s) => [s.id, s.label]));
    const stateIdByLower = new Map<string, string>();
    for (const s of states) {
      stateIdByLower.set(s.id.toLowerCase(), s.id);
      stateIdByLower.set(s.label.toLowerCase(), s.id);
      for (const alias of s.aliases) stateIdByLower.set(alias.toLowerCase(), s.id);
    }
    const terminalIds = new Set(states.filter((s) => s.terminal).map((s) => s.id));

    const syncedAt = getMeta(db, META_SYNCED_AT);
    const issues = Number.parseInt(getMeta(db, META_ISSUE_COUNT) ?? "0", 10) || 0;
    const trackerFound = getMeta(db, META_TRACKER_FOUND) === "1";

    const apps = z
      .array(appOverviewRowSchema)
      .parse(
        db
          .prepare(
            "SELECT id, num, date, applied_date, applied_date_approx, company, role, score, score_text, status_id, status_raw, duplicate_num FROM main.applications",
          )
          .all(),
      );

    const rawEvents = z
      .array(statusEventOverviewRowSchema)
      .parse(
        db
          .prepare(
            "SELECT id, num, date, from_state, to_state, source, note, line_no FROM main.status_events",
          )
          .all(),
      );
    const events = replaySurvivingEvents(rawEvents);

    // Map tracker number -> rows so activity items can safely link unique rows and flag duplicates.
    const appsByNum = new Map<number, AppOverviewRow[]>();
    const countsByKey = new Map<string, number>();
    let active = 0;
    let interviewing = 0;
    let offers = 0;
    let scoredCount = 0;
    let scoreSum = 0;
    let topScore: number | null = null;
    const recentAppIds = new Set<string>();

    for (const app of apps) {
      const list = appsByNum.get(app.num);
      if (list) list.push(app);
      else appsByNum.set(app.num, [app]);

      const bucketKey = app.status_id ?? "other";
      countsByKey.set(bucketKey, (countsByKey.get(bucketKey) ?? 0) + 1);

      if (app.status_id !== null && !terminalIds.has(app.status_id)) {
        active += 1;
      }
      if (app.status_id === "interview") interviewing += 1;
      if (app.status_id === "offer") offers += 1;

      if (app.score !== null && Number.isFinite(app.score)) {
        scoredCount += 1;
        scoreSum += app.score;
        if (topScore === null || app.score > topScore) topScore = app.score;
      }

      const effDate = effectiveIsoDate(app);
      if (effDate !== null && effDate >= cutoff7d && effDate <= todayIso) {
        recentAppIds.add(app.id);
      }
    }

    for (const ev of events) {
      const evDate = isValidCalendarIsoDate(ev.date) ? ev.date.trim() : null;
      if (evDate === null || evDate < cutoff7d || evDate > todayIso) continue;
      const matching = appsByNum.get(ev.num);
      if (matching && matching.length === 1 && matching[0] && matching[0].duplicate_num === 0) {
        recentAppIds.add(matching[0].id);
      }
    }

    const total = apps.length;
    const averageScore = scoredCount > 0 ? Math.round((scoreSum / scoredCount) * 100) / 100 : null;

    // Status breakdown ordered by canonical states, plus "other" when unknown statuses exist.
    const breakdown: OverviewStatusBucket[] = [];
    for (const state of states) {
      const count = countsByKey.get(state.id) ?? 0;
      if (count === 0) continue;
      breakdown.push({
        id: state.id,
        label: state.label,
        terminal: state.terminal,
        count,
        share: total > 0 ? Math.round((count / total) * 100) : 0,
      });
    }
    const otherCount = countsByKey.get("other") ?? 0;
    if (otherCount > 0) {
      breakdown.push({
        id: "other",
        label: "Other",
        terminal: false,
        count: otherCount,
        share: total > 0 ? Math.round((otherCount / total) * 100) : 0,
      });
    }

    // Needs attention queue: non-terminal applications plus offers, ranked by stage urgency, score, and date.
    const attentionCandidates = apps
      .filter(
        (app) =>
          app.status_id === "offer" || (app.status_id !== null && !terminalIds.has(app.status_id)),
      )
      .map((app) => ({
        app,
        classification: classifyAttention(app, cutoff14d),
        effDate: effectiveIsoDate(app),
      }))
      .sort((a, b) => {
        if (a.classification.priority !== b.classification.priority) {
          return a.classification.priority - b.classification.priority;
        }
        const scoreCmp = compareScoresDesc(a.app.score, b.app.score);
        if (scoreCmp !== 0) return scoreCmp;
        const dateCmp = compareIsoDesc(a.effDate, b.effDate);
        if (dateCmp !== 0) return dateCmp;
        if (a.app.num !== b.app.num) return b.app.num - a.app.num;
        return a.app.id.localeCompare(b.app.id);
      })
      .slice(0, MAX_ATTENTION_ITEMS);

    const attention: OverviewAttentionItem[] = attentionCandidates.map(
      ({ app, classification }) => {
        const statusLabel =
          app.status_id !== null
            ? (labelById.get(app.status_id) ?? app.status_id)
            : app.status_raw || "Other";
        return {
          id: app.id,
          num: app.num,
          company: app.company,
          role: app.role,
          date: app.date,
          appliedDate: app.applied_date,
          appliedDateApprox: app.applied_date_approx === 1,
          score: app.score,
          scoreText: app.score_text,
          statusId: app.status_id,
          statusLabel,
          terminal: app.status_id !== null && terminalIds.has(app.status_id),
          reasonCode: classification.reasonCode,
          reasonLabel: classification.reasonLabel,
        };
      },
    );

    // Recent activity feed: prefer surviving status_events; fall back to recent applications when no ledger exists.
    let activity: OverviewActivityItem[];
    if (events.length > 0) {
      const sortedEvents = [...events]
        .sort((a, b) => {
          const dateCmp = compareIsoDesc(
            isValidCalendarIsoDate(a.date) ? a.date.trim() : null,
            isValidCalendarIsoDate(b.date) ? b.date.trim() : null,
          );
          if (dateCmp !== 0) return dateCmp;
          if (a.line_no !== b.line_no) return b.line_no - a.line_no;
          return b.id - a.id;
        })
        .slice(0, MAX_ACTIVITY_ITEMS);

      activity = sortedEvents.map((ev) => {
        const matching = appsByNum.get(ev.num);
        const ambiguous =
          matching !== undefined &&
          (matching.length > 1 || (matching[0] !== undefined && matching[0].duplicate_num === 1));
        const uniqueApp = !ambiguous && matching && matching.length === 1 ? matching[0] : null;
        const resolvedStatusId = stateIdByLower.get(ev.to_state.trim().toLowerCase()) ?? null;
        return {
          key: `ev:${ev.num}:${ev.date}:${ev.line_no}`,
          kind: "status_event",
          applicationId: uniqueApp ? uniqueApp.id : null,
          num: ev.num,
          company: uniqueApp ? uniqueApp.company : null,
          role: uniqueApp ? uniqueApp.role : null,
          date: ev.date,
          from: ev.from_state,
          to: ev.to_state,
          statusId: resolvedStatusId,
          terminal: resolvedStatusId !== null && terminalIds.has(resolvedStatusId),
          source: ev.source,
          note: ev.note,
          ambiguous,
        };
      });
    } else {
      const sortedApps = [...apps]
        .sort((a, b) => {
          const dateCmp = compareIsoDesc(effectiveIsoDate(a), effectiveIsoDate(b));
          if (dateCmp !== 0) return dateCmp;
          if (a.num !== b.num) return b.num - a.num;
          return a.id.localeCompare(b.id);
        })
        .slice(0, MAX_ACTIVITY_ITEMS);

      activity = sortedApps.map((app) => {
        const statusLabel =
          app.status_id !== null
            ? (labelById.get(app.status_id) ?? app.status_id)
            : app.status_raw || "Other";
        return {
          key: `app:${app.id}`,
          kind: "application",
          applicationId: app.id,
          num: app.num,
          company: app.company,
          role: app.role,
          date: effectiveIsoDate(app) ?? app.applied_date ?? app.date,
          from: null,
          to: statusLabel,
          statusId: app.status_id,
          terminal: app.status_id !== null && terminalIds.has(app.status_id),
          source: "tracker",
          note: "",
          ambiguous: false,
        };
      });
    }

    const pulse = buildOverviewPulse(
      db,
      apps.map((app) => ({
        id: app.id,
        num: app.num,
        effectiveDate: effectiveIsoDate(app),
        active: app.status_id !== null && !terminalIds.has(app.status_id),
        scored: app.score !== null && Number.isFinite(app.score),
      })),
      { ...options, now: () => now },
    );

    const analyticsApps: AnalyticsAppInput[] = apps.map((app) => ({
      id: app.id,
      num: app.num,
      company: app.company,
      role: app.role,
      date: app.date,
      effectiveDate: effectiveIsoDate(app),
      score: app.score,
      scoreText: app.score_text,
      statusId: app.status_id,
      terminal: app.status_id !== null && terminalIds.has(app.status_id),
      duplicateNum: app.duplicate_num === 1,
    }));

    const chronologicalEvents: AnalyticsEventInput[] = [...events]
      .sort((a, b) => {
        const aDate = isValidCalendarIsoDate(a.date) ? a.date.trim() : "";
        const bDate = isValidCalendarIsoDate(b.date) ? b.date.trim() : "";
        if (aDate !== bDate) return aDate < bDate ? -1 : 1;
        if (a.line_no !== b.line_no) return a.line_no - b.line_no;
        return a.id - b.id;
      })
      .map((ev) => ({
        num: ev.num,
        date: ev.date,
        // Resolve configured labels and aliases to canonical ids before counting milestones.
        toState: stateIdByLower.get(ev.to_state.trim().toLowerCase()) ?? ev.to_state,
      }));

    const flow = buildOverviewFlow(analyticsApps);
    const weekly = buildOverviewWeekly(analyticsApps, chronologicalEvents, todayIso);
    const insights = buildOverviewInsights(
      analyticsApps,
      weekly,
      pulse,
      todayIso,
      chronologicalEvents,
    );
    const board = buildOverviewBoard(analyticsApps);
    const nextActions = buildOverviewNextActions(
      analyticsApps,
      pulse,
      todayIso,
      chronologicalEvents,
    );

    return overviewResponseSchema.parse({
      ok: true,
      trackerFound,
      syncedAt,
      issues,
      total,
      kpis: {
        total,
        active,
        interviewing,
        offers,
        recent7d: recentAppIds.size,
        scoredCount,
        averageScore,
        topScore,
      },
      breakdown,
      attention,
      activity,
      pulse,
      flow,
      weekly,
      insights,
      board,
      nextActions,
    });
  });
}
