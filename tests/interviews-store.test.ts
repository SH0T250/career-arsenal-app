import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import {
  interviewCreateSchema,
  interviewDeleteSchema,
  interviewUpdateSchema,
  isValidCalendarDate,
  validateHttpsUrl,
} from "../arsenal/src/interviews/schema.ts";
import {
  addCalendarDays,
  createInterview,
  deleteInterview,
  formatLocalDate,
  InterviewStoreError,
  listInterviews,
  updateInterview,
} from "../arsenal/src/interviews/store.ts";

const openDbs: Database[] = [];
afterAll(() => {
  for (const db of openDbs) closeDatabase(db);
});

function createDb(): Database {
  const db = openDatabase(":memory:");
  migrate(db);
  openDbs.push(db);
  return db;
}

describe("interviews schema validation", () => {
  it("validates real calendar dates and rejects impossible dates", () => {
    expect(isValidCalendarDate("2026-12-21")).toBe(true);
    expect(isValidCalendarDate("2024-02-29")).toBe(true);
    expect(isValidCalendarDate("2026-02-29")).toBe(false);
    expect(isValidCalendarDate("2026-02-30")).toBe(false);
    expect(isValidCalendarDate("2026-13-01")).toBe(false);
    expect(isValidCalendarDate("2026-00-10")).toBe(false);
    expect(isValidCalendarDate("1999-12-31")).toBe(false);
  });

  it("enforces https-only URLs with no credentials and normalized length cap", () => {
    expect(validateHttpsUrl("")).toEqual({ ok: true, value: null });
    expect(validateHttpsUrl("   ")).toEqual({ ok: true, value: null });
    expect(validateHttpsUrl("https://meet.example.com/room-1")).toEqual({
      ok: true,
      value: "https://meet.example.com/room-1",
    });
    expect(validateHttpsUrl("http://meet.example.com/room-1").ok).toBe(false);
    expect(validateHttpsUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateHttpsUrl("https://user:pass@example.com/room").ok).toBe(false);
    expect(validateHttpsUrl("https://user@example.com/room").ok).toBe(false);
    expect(validateHttpsUrl("https://meet.example.com/bad\nurl").ok).toBe(false);
    // Percent-encoding expands each non-ASCII char to 9 bytes, exceeding 2048 after normalization.
    const expanded = `https://meet.example.com/${"あ".repeat(300)}`;
    expect(expanded.length).toBeLessThan(2048);
    expect(validateHttpsUrl(expanded).ok).toBe(false);
  });

  it("accepts duplicate application id suffixes including ~10 and rejects unknown fields", () => {
    const parsed = interviewCreateSchema.parse({
      applicationId: "3~abcdef012345~10",
      company: " Northwind Labs ",
      role: " Project Manager ",
      round: " Hiring Manager ",
      interviewDate: "2026-12-23",
      interviewTime: "14:30",
      durationMinutes: 45,
      location: "Remote (Zoom)",
      calendarUrl: "https://calendar.example.com/event/1",
      meetingUrl: "https://meet.example.com/abc",
      notes: "Prep system design notes.\r\nAsk about team roadmap.",
    });
    expect(parsed.applicationId).toBe("3~abcdef012345~10");
    expect(parsed.company).toBe("Northwind Labs");
    expect(parsed.outcome).toBe("scheduled");
    expect(parsed.notes).toBe("Prep system design notes.\nAsk about team roadmap.");

    const extra = interviewCreateSchema.safeParse({
      company: "Northwind",
      role: "PM",
      round: "Screen",
      interviewDate: "2026-12-23",
      unexpected: true,
    });
    expect(extra.success).toBe(false);
  });

  it("requires expectedVersion on update and delete and rejects bad ids/times", () => {
    expect(
      interviewUpdateSchema.safeParse({
        id: "11111111-1111-4111-8111-111111111111",
        company: "Acme",
        role: "PM",
        round: "Screen",
        interviewDate: "2026-12-23",
      }).success,
    ).toBe(false);

    expect(
      interviewDeleteSchema.safeParse({
        id: "11111111-1111-4111-8111-111111111111",
      }).success,
    ).toBe(false);

    expect(
      interviewCreateSchema.safeParse({
        company: "Acme",
        role: "PM",
        round: "Screen",
        interviewDate: "2026-12-23",
        interviewTime: "25:00",
      }).success,
    ).toBe(false);

    expect(
      interviewCreateSchema.safeParse({
        company: "Acme",
        role: "PM",
        round: "Screen",
        interviewDate: "2026-12-23",
        durationMinutes: 2,
      }).success,
    ).toBe(false);
  });
});

