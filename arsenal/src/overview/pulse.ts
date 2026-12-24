import { readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Database } from "../db/database.ts";
import { addCalendarDays, formatLocalDate, listInterviews } from "../interviews/store.ts";
import { getMailMeta } from "../mail/store.ts";
import { getReadyPayload } from "../ready/store.ts";
import { parseScanRuns, parseZonedIsoTimestamp } from "../scans/store.ts";

/**
 * Overview parity Part 1 data: system status lights, "Needs you now" signals,
 * and KPI sparkline series. Every value comes from real local state (SQLite
 * tables and the workspace scan log). When something has never run, the light
 * reads "idle" instead of guessing.
 */

export const SPARK_DAYS = 14;
export const SCAN_FRESH_HOURS = 36;
export const MAIL_FRESH_HOURS = 72;
const SOON_DAYS = 2;
const MAX_SCAN_RUNS_BYTES = 4 * 1024 * 1024;
const HOUR_MS = 3_600_000;

export const lightStateSchema = z.enum(["ok", "warn", "stale", "idle"]);
export type LightState = z.infer<typeof lightStateSchema>;

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const count = z.number().int().nonnegative();

export const overviewPulseSchema = z
  .object({
    today: isoDay,
    generatedAt: z.string().min(1),
    scan: z
      .object({
        state: lightStateSchema,
        at: z.string().nullable(),
        status: z.string().nullable(),
        ageHours: z.number().nonnegative().nullable(),
      })
      .strict(),
    mail: z
      .object({
        state: lightStateSchema,
        at: z.string().nullable(),
        ageHours: z.number().nonnegative().nullable(),
        openActions: count,
      })
      .strict(),
    ready: z
      .object({
        state: lightStateSchema,
        pending: count,
        approved: count,
        total: count,
      })
      .strict(),
    interviews: z
      .object({
        state: lightStateSchema,
        upcoming: count,
        nextSevenDays: count,
        soon: count,
        soonToday: count,
        soonTomorrow: count,
        followUpsDue: count,
        followUpsOverdue: count,
        next: z
          .object({
            company: z.string(),
            date: isoDay,
            time: z.string().nullable(),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    leads: z
      .object({
        newCount: count,
        unreadMessages: count,
      })
      .strict(),
    sparks: z
      .object({
        days: z.array(isoDay).length(SPARK_DAYS),
        active: z.array(count).length(SPARK_DAYS),
        interviews: z.array(count).length(SPARK_DAYS),
        recent: z.array(count).length(SPARK_DAYS),
        scored: z.array(count).length(SPARK_DAYS),
      })
      .strict(),
  })
  .strict();

export type OverviewPulse = z.infer<typeof overviewPulseSchema>;

export interface OverviewPulseOptions {
  now?: (() => Date) | undefined;
  dataRoot?: string | undefined;
}

export interface SparkAppInput {
  id: string;
  num: number;
  effectiveDate: string | null;
  active: boolean;
  scored: boolean;
}

function isMissingTableError(error: unknown): boolean {
  return error instanceof Error && /no such table/i.test(error.message);
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch (error) {
    if (isMissingTableError(error)) return fallback;
    throw error;
  }
}

/**
 * Reads data/scan-runs.tsv so the latest run's status is known too
 * (readLatestScanTimestamp only returns the timestamp). The resolved file must
 * sit exactly at <dataRoot>/data/scan-runs.tsv, so a symlink cannot point away.
 */
function readScanRunsText(dataRoot: string): string {
  return readConfined(dataRoot);
}

function readConfined(dataRoot: string): string {
  try {
    const root = realpathSync(dataRoot);
    const file = realpathSync(join(root, "data", "scan-runs.tsv"));
    if (file !== join(root, "data", "scan-runs.tsv")) return "";
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_SCAN_RUNS_BYTES) return "";
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function parseStamp(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, m, d] = trimmed.split("-").map((p) => Number.parseInt(p, 10));
    const local = new Date(y ?? 0, (m ?? 1) - 1, d ?? 1, 23, 59, 59);
    return local.getTime();
  }
  const zoned = parseZonedIsoTimestamp(trimmed);
  if (Number.isFinite(zoned)) return zoned;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

function dayOf(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  return m?.[1] ?? null;
}

export function buildOverviewPulse(
  db: Database,
  apps: readonly SparkAppInput[],
  options: OverviewPulseOptions = {},
): OverviewPulse {
  const now = options.now ? options.now() : new Date();
  const today = formatLocalDate(now);
  const nowMs = now.getTime();

  // Daily scan.
  let scanAt: string | null = null;
  let scanStatus: string | null = null;
  if (options.dataRoot) {
    try {
      const runs = parseScanRuns(readScanRunsText(options.dataRoot));
      const last = runs.at(-1);
      if (last) {
        scanAt = last.timestamp;
        scanStatus = last.status;
      }
    } catch {
      scanAt = null;
    }
  }
  const scanMs = parseStamp(scanAt);
  const scanAge = scanMs === null ? null : Math.max(0, (nowMs - scanMs) / HOUR_MS);
  let scanState: LightState = "idle";
  if (scanAt !== null) {
    if (scanAge !== null && scanAge > SCAN_FRESH_HOURS) scanState = "stale";
    else if (scanStatus !== null && scanStatus !== "completed") scanState = "warn";
    else scanState = "ok";
  }

  // Email sweep.
  const mailMeta = safe(() => getMailMeta(db, () => now), null);
  const mailAt = mailMeta?.scannedAt ?? null;
  const mailMs = parseStamp(mailAt);
  const mailAge = mailMs === null ? null : Math.max(0, (nowMs - mailMs) / HOUR_MS);
  let mailState: LightState = "idle";
  if (mailAt !== null) {
    mailState = mailAge !== null && mailAge > MAIL_FRESH_HOURS ? "stale" : "ok";
  }
  const openActions = safe(() => {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS n FROM main.email_sweep_items WHERE kind = 'action' AND done = 0",
      )
      .get() as { n: number } | undefined;
    return row?.n ?? 0;
  }, 0);

  // Ready to Send.
  const readyCounts = safe(
    () => {
      const payload = getReadyPayload(
        db,
        options.dataRoot ? { dataRoot: options.dataRoot, now: () => now } : { now: () => now },
      );
      return payload.counts;
    },
    { ready: 0, approved: 0, pending: 0, approvable: 0, incompletePending: 0, held: 0 },
  );
  const readyState: LightState =
    readyCounts.pending > 0 ? "warn" : readyCounts.ready > 0 ? "ok" : "idle";

  // Interviews and follow-ups.
  const interviews = safe(() => listInterviews(db, { now: () => now }), null);
  const soonEnd = addCalendarDays(today, SOON_DAYS - 1);
  const tomorrow = addCalendarDays(today, 1);
  const upcomingList = interviews?.upcoming ?? [];
  const soonList = upcomingList.filter((i) => i.interviewDate <= soonEnd);
  const followUps = interviews?.followUps ?? [];
  const followUpsOverdue = followUps.filter((f) => f.overdue).length;
  const followUpsDue = followUps.filter((f) => f.dueDate <= today).length;
  const nextInterview = interviews?.summary.nextInterview ?? null;
  const interviewState: LightState =
    followUpsOverdue > 0 || soonList.length > 0 ? "warn" : upcomingList.length > 0 ? "ok" : "idle";

  // Job leads.
  const leads = safe(
    () => {
      const row = db
        .prepare(
          `SELECT
             SUM(CASE WHEN status = 'new' AND kind <> 'linkedin_message' THEN 1 ELSE 0 END) AS new_count,
             SUM(CASE WHEN kind = 'linkedin_message' AND unread = 1 THEN 1 ELSE 0 END) AS unread
           FROM main.job_leads`,
        )
        .get() as { new_count: number | null; unread: number | null } | undefined;
      return { newCount: row?.new_count ?? 0, unreadMessages: row?.unread ?? 0 };
    },
    { newCount: 0, unreadMessages: 0 },
  );

  // Sparkline series: 14 local days ending today.
  const days: string[] = [];
  for (let k = SPARK_DAYS - 1; k >= 0; k -= 1) days.push(addCalendarDays(today, -k));
  const index = new Map(days.map((d, i) => [d, i]));
  const active = days.map(() => 0);
  const recent = days.map(() => 0);
  const scored = days.map(() => 0);
  const interviewSeries = days.map(() => 0);
  const bump = (series: number[], day: string | null): void => {
    if (day === null) return;
    const i = index.get(day);
    if (i !== undefined) series[i] = (series[i] ?? 0) + 1;
  };
  for (const app of apps) {
    const i = app.effectiveDate === null ? undefined : index.get(app.effectiveDate);
    if (i === undefined) continue;
    recent[i] = (recent[i] ?? 0) + 1;
    if (app.active) active[i] = (active[i] ?? 0) + 1;
    if (app.scored) scored[i] = (scored[i] ?? 0) + 1;
  }
  const interviewRows = safe(
    () =>
      db
        .prepare("SELECT interview_date, outcome FROM main.interviews WHERE outcome <> 'cancelled'")
        .all() as unknown as { interview_date: string; outcome: string }[],
    [],
  );
  for (const row of interviewRows) bump(interviewSeries, dayOf(row.interview_date));

  return overviewPulseSchema.parse({
    today,
    generatedAt: now.toISOString(),
    scan: { state: scanState, at: scanAt, status: scanStatus, ageHours: scanAge },
    mail: { state: mailState, at: mailAt, ageHours: mailAge, openActions },
    ready: {
      state: readyState,
      pending: readyCounts.pending,
      approved: readyCounts.approved,
      total: readyCounts.ready,
    },
    interviews: {
      state: interviewState,
      upcoming: interviews?.summary.upcomingCount ?? 0,
      nextSevenDays: interviews?.summary.nextSevenDaysCount ?? 0,
      soon: soonList.length,
      soonToday: soonList.filter((i) => i.interviewDate === today).length,
      soonTomorrow: soonList.filter((i) => i.interviewDate === tomorrow).length,
      followUpsDue,
      followUpsOverdue,
      next: nextInterview
        ? {
            company: nextInterview.company,
            date: nextInterview.interviewDate,
            time: nextInterview.interviewTime ?? null,
          }
        : null,
    },
    leads,
    sparks: { days, active, interviews: interviewSeries, recent, scored },
  });
}
