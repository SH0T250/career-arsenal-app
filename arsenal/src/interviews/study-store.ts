import { randomUUID } from "node:crypto";
import type { Database } from "../db/database.ts";
import { InterviewStoreError } from "./store.ts";
import {
  computeStudyEndTime,
  fitsWithinSameDay,
  type StudyBlockCreateInput,
  type StudyBlockDeleteInput,
  type StudyBlockRecord,
  type StudyBlockUpdateInput,
} from "./study-schema.ts";

interface RawStudyBlockRow {
  id: string;
  version: number;
  title: string;
  days_json: string;
  start_time: string;
  duration_minutes: number;
  start_date: string | null;
  calendar_url: string | null;
  notes: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

function parseStoredDays(raw: string): number[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid = parsed.filter(
      (item): item is number =>
        typeof item === "number" && Number.isInteger(item) && item >= 0 && item <= 6,
    );
    return [...new Set(valid)].sort((a, b) => a - b);
  } catch {
    return [];
  }
}

function hydrateStudyBlock(row: RawStudyBlockRow): StudyBlockRecord {
  const durationMinutes = Number(row.duration_minutes);
  return {
    id: row.id,
    version: Number(row.version),
    title: row.title,
    days: parseStoredDays(row.days_json),
    startTime: row.start_time,
    endTime: computeStudyEndTime(row.start_time, durationMinutes),
    durationMinutes,
    startDate: row.start_date ?? null,
    calendarUrl: row.calendar_url ?? null,
    notes: row.notes,
    enabled: Number(row.enabled) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getRawStudyBlock(db: Database, id: string): RawStudyBlockRow | null {
  const row = db
    .prepare(
      `SELECT
         id, version, title, days_json, start_time, duration_minutes,
         start_date, calendar_url, notes, enabled, created_at, updated_at
       FROM study_blocks
       WHERE id = ?
       LIMIT 1`,
    )
    .get(id) as unknown as RawStudyBlockRow | undefined;
  return row ?? null;
}

export function listStudyBlocks(db: Database): StudyBlockRecord[] {
  const rows = db
    .prepare(
      `SELECT
         id, version, title, days_json, start_time, duration_minutes,
         start_date, calendar_url, notes, enabled, created_at, updated_at
       FROM study_blocks
       ORDER BY enabled DESC, start_time ASC, title ASC, id ASC`,
    )
    .all() as unknown as RawStudyBlockRow[];
  return rows.map(hydrateStudyBlock);
}

export function createStudyBlock(
  db: Database,
  input: StudyBlockCreateInput,
  options: { now?: () => Date } = {},
): StudyBlockRecord {
  const id = randomUUID();
  const timestamp = (options.now ? options.now() : new Date()).toISOString();
  db.prepare(
    `INSERT INTO study_blocks (
       id, version, title, days_json, start_time, duration_minutes,
       start_date, calendar_url, notes, enabled, created_at, updated_at
     ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.title,
    JSON.stringify(input.days),
    input.startTime,
    input.durationMinutes,
    input.startDate,
    input.calendarUrl,
    input.notes,
    input.enabled ? 1 : 0,
    timestamp,
    timestamp,
  );

  const created = getRawStudyBlock(db, id);
  if (!created) {
    throw new InterviewStoreError(
      500,
      "write_failed",
      "Could not read back the saved study block.",
    );
  }
  return hydrateStudyBlock(created);
}

export function updateStudyBlock(
  db: Database,
  input: StudyBlockUpdateInput,
  options: { now?: () => Date } = {},
): StudyBlockRecord {
  const existing = getRawStudyBlock(db, input.id);
  if (!existing) {
    throw new InterviewStoreError(404, "not_found", "Study block not found.");
  }
  if (Number(existing.version) !== input.expectedVersion) {
    throw new InterviewStoreError(
      409,
      "conflict",
      "This study block changed in another tab. Refresh and try again.",
    );
  }

  const nextTitle = input.title ?? existing.title;
  const nextDaysJson = input.days !== undefined ? JSON.stringify(input.days) : existing.days_json;
  const nextStartTime = input.startTime ?? existing.start_time;
  const nextDuration = input.durationMinutes ?? Number(existing.duration_minutes);
  if (!fitsWithinSameDay(nextStartTime, nextDuration)) {
    throw new InterviewStoreError(
      400,
      "bad_body",
      "Study block must finish by 23:59 on the same day.",
    );
  }
  const nextStartDate =
    input.startDate !== undefined ? input.startDate : (existing.start_date ?? null);
  const nextCalendarUrl =
    input.calendarUrl !== undefined ? input.calendarUrl : (existing.calendar_url ?? null);
  const nextNotes = input.notes ?? existing.notes;
  const nextEnabled =
    input.enabled !== undefined ? (input.enabled ? 1 : 0) : Number(existing.enabled);
  const timestamp = (options.now ? options.now() : new Date()).toISOString();

  const result = db
    .prepare(
      `UPDATE study_blocks SET
         version = version + 1,
         title = ?,
         days_json = ?,
         start_time = ?,
         duration_minutes = ?,
         start_date = ?,
         calendar_url = ?,
         notes = ?,
         enabled = ?,
         updated_at = ?
       WHERE id = ? AND version = ?`,
    )
    .run(
      nextTitle,
      nextDaysJson,
      nextStartTime,
      nextDuration,
      nextStartDate,
      nextCalendarUrl,
      nextNotes,
      nextEnabled,
      timestamp,
      input.id,
      input.expectedVersion,
    );

  if (Number(result.changes) !== 1) {
    throw new InterviewStoreError(
      409,
      "conflict",
      "This study block changed in another tab. Refresh and try again.",
    );
  }

  const updated = getRawStudyBlock(db, input.id);
  if (!updated) {
    throw new InterviewStoreError(404, "not_found", "Study block not found.");
  }
  return hydrateStudyBlock(updated);
}

export function deleteStudyBlock(
  db: Database,
  input: StudyBlockDeleteInput,
): { deletedId: string } {
  const existing = getRawStudyBlock(db, input.id);
  if (!existing) {
    throw new InterviewStoreError(404, "not_found", "Study block not found.");
  }
  if (Number(existing.version) !== input.expectedVersion) {
    throw new InterviewStoreError(
      409,
      "conflict",
      "This study block changed in another tab. Refresh and try again.",
    );
  }
  const result = db
    .prepare("DELETE FROM study_blocks WHERE id = ? AND version = ?")
    .run(input.id, input.expectedVersion);
  if (Number(result.changes) !== 1) {
    throw new InterviewStoreError(
      409,
      "conflict",
      "This study block changed in another tab. Refresh and try again.",
    );
  }
  return { deletedId: input.id };
}
