import { randomUUID } from "node:crypto";
import type { Database } from "../db/database.ts";
import { listStudyBlocks } from "./study-store.ts";
import {
  INTERVIEW_OUTCOMES,
  type CalendarDay,
  type FollowUpItem,
  type InterviewCreateInput,
  type InterviewDeleteInput,
  type InterviewOutcome,
  type InterviewRecord,
  type InterviewsPayload,
  type InterviewUpdateInput,
  type LinkedApplicationSummary,
} from "./schema.ts";

export class InterviewStoreError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "InterviewStoreError";
    this.status = status;
    this.code = code;
  }
}

interface RawInterviewRow {
  id: string;
  version: number;
  application_id: string | null;
  company: string;
  role: string;
  round: string;
  interview_date: string;
  interview_time: string | null;
  duration_minutes: number | null;
  location: string;
  calendar_url: string | null;
  meeting_url: string | null;
  outcome: string;
  follow_up_date: string | null;
  notes: string;
  created_at: string;
  updated_at: string;
}

interface RawApplicationRow {
  id: string;
  alias: string;
  num: number;
  company: string;
  role: string;
  status_raw: string;
}

const VALID_OUTCOMES = new Set<string>(INTERVIEW_OUTCOMES);
const MAX_APPLICATIONS_PICKER = 500;
const CALENDAR_DAY_COUNT = 14;

