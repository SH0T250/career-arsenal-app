import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { InterviewStoreError, listInterviews } from "../arsenal/src/interviews/store.ts";
import {
  studyBlockCreateSchema,
  studyBlockDeleteSchema,
  studyBlockUpdateSchema,
} from "../arsenal/src/interviews/study-schema.ts";
import {
  createStudyBlock,
  deleteStudyBlock,
  listStudyBlocks,
  updateStudyBlock,
} from "../arsenal/src/interviews/study-store.ts";

const dbs: Database[] = [];
afterAll(() => {
  for (const db of dbs) closeDatabase(db);
});

function freshDb(): Database {
  const db = openDatabase(":memory:");
  migrate(db);
  dbs.push(db);
  return db;
}

describe("study block schemas and store", () => {
  it("validates strict schemas, deduplicates and sorts days, and rejects overnight wrap", () => {
    const parsed = studyBlockCreateSchema.parse({
      title: "  Behavioral STAR drills  ",
      days: [5, 1, 3, 1],
      startTime: "18:30",
      durationMinutes: 90,
      startDate: "2026-12-22",
      calendarUrl: "https://calendar.example.com/star",
      notes: "Draft two leadership stories.",
    });
    expect(parsed.title).toBe("Behavioral STAR drills");
    expect(parsed.days).toEqual([1, 3, 5]);
    expect(parsed.enabled).toBe(true);

    expect(
      studyBlockCreateSchema.safeParse({
        title: "Unknown field test",
        days: [1],
        startTime: "10:00",
        durationMinutes: 60,
        extraField: "nope",
      }).success,
    ).toBe(false);

    expect(
      studyBlockCreateSchema.safeParse({
        title: "Wrap past midnight",
        days: [1],
        startTime: "23:00",
        durationMinutes: 60,
      }).success,
    ).toBe(false);

    expect(
      studyBlockCreateSchema.safeParse({
        title: "Bad day index",
        days: [7],
        startTime: "10:00",
        durationMinutes: 60,
      }).success,
    ).toBe(false);

    expect(
      studyBlockUpdateSchema.safeParse({
        id: "11111111-1111-4111-8111-111111111111",
        expectedVersion: 1,
      }).success,
    ).toBe(false);
  });

  it("supports create, partial toggle preserving optional fields, edit, conflict, and delete", () => {
    const db = freshDb();
    const fixedNow = () => new Date(2026, 11, 21, 9, 0, 0); // Mon Dec 21, 2026

    const created = createStudyBlock(
      db,
      studyBlockCreateSchema.parse({
        title: "System design practice",
        days: [1, 3, 5],
        startTime: "19:00",
        durationMinutes: 90,
        startDate: "2026-12-23",
        calendarUrl: "https://calendar.example.com/sd",
        notes: "Whiteboard drills",
      }),
      { now: fixedNow },
    );
    expect(created.version).toBe(1);
    expect(created.endTime).toBe("20:30");
    expect(created.enabled).toBe(true);

    // Partial toggle (pause) must preserve startDate, calendarUrl, and notes.
    const paused = updateStudyBlock(
      db,
      studyBlockUpdateSchema.parse({
        id: created.id,
        expectedVersion: 1,
        enabled: false,
      }),
      { now: fixedNow },
    );
    expect(paused.version).toBe(2);
    expect(paused.enabled).toBe(false);
    expect(paused.startDate).toBe("2026-12-23");
    expect(paused.calendarUrl).toBe("https://calendar.example.com/sd");
    expect(paused.notes).toBe("Whiteboard drills");

    // Stale expectedVersion throws 409 conflict.
    expect(() =>
      updateStudyBlock(
        db,
        studyBlockUpdateSchema.parse({
          id: created.id,
          expectedVersion: 1,
          enabled: true,
        }),
      ),
    ).toThrowError(InterviewStoreError);

    // Partial time change that causes same-day overflow throws 400.
    expect(() =>
      updateStudyBlock(
        db,
        studyBlockUpdateSchema.parse({
          id: created.id,
          expectedVersion: 2,
          startTime: "23:00",
        }),
      ),
    ).toThrowError(InterviewStoreError);

    // Explicit null clears optional startDate and calendarUrl.
    const cleared = updateStudyBlock(
      db,
      studyBlockUpdateSchema.parse({
        id: created.id,
        expectedVersion: 2,
        startDate: null,
        calendarUrl: null,
        enabled: true,
      }),
      { now: fixedNow },
    );
    expect(cleared.version).toBe(3);
    expect(cleared.startDate).toBeNull();
    expect(cleared.calendarUrl).toBeNull();
    expect(cleared.enabled).toBe(true);

    const deleted = deleteStudyBlock(
      db,
      studyBlockDeleteSchema.parse({ id: created.id, expectedVersion: 3 }),
    );
    expect(deleted.deletedId).toBe(created.id);
    expect(listStudyBlocks(db)).toEqual([]);
  });

  it("expands active study blocks onto the two-week calendar respecting days, startDate, and paused state", () => {
    const db = freshDb();
    const fixedNow = () => new Date(2026, 11, 21, 9, 0, 0); // Mon Dec 21, 2026

    // Active Mon/Wed/Fri starting Wed Dec 23 -> occurs 5 times in Dec 21..Jan 3 (Dec 23, 25, 28, 30, Jan 1)
    createStudyBlock(
      db,
      studyBlockCreateSchema.parse({
        title: "Case study prep",
        days: [1, 3, 5],
        startTime: "19:00",
        durationMinutes: 60,
        startDate: "2026-12-23",
      }),
      { now: fixedNow },
    );

    // Paused daily block -> must not appear on calendar or add to studyMinutesTwoWeeks
    createStudyBlock(
      db,
      studyBlockCreateSchema.parse({
        title: "Paused flash cards",
        days: [0, 1, 2, 3, 4, 5, 6],
        startTime: "08:00",
        durationMinutes: 30,
        enabled: false,
      }),
      { now: fixedNow },
    );

    const payload = listInterviews(db, { now: fixedNow });
    expect(payload.studyBlocks).toHaveLength(2);
    expect(payload.summary.activeStudyBlockCount).toBe(1);
    expect(payload.summary.studyMinutesTwoWeeks).toBe(300);

    const datesWithStudy = payload.calendarDays
      .filter((day) => day.studyBlocks.length > 0)
      .map((day) => day.date);
    expect(datesWithStudy).toEqual([
      "2026-12-23",
      "2026-12-25",
      "2026-12-28",
      "2026-12-30",
      "2027-01-01",
    ]);
  });
});
