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

  it("enforces https-only URLs with no embedded credentials or control characters", () => {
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
  });

  it("parses valid create payloads and rejects unknown fields", () => {
    const parsed = interviewCreateSchema.parse({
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
    expect(parsed.company).toBe("Northwind Labs");
    expect(parsed.role).toBe("Project Manager");
    expect(parsed.round).toBe("Hiring Manager");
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

  it("rejects bad times, bad durations, and bad ids", () => {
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

    expect(interviewDeleteSchema.safeParse({ id: "not-a-uuid" }).success).toBe(false);
    expect(
      interviewUpdateSchema.safeParse({
        id: "not-a-uuid",
        company: "Acme",
        role: "PM",
        round: "Screen",
        interviewDate: "2026-12-23",
      }).success,
    ).toBe(false);
  });
});

describe("interviews store CRUD and projections", () => {
  const fixedNow = () => new Date(2026, 11, 21, 10, 0, 0);

  it("computes local date and DST-safe calendar arithmetic", () => {
    expect(formatLocalDate(fixedNow())).toBe("2026-12-21");
    expect(addCalendarDays("2026-12-21", 13)).toBe("2027-01-03");
    expect(addCalendarDays("2026-03-07", 2)).toBe("2026-03-09");
  });

  it("creates, lists, updates, and deletes interviews with optimistic concurrency", () => {
    const db = createDb();

    // Seed one linked application row.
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
      { now: () => new Date("2026-12-21T15:00:00.000Z") },
    );
    expect(upcoming1.linkedApplication).toEqual({
      id: "1",
      num: 1,
      company: "Northwind Labs",
      role: "Senior PM",
      status: "Interview",
    });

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
      { now: () => new Date("2026-12-21T15:01:00.000Z") },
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
      { now: () => new Date("2026-12-21T15:02:00.000Z") },
    );

    // Past interview still marked scheduled (triggers overdue follow-up & awaiting outcome).
    createInterview(
      db,
      interviewCreateSchema.parse({
        company: "Cedar Works",
        role: "Program Manager",
        round: "Recruiter Screen",
        interviewDate: "2026-12-20",
        outcome: "scheduled",
      }),
      { now: () => new Date("2026-12-21T15:03:00.000Z") },
    );

    const payload = listInterviews(db, { now: fixedNow });
    expect(payload.today).toBe("2026-12-21");
    expect(payload.calendarDays).toHaveLength(14);
    expect(payload.calendarDays[0]?.date).toBe("2026-12-21");
    expect(payload.calendarDays[0]?.isToday).toBe(true);
    expect(payload.calendarDays[1]?.date).toBe("2026-12-22");
    expect(payload.calendarDays[1]?.interviews.map((i) => i.company)).toEqual(["Northwind Labs"]);

    expect(payload.summary.upcomingCount).toBe(2);
    expect(payload.summary.nextSevenDaysCount).toBe(1);
    expect(payload.summary.nextInterview?.company).toBe("Northwind Labs");
    expect(payload.summary.awaitingOutcomeCount).toBe(2);
    expect(payload.summary.followUpDueCount).toBe(2);

    expect(payload.upcoming.map((i) => i.company)).toEqual(["Northwind Labs", "Beacon Grid"]);
    // Follow-ups sorted overdue first, oldest due date first.
    expect(payload.followUps.map((f) => [f.interview.company, f.overdue, f.dueDate])).toEqual([
      ["Harbor Systems", true, "2026-12-19"],
      ["Cedar Works", true, "2026-12-20"],
    ]);
    expect(payload.past.map((i) => i.company)).toEqual(["Cedar Works", "Harbor Systems"]);

    // Update with valid expectedUpdatedAt succeeds.
    const updated = updateInterview(
      db,
      interviewUpdateSchema.parse({
        id: upcoming1.id,
        expectedUpdatedAt: upcoming1.updatedAt,
        applicationId: "1",
        company: "Northwind Labs",
        role: "Senior PM",
        round: "Panel Interview",
        interviewDate: "2026-12-22",
        interviewTime: "11:00",
        outcome: "passed",
      }),
      { now: () => new Date("2026-12-21T16:00:00.000Z") },
    );
    expect(updated.round).toBe("Panel Interview");
    expect(updated.outcome).toBe("passed");

    // Stale expectedUpdatedAt throws 409 conflict.
    expect(() =>
      updateInterview(
        db,
        interviewUpdateSchema.parse({
          id: upcoming1.id,
          expectedUpdatedAt: upcoming1.updatedAt,
          company: "Northwind Labs",
          role: "Senior PM",
          round: "Stale",
          interviewDate: "2026-12-22",
        }),
      ),
    ).toThrow(InterviewStoreError);

    // Delete with stale expectedUpdatedAt throws 409.
    expect(() =>
      deleteInterview(db, { id: upcoming1.id, expectedUpdatedAt: upcoming1.updatedAt }),
    ).toThrow(InterviewStoreError);

    // Delete with current expectedUpdatedAt succeeds.
    expect(deleteInterview(db, { id: upcoming1.id, expectedUpdatedAt: updated.updatedAt })).toEqual(
      { deletedId: upcoming1.id },
    );

    // Deleting again returns 404.
    expect(() => deleteInterview(db, { id: upcoming1.id })).toThrow(InterviewStoreError);
  });
});