describe("interviews store CRUD and projections", () => {
  const fixedNow = () => new Date(2026, 11, 21, 14, 0, 0);

  it("computes local date and DST-safe calendar arithmetic", () => {
    expect(formatLocalDate(fixedNow())).toBe("2026-12-21");
    expect(addCalendarDays("2026-12-21", 13)).toBe("2027-01-03");
    expect(addCalendarDays("2026-03-07", 2)).toBe("2026-03-09");
  });

  it("handles CRUD, integer version concurrency, time-aware today checks, and linked apps", () => {
    const db = createDb();

    db.prepare(
      `INSERT INTO applications (
         id, alias, num, line_no, date, company, via, role, location, url,
         score_text, score, status_raw, status_id, pdf_ready, report_numbers,
         report_file, report_link, report_target, report_text, notes,
         applied_date, applied_date_approx, duplicate_num, search_doc_id
       ) VALUES (
         '1', '1~abcdef012345', 1, 5, '2026-12-10', 'Northwind Labs', 'Direct',
         'Senior PM', 'Remote', 'https://example.com/jobs/1', '4.5', 4.5,
         'Interview', 'interview', 1, '001', NULL, NULL, NULL, NULL, '',
         '2026-12-10', 0, 0, 'app:1'
       )`,
    ).run();

    const sameClock = () => new Date("2026-12-21T15:00:00.000Z");

    const upcoming1 = createInterview(
      db,
      interviewCreateSchema.parse({
        applicationId: "1",
        company: "Northwind Labs",
        role: "Senior PM",
        round: "Hiring Manager",
        interviewDate: "2026-12-22",
        interviewTime: "10:00",
        durationMinutes: 45,
        location: "Remote (Zoom)",
        meetingUrl: "https://meet.example.com/nw",
        calendarUrl: "https://calendar.example.com/nw",
        notes: "Review project timeline.",
      }),
      { now: sameClock },
    );
    expect(upcoming1.version).toBe(1);
    expect(upcoming1.linkedApplication?.company).toBe("Northwind Labs");

    // An 08:00 (30 min) interview today is already finished at 14:00, so it is NOT Next interview.
    createInterview(
      db,
      interviewCreateSchema.parse({
        company: "Morning Corp",
        role: "Lead PM",
        round: "Screen",
        interviewDate: "2026-12-21",
        interviewTime: "08:00",
        durationMinutes: 30,
      }),
      { now: sameClock },
    );

    // Upcoming beyond 7 days.
    createInterview(
      db,
      interviewCreateSchema.parse({
        company: "Beacon Grid",
        role: "Operations Lead",
        round: "Final Round",
        interviewDate: "2026-12-30",
        interviewTime: "15:00",
      }),
      { now: sameClock },
    );

    // Past interview awaiting outcome with overdue follow-up.
    createInterview(
      db,
      interviewCreateSchema.parse({
        company: "Harbor Systems",
        role: "Implementation Lead",
        round: "Panel Interview",
        interviewDate: "2026-12-18",
        outcome: "awaiting_outcome",
        followUpDate: "2026-12-19",
      }),
      { now: sameClock },
    );

    const payload = listInterviews(db, { now: fixedNow });
    expect(payload.today).toBe("2026-12-21");
    expect(payload.calendarDays).toHaveLength(14);
    expect(payload.summary.upcomingCount).toBe(2);
    expect(payload.summary.nextSevenDaysCount).toBe(1);
    expect(payload.summary.nextInterview?.company).toBe("Northwind Labs");
    expect(payload.summary.awaitingOutcomeCount).toBe(2);
    expect(payload.upcoming.map((i) => i.company)).toEqual(["Northwind Labs", "Beacon Grid"]);
    expect(payload.followUps.map((f) => [f.interview.company, f.overdue])).toEqual([
      ["Harbor Systems", true],
      ["Morning Corp", false],
    ]);

    // Update at the EXACT SAME millisecond still increments version to 2!
    const updated = updateInterview(
      db,
      interviewUpdateSchema.parse({
        id: upcoming1.id,
        expectedVersion: upcoming1.version,
        applicationId: "1",
        company: "Northwind Labs",
        role: "Senior PM",
        round: "Panel Interview",
        interviewDate: "2026-12-22",
        interviewTime: "11:00",
        outcome: "passed",
      }),
      { now: sameClock },
    );
    expect(updated.version).toBe(2);
    expect(updated.round).toBe("Panel Interview");

    // Stale version 1 fails with 409 even though timestamps are identical.
    expect(() =>
      updateInterview(
        db,
        interviewUpdateSchema.parse({
          id: upcoming1.id,
          expectedVersion: 1,
          company: "Northwind Labs",
          role: "Senior PM",
          round: "Stale",
          interviewDate: "2026-12-22",
        }),
      ),
    ).toThrow(InterviewStoreError);

    expect(() => deleteInterview(db, { id: upcoming1.id, expectedVersion: 1 })).toThrow(
      InterviewStoreError,
    );

    expect(deleteInterview(db, { id: upcoming1.id, expectedVersion: 2 })).toEqual({
      deletedId: upcoming1.id,
    });

    expect(() => deleteInterview(db, { id: upcoming1.id, expectedVersion: 2 })).toThrow(
      InterviewStoreError,
    );
  });
});