/** Formats a Date as YYYY-MM-DD in the server's local calendar. */
export function formatLocalDate(now: Date): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Returns weekday (0=Sun..6=Sat) for a YYYY-MM-DD string using UTC math so DST never shifts a day. */
export function calendarWeekday(dateStr: string): number {
  const parts = dateStr.split("-").map(Number);
  const year = parts[0] ?? 2026;
  const month = parts[1] ?? 1;
  const day = parts[2] ?? 1;
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** Adds whole days to a YYYY-MM-DD string using UTC math so DST never shifts a day. */
export function addCalendarDays(dateStr: string, days: number): string {
  const parts = dateStr.split("-").map(Number);
  const year = parts[0] ?? 2026;
  const month = parts[1] ?? 1;
  const day = parts[2] ?? 1;
  const next = new Date(Date.UTC(year, month - 1, day + days));
  const y = next.getUTCFullYear();
  const m = String(next.getUTCMonth() + 1).padStart(2, "0");
  const d = String(next.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseTimeToMinutes(timeStr: string | null): number | null {
  if (!timeStr) return null;
  const parts = timeStr.split(":").map(Number);
  const hours = parts[0];
  const minutes = parts[1];
  if (
    hours === undefined ||
    minutes === undefined ||
    Number.isNaN(hours) ||
    Number.isNaN(minutes)
  ) {
    return null;
  }
  return hours * 60 + minutes;
}

/**
 * True when an interview on or before today has already ended based on server local time.
 * Interviews on today with no time remain upcoming for the day.
 */
function hasInterviewPassed(item: InterviewRecord, today: string, nowMinutes: number): boolean {
  if (item.interviewDate < today) return true;
  if (item.interviewDate > today) return false;
  const startMinutes = parseTimeToMinutes(item.interviewTime);
  if (startMinutes === null) return false;
  const endMinutes = startMinutes + (item.durationMinutes ?? 0);
  return endMinutes <= nowMinutes;
}

function toAppSummary(row: RawApplicationRow): LinkedApplicationSummary {
  return {
    id: row.id,
    num: Number(row.num),
    company: row.company,
    role: row.role,
    status: row.status_raw,
  };
}

function loadPickerApplications(db: Database): LinkedApplicationSummary[] {
  const rows = db
    .prepare(
      `SELECT id, alias, num, company, role, status_raw
       FROM applications
       ORDER BY num DESC, id ASC
       LIMIT ?`,
    )
    .all(MAX_APPLICATIONS_PICKER) as unknown as RawApplicationRow[];
  return rows.map(toAppSummary);
}

/**
 * Resolves linked applications by exact id or content alias across the entire
 * applications table, independent of the 500-row picker limit.
 */
function resolveLinkedApplications(
  db: Database,
  ids: readonly string[],
): Map<string, LinkedApplicationSummary> {
  const unique = [...new Set(ids)];
  const byKey = new Map<string, LinkedApplicationSummary>();
  if (unique.length === 0) return byKey;

  const stmtById = db.prepare(
    "SELECT id, alias, num, company, role, status_raw FROM applications WHERE id = ? LIMIT 1",
  );
  const stmtByAlias = db.prepare(
    "SELECT id, alias, num, company, role, status_raw FROM applications WHERE alias = ? LIMIT 1",
  );
  for (const key of unique) {
    const direct = stmtById.get(key) as unknown as RawApplicationRow | undefined;
    if (direct) {
      byKey.set(key, toAppSummary(direct));
      continue;
    }
    const viaAlias = stmtByAlias.get(key) as unknown as RawApplicationRow | undefined;
    if (viaAlias) {
      byKey.set(key, toAppSummary(viaAlias));
    }
  }
  return byKey;
}

function toOutcome(value: string): InterviewOutcome {
  return VALID_OUTCOMES.has(value) ? (value as InterviewOutcome) : "scheduled";
}

function hydrateRow(
  row: RawInterviewRow,
  appsByKey: Map<string, LinkedApplicationSummary>,
): InterviewRecord {
  const applicationId = row.application_id ?? null;
  const linkedApplication = applicationId !== null ? (appsByKey.get(applicationId) ?? null) : null;
  return {
    id: row.id,
    version: Number(row.version),
    applicationId,
    linkedApplication,
    company: row.company,
    role: row.role,
    round: row.round,
    interviewDate: row.interview_date,
    interviewTime: row.interview_time ?? null,
    durationMinutes: row.duration_minutes === null ? null : Number(row.duration_minutes),
    location: row.location,
    calendarUrl: row.calendar_url ?? null,
    meetingUrl: row.meeting_url ?? null,
    outcome: toOutcome(row.outcome),
    followUpDate: row.follow_up_date ?? null,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function compareUpcoming(a: InterviewRecord, b: InterviewRecord): number {
  if (a.interviewDate !== b.interviewDate) {
    return a.interviewDate < b.interviewDate ? -1 : 1;
  }
  const timeA = a.interviewTime ?? "99:99";
  const timeB = b.interviewTime ?? "99:99";
  if (timeA !== timeB) return timeA < timeB ? -1 : 1;
  const comp = a.company.localeCompare(b.company);
  if (comp !== 0) return comp;
  return a.id.localeCompare(b.id);
}

function comparePast(a: InterviewRecord, b: InterviewRecord): number {
  if (a.interviewDate !== b.interviewDate) {
    return a.interviewDate > b.interviewDate ? -1 : 1;
  }
  const timeA = a.interviewTime ?? "00:00";
  const timeB = b.interviewTime ?? "00:00";
  if (timeA !== timeB) return timeA > timeB ? -1 : 1;
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt > b.updatedAt ? -1 : 1;
  }
  return a.id.localeCompare(b.id);
}

function compareFollowUps(a: FollowUpItem, b: FollowUpItem): number {
  if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
  if (a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
  return compareUpcoming(a.interview, b.interview);
}

export function listInterviews(
  db: Database,
  options: { now?: () => Date } = {},
): InterviewsPayload {
  const now = options.now ? options.now() : new Date();
  const today = formatLocalDate(now);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const sevenDaysOut = addCalendarDays(today, 6);

  const applications = loadPickerApplications(db);
  const rawRows = db
    .prepare(
      `SELECT
         id, version, application_id, company, role, round,
         interview_date, interview_time, duration_minutes,
         location, calendar_url, meeting_url, outcome,
         follow_up_date, notes, created_at, updated_at
       FROM interviews
       ORDER BY interview_date ASC, COALESCE(interview_time, '99:99') ASC, id ASC`,
    )
    .all() as unknown as RawInterviewRow[];

  const referencedAppIds = rawRows
    .map((r) => r.application_id)
    .filter((id): id is string => id !== null);
  const appsByKey = resolveLinkedApplications(db, referencedAppIds);
  const interviews = rawRows.map((row) => hydrateRow(row, appsByKey));

  const upcoming: InterviewRecord[] = [];
  const past: InterviewRecord[] = [];
  const followUps: FollowUpItem[] = [];

  for (const item of interviews) {
    const passed = hasInterviewPassed(item, today, nowMinutes);
    const isUpcoming = item.outcome === "scheduled" && !passed;
    if (isUpcoming) {
      upcoming.push(item);
    } else {
      past.push(item);
    }

    const isClosedWithoutFollowUp = item.outcome === "rejected" || item.outcome === "cancelled";

    if (!isClosedWithoutFollowUp && item.followUpDate !== null) {
      followUps.push({
        interview: item,
        dueDate: item.followUpDate,
        overdue: item.followUpDate < today,
        reason: "follow_up_date",
      });
    } else if (!isClosedWithoutFollowUp && item.outcome !== "passed") {
      if (item.outcome === "awaiting_outcome") {
        followUps.push({
          interview: item,
          dueDate: item.interviewDate,
          overdue: item.interviewDate < today,
          reason: "awaiting_outcome",
        });
      } else if (item.outcome === "scheduled" && passed) {
        followUps.push({
          interview: item,
          dueDate: item.interviewDate,
          overdue: item.interviewDate < today,
          reason: "past_scheduled",
        });
      }
    }
  }

  upcoming.sort(compareUpcoming);
  past.sort(comparePast);
  followUps.sort(compareFollowUps);

  const calendarMap = new Map<string, CalendarDay>();
  const calendarDays: CalendarDay[] = [];
  for (let offset = 0; offset < CALENDAR_DAY_COUNT; offset += 1) {
    const date = addCalendarDays(today, offset);
    const day: CalendarDay = {
      date,
      isToday: offset === 0,
      interviews: [],
      followUps: [],
      studyBlocks: [],
    };
    calendarMap.set(date, day);
    calendarDays.push(day);
  }

  for (const item of interviews) {
    if (item.outcome === "cancelled") continue;
    const slot = calendarMap.get(item.interviewDate);
    if (slot) slot.interviews.push(item);
  }
  for (const followUp of followUps) {
    const slot = calendarMap.get(followUp.dueDate);
    if (slot) slot.followUps.push(followUp);
  }

  const studyBlocks = listStudyBlocks(db);
  let studyMinutesTwoWeeks = 0;
  let activeStudyBlockCount = 0;
  for (const block of studyBlocks) {
    if (!block.enabled) continue;
    activeStudyBlockCount += 1;
    for (const day of calendarDays) {
      if (block.startDate !== null && day.date < block.startDate) continue;
      const weekday = calendarWeekday(day.date);
      if (!block.days.includes(weekday)) continue;
      day.studyBlocks.push({
        blockId: block.id,
        title: block.title,
        startTime: block.startTime,
        endTime: block.endTime,
        durationMinutes: block.durationMinutes,
        calendarUrl: block.calendarUrl,
      });
      studyMinutesTwoWeeks += block.durationMinutes;
    }
  }
  for (const day of calendarDays) {
    day.studyBlocks.sort((a, b) => {
      if (a.startTime !== b.startTime) return a.startTime < b.startTime ? -1 : 1;
      const titleCmp = a.title.localeCompare(b.title);
      if (titleCmp !== 0) return titleCmp;
      return a.blockId.localeCompare(b.blockId);
    });
  }

  const nextSevenDaysCount = upcoming.filter((item) => item.interviewDate <= sevenDaysOut).length;
  const awaitingOutcomeCount = interviews.filter(
    (item) =>
      item.outcome === "awaiting_outcome" ||
      (item.outcome === "scheduled" && hasInterviewPassed(item, today, nowMinutes)),
  ).length;
  const followUpDueCount = followUps.filter((item) => item.dueDate <= today).length;

  return {
    ok: true,
    today,
    summary: {
      upcomingCount: upcoming.length,
      nextSevenDaysCount,
      nextInterview: upcoming[0] ?? null,
      awaitingOutcomeCount,
      followUpDueCount,
      studyMinutesTwoWeeks,
      activeStudyBlockCount,
    },
    calendarDays,
    upcoming,
    followUps,
    past,
    interviews,
    studyBlocks,
    applications,
  };
}

function getRawInterview(db: Database, id: string): RawInterviewRow | null {
  const row = db
    .prepare(
      `SELECT
         id, version, application_id, company, role, round,
         interview_date, interview_time, duration_minutes,
         location, calendar_url, meeting_url, outcome,
         follow_up_date, notes, created_at, updated_at
       FROM interviews
       WHERE id = ?`,
    )
    .get(id) as unknown as RawInterviewRow | undefined;
  return row ?? null;
}

export function createInterview(
  db: Database,
  input: InterviewCreateInput,
  options: { now?: () => Date; id?: string } = {},
): InterviewRecord {
  const timestamp = (options.now ? options.now() : new Date()).toISOString();
  const id = options.id ?? randomUUID();

  db.prepare(
    `INSERT INTO interviews (
       id, version, application_id, company, role, round,
       interview_date, interview_time, duration_minutes,
       location, calendar_url, meeting_url, outcome,
       follow_up_date, notes, created_at, updated_at
     ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.applicationId,
    input.company,
    input.role,
    input.round,
    input.interviewDate,
    input.interviewTime,
    input.durationMinutes,
    input.location,
    input.calendarUrl,
    input.meetingUrl,
    input.outcome,
    input.followUpDate,
    input.notes,
    timestamp,
    timestamp,
  );

  const created = getRawInterview(db, id);
  if (!created) {
    throw new InterviewStoreError(500, "write_failed", "Could not read back the saved interview.");
  }
  const byKey =
    created.application_id !== null
      ? resolveLinkedApplications(db, [created.application_id])
      : new Map<string, LinkedApplicationSummary>();
  return hydrateRow(created, byKey);
}

export function updateInterview(
  db: Database,
  input: InterviewUpdateInput,
  options: { now?: () => Date } = {},
): InterviewRecord {
  const existing = getRawInterview(db, input.id);
  if (!existing) {
    throw new InterviewStoreError(404, "not_found", "Interview not found.");
  }
  if (Number(existing.version) !== input.expectedVersion) {
    throw new InterviewStoreError(
      409,
      "conflict",
      "This interview changed in another tab. Refresh and try again.",
    );
  }

  const timestamp = (options.now ? options.now() : new Date()).toISOString();
  const result = db
    .prepare(
      `UPDATE interviews SET
         version = version + 1,
         application_id = ?,
         company = ?,
         role = ?,
         round = ?,
         interview_date = ?,
         interview_time = ?,
         duration_minutes = ?,
         location = ?,
         calendar_url = ?,
         meeting_url = ?,
         outcome = ?,
         follow_up_date = ?,
         notes = ?,
         updated_at = ?
       WHERE id = ? AND version = ?`,
    )
    .run(
      input.applicationId,
      input.company,
      input.role,
      input.round,
      input.interviewDate,
      input.interviewTime,
      input.durationMinutes,
      input.location,
      input.calendarUrl,
      input.meetingUrl,
      input.outcome,
      input.followUpDate,
      input.notes,
      timestamp,
      input.id,
      input.expectedVersion,
    );

  if (Number(result.changes) !== 1) {
    throw new InterviewStoreError(
      409,
      "conflict",
      "This interview changed in another tab. Refresh and try again.",
    );
  }

  const updated = getRawInterview(db, input.id);
  if (!updated) {
    throw new InterviewStoreError(404, "not_found", "Interview not found.");
  }
  const byKey =
    updated.application_id !== null
      ? resolveLinkedApplications(db, [updated.application_id])
      : new Map<string, LinkedApplicationSummary>();
  return hydrateRow(updated, byKey);
}

export function deleteInterview(db: Database, input: InterviewDeleteInput): { deletedId: string } {
  const existing = getRawInterview(db, input.id);
  if (!existing) {
    throw new InterviewStoreError(404, "not_found", "Interview not found.");
  }
  if (Number(existing.version) !== input.expectedVersion) {
    throw new InterviewStoreError(
      409,
      "conflict",
      "This interview changed in another tab. Refresh and try again.",
    );
  }
  const result = db
    .prepare("DELETE FROM interviews WHERE id = ? AND version = ?")
    .run(input.id, input.expectedVersion);
  if (Number(result.changes) !== 1) {
    throw new InterviewStoreError(
      409,
      "conflict",
      "This interview changed in another tab. Refresh and try again.",
    );
  }
  return { deletedId: input.id };
}
