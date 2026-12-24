import { z } from "zod";
import type { Database } from "../db/database.ts";
import { addCalendarDays, formatLocalDate, listInterviews } from "../interviews/store.ts";
import { isValidScannedAt } from "../mail/schema.ts";
import { getMailMeta } from "../mail/store.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getReadyPayload } from "../ready/store.ts";
import { parseZonedIsoTimestamp, readLatestScanRun } from "../scans/store.ts";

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

/**
 * Optional sections never take down the Overview page: any read error in one
 * section (missing table, bad row, store failure) falls back to a neutral value.
 */
function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/**
 * Parses a stored timestamp. Date-only values are anchored at 00:00:00Z, the
 * same rule the Action Queue uses, so both agree on the 72 hour sweep window.
 */
function isRealDay(day: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function parseStamp(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  // Only stored date and timestamp shapes are accepted. Loose strings such as
  // "Feb 30, 2026" would otherwise be normalized by Date.parse.
  if (!isValidScannedAt(trimmed) && Number.isNaN(parseZonedIsoTimestamp(trimmed))) return null;
  const day = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed)?.[1];
  if (day !== undefined && !isRealDay(day)) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(trimmed + "T00:00:00Z");
    return Number.isNaN(ms) ? null : ms;
  }
  const zoned = parseZonedIsoTimestamp(trimmed);
  if (Number.isFinite(zoned)) return zoned;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Age in hours, or null when the timestamp is missing, invalid, or in the future. */
function ageHoursOf(ms: number | null, nowMs: number): number | null {
  if (ms === null) return null;
  if (ms > nowMs) return null;
  return Math.max(0, (nowMs - ms) / HOUR_MS);
}

function dayOf(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  return m?.[1] ?? null;
}

/** True when data/ready-queue.json exists but cannot be read as a JSON object. */
function readyQueueUnreadable(dataRoot: string): boolean {
  const file = join(dataRoot, "data", "ready-queue.json");
  if (!existsSync(file)) return false;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return true;
    const packets = (parsed as { packets?: unknown }).packets;
    return packets !== undefined && !Array.isArray(packets);
  } catch {
    return true;
  }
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
    const dataRoot = options.dataRoot;
    const last = safe(() => readLatestScanRun(dataRoot), null);
    if (last) {
      scanAt = last.timestamp === "" ? null : last.timestamp;
      scanStatus = last.status === "" ? null : last.status;
      if (last.latestRowInvalid) {
        scanAt = scanAt ?? "invalid";
        scanStatus = "invalid";
      }
    }
  }
  const scanAge = scanStatus === "invalid" ? null : ageHoursOf(parseStamp(scanAt), nowMs);
  let scanState: LightState = "idle";
  if (scanAt !== null) {
    if (scanAge === null) scanState = "warn";
    else if (scanAge > SCAN_FRESH_HOURS) scanState = "stale";
    else if (scanStatus !== null && scanStatus !== "completed") scanState = "warn";
    else scanState = "ok";
  }

  // Email sweep.
  const mailMeta = safe(() => getMailMeta(db, () => now), null);
  const mailAt = mailMeta?.scannedAt ?? null;
  const mailAge = ageHoursOf(parseStamp(mailAt), nowMs);
  let mailState: LightState = "idle";
  if (mailAt !== null) {
    if (mailAge === null) mailState = "warn";
    else mailState = mailAge > MAIL_FRESH_HOURS ? "stale" : "ok";
  }
  const openActions = safe(() => {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS n FROM main.email_sweep_items WHERE kind = 'action' AND done = 0",
      )
      .get() as { n: number } | undefined;
    return row?.n ?? 0;
  }, 0);

  // Ready to Send. Uses the same packet logic as the Ready page. A career-cost
  // failure inside that payload is non-fatal, so pending packets stay visible.
  // If the packet data itself cannot be read, the light asks for a check
  // instead of guessing counts.
  let readyUnavailable = false;
  let readyCounts = {
    ready: 0,
    approved: 0,
    pending: 0,
    approvable: 0,
    incompletePending: 0,
    held: 0,
    incompleteApproved: 0,
  };
  try {
    const payload = getReadyPayload(db, {
      ...(options.dataRoot ? { dataRoot: options.dataRoot } : {}),
      now: () => now,
      ignoreCareerCostErrors: true,
    });
    const incompleteApproved = payload.ready.filter(
      (card) => card.decision === "approve" && card.needsCover,
    ).length;
    readyCounts = { ...payload.counts, incompleteApproved };
  } catch {
    readyUnavailable = true;
  }
  if (!readyUnavailable && options.dataRoot && readyQueueUnreadable(options.dataRoot)) {
    readyUnavailable = true;
  }
  const readyNeedsLook = readyCounts.pending > 0 || readyCounts.incompleteApproved > 0;
  const readyState: LightState = readyUnavailable
    ? "stale"
    : readyNeedsLook
      ? "warn"
      : readyCounts.ready > 0
        ? "ok"
        : "idle";

  // Interviews and follow-ups.
  const interviews = safe(() => listInterviews(db, { now: () => now }), null);
  const soonEnd = addCalendarDays(today, SOON_DAYS - 1);
  const tomorrow = addCalendarDays(today, 1);
  const upcomingList = (interviews?.upcoming ?? []).filter((i) => isRealDay(i.interviewDate));
  const soonList = upcomingList.filter((i) => i.interviewDate <= soonEnd);
  const followUps = (interviews?.followUps ?? []).filter(
    (f) => isRealDay(f.dueDate) && isRealDay(f.interview.interviewDate),
  );
  const followUpsOverdue = followUps.filter((f) => f.overdue).length;
  const followUpsDueToday = followUps.filter((f) => !f.overdue && f.dueDate <= today).length;
  const nextInterview = upcomingList[0] ?? null;
  const sevenDaysOut = addCalendarDays(today, 6);
  const interviewState: LightState =
    followUpsOverdue > 0 || followUpsDueToday > 0 || soonList.length > 0
      ? "warn"
      : upcomingList.length > 0
        ? "ok"
        : "idle";

  // Job leads: unread messages that were not dismissed.
  const leads = safe(
    () => {
      const row = db
        .prepare(
          "SELECT COUNT(*) AS n FROM main.job_leads WHERE kind = 'linkedin_message' AND unread = 1 AND status <> 'dismissed'",
        )
        .get() as { n: number } | undefined;
      return { unreadMessages: row?.n ?? 0 };
    },
    { unreadMessages: 0 },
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
  for (const row of interviewRows) {
    const raw = row.interview_date.trim();
    if (isRealDay(raw)) {
      bump(interviewSeries, raw);
    } else if (raw.includes("T") && Number.isFinite(parseZonedIsoTimestamp(raw))) {
      bump(interviewSeries, dayOf(raw));
    }
  }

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
      upcoming: upcomingList.length,
      nextSevenDays: upcomingList.filter((i) => i.interviewDate <= sevenDaysOut).length,
      soon: soonList.length,
      soonToday: soonList.filter((i) => i.interviewDate === today).length,
      soonTomorrow: soonList.filter((i) => i.interviewDate === tomorrow).length,
      followUpsDue: followUpsDueToday,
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
