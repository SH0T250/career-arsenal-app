import { describe, expect, it } from "vitest";
import {
  formatCalendarHeader,
  formatFollowUpReason,
  formatOutcomeLabel,
  formatShortDate,
  formatStudyDays,
  formatStudyHours,
  formatTimeLabel,
  formatTimeRange,
  parseInterviewsPayload,
  parseStudyBlockRecord,
  safeHttpsUrl,
  validateInterviewForm,
  validateStudyBlockForm,
} from "../arsenal/public/js/interviews-model.js";

describe("interviews browser model", () => {
  it("formats dates, times, outcomes, follow-up reasons, and study block labels", () => {
    expect(formatShortDate("2026-12-21")).toBe("Mon, Dec 21");
    expect(formatCalendarHeader("2026-12-21")).toEqual({
      weekday: "Mon",
      dayNum: "21",
      month: "Dec",
    });
    expect(formatTimeLabel("09:05")).toBe("9:05 AM");
    expect(formatTimeLabel("12:00")).toBe("12:00 PM");
    expect(formatTimeLabel("15:30")).toBe("3:30 PM");
    expect(formatTimeLabel("00:15")).toBe("12:15 AM");
    expect(formatTimeLabel(null)).toBe("Time TBD");
    expect(formatOutcomeLabel("awaiting_outcome")).toBe("Awaiting outcome");
    expect(formatFollowUpReason("past_scheduled")).toBe("Past scheduled date (update outcome)");

    expect(formatStudyDays([1, 2, 3, 4, 5])).toBe("Weekdays");
    expect(formatStudyDays([0, 6])).toBe("Weekends");
    expect(formatStudyDays([0, 1, 2, 3, 4, 5, 6])).toBe("Every day");
    expect(formatStudyDays([5, 1, 3, 1])).toBe("Mon, Wed, Fri");
    expect(formatStudyDays([])).toBe("No days");

    expect(formatTimeRange("19:00", "20:30")).toBe("7:00 PM - 8:30 PM");
    expect(formatStudyHours(0)).toBe("0 hr");
    expect(formatStudyHours(90)).toBe("1.5 hr");
    expect(formatStudyHours(720)).toBe("12 hr");
  });

  it("allows only https URLs with no embedded credentials", () => {
    expect(safeHttpsUrl("https://meet.example.com/abc")).toBe("https://meet.example.com/abc");
    expect(safeHttpsUrl("http://meet.example.com/abc")).toBeNull();
    expect(safeHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpsUrl("https://user:pass@example.com")).toBeNull();
  });

  it("validates interview form values and rejects bad fields", () => {
    const valid = validateInterviewForm({
      applicationId: "",
      company: "Northwind Labs",
      role: "Project Manager",
      round: "Technical Screen",
      interviewDate: "2026-12-23",
      interviewTime: "10:30",
      durationMinutes: "45",
      location: "Remote",
      calendarUrl: "https://calendar.example.com/1",
      meetingUrl: "https://meet.example.com/1",
      outcome: "scheduled",
      followUpDate: "2026-12-26",
      notes: "Prepare architecture talking points.",
    });
    expect(valid.ok).toBe(true);

    const badDate = validateInterviewForm({
      applicationId: "",
      company: "Northwind Labs",
      role: "Project Manager",
      round: "Technical Screen",
      interviewDate: "2026-02-30",
      interviewTime: "",
      durationMinutes: "",
      location: "",
      calendarUrl: "",
      meetingUrl: "",
      outcome: "scheduled",
      followUpDate: "",
      notes: "",
    });
    expect(badDate.ok).toBe(false);

    const badLink = validateInterviewForm({
      applicationId: "",
      company: "Northwind Labs",
      role: "Project Manager",
      round: "Technical Screen",
      interviewDate: "2026-12-23",
      interviewTime: "",
      durationMinutes: "",
      location: "",
      calendarUrl: "http://calendar.example.com/1",
      meetingUrl: "",
      outcome: "scheduled",
      followUpDate: "",
      notes: "",
    });
    expect(badLink.ok).toBe(false);
  });

  it("validates study block form values and rejects invalid days, duration, and overnight wrap", () => {
    const valid = validateStudyBlockForm({
      title: "System design practice",
      days: [1, 3, 5],
      startTime: "19:00",
      durationMinutes: "90",
      startDate: "2026-12-21",
      calendarUrl: "https://calendar.example.com/study",
      notes: "Focus on scaling patterns.",
      enabled: true,
    });
    expect(valid.ok).toBe(true);

    const noDays = validateStudyBlockForm({
      title: "System design practice",
      days: [],
      startTime: "19:00",
      durationMinutes: "90",
      startDate: "",
      calendarUrl: "",
      notes: "",
      enabled: true,
    });
    expect(noDays.ok).toBe(false);

    const tooShort = validateStudyBlockForm({
      title: "Quick review",
      days: [2],
      startTime: "19:00",
      durationMinutes: "10",
      startDate: "",
      calendarUrl: "",
      notes: "",
      enabled: true,
    });
    expect(tooShort.ok).toBe(false);

    const wrapsMidnight = validateStudyBlockForm({
      title: "Late night drill",
      days: [2],
      startTime: "23:00",
      durationMinutes: "90",
      startDate: "",
      calendarUrl: "",
      notes: "",
      enabled: true,
    });
    expect(wrapsMidnight.ok).toBe(false);
  });

  it("rejects malformed API payloads and accepts valid ones with study blocks", () => {
    expect(parseInterviewsPayload(null)).toBeNull();
    expect(parseInterviewsPayload({ ok: true, today: "bad" })).toBeNull();
    expect(parseStudyBlockRecord({ id: "bad" })).toBeNull();

    const ok = parseInterviewsPayload({
      ok: true,
      today: "2026-12-21",
      summary: {
        upcomingCount: 0,
        nextSevenDaysCount: 0,
        nextInterview: null,
        awaitingOutcomeCount: 0,
        followUpDueCount: 0,
        studyMinutesTwoWeeks: 180,
        activeStudyBlockCount: 1,
      },
      calendarDays: [
        {
          date: "2026-12-21",
          isToday: true,
          interviews: [],
          followUps: [],
          studyBlocks: [
            {
              blockId: "11111111-1111-4111-8111-111111111111",
              title: "System design practice",
              startTime: "19:00",
              endTime: "20:30",
              durationMinutes: 90,
              calendarUrl: null,
            },
          ],
        },
      ],
      upcoming: [],
      followUps: [],
      past: [],
      interviews: [],
      studyBlocks: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          version: 1,
          title: "System design practice",
          days: [1, 3],
          startTime: "19:00",
          endTime: "20:30",
          durationMinutes: 90,
          startDate: null,
          calendarUrl: null,
          notes: "",
          enabled: true,
          createdAt: "2026-12-21T10:00:00.000Z",
          updatedAt: "2026-12-21T10:00:00.000Z",
        },
      ],
      applications: [],
    });
    expect(ok).not.toBeNull();
    expect(ok?.today).toBe("2026-12-21");
    expect(ok?.studyBlocks).toHaveLength(1);
    expect(ok?.calendarDays[0]?.studyBlocks).toHaveLength(1);
  });
});
