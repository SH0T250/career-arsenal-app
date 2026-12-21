import { describe, expect, it } from "vitest";
import {
  formatCalendarHeader,
  formatFollowUpReason,
  formatOutcomeLabel,
  formatShortDate,
  formatTimeLabel,
  parseInterviewsPayload,
  safeHttpsUrl,
  validateInterviewForm,
} from "../arsenal/public/js/interviews-model.js";

describe("interviews browser model", () => {
  it("formats dates, times, outcomes, and follow-up reasons", () => {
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
  });

  it("allows only https URLs with no embedded credentials", () => {
    expect(safeHttpsUrl("https://meet.example.com/abc")).toBe("https://meet.example.com/abc");
    expect(safeHttpsUrl("http://meet.example.com/abc")).toBeNull();
    expect(safeHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpsUrl("https://user:pass@example.com")).toBeNull();
  });

  it("validates form values and rejects bad fields", () => {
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

  it("rejects malformed API payloads and accepts valid ones", () => {
    expect(parseInterviewsPayload(null)).toBeNull();
    expect(parseInterviewsPayload({ ok: true, today: "bad" })).toBeNull();
    const ok = parseInterviewsPayload({
      ok: true,
      today: "2026-12-21",
      summary: {
        upcomingCount: 0,
        nextSevenDaysCount: 0,
        nextInterview: null,
        awaitingOutcomeCount: 0,
        followUpDueCount: 0,
      },
      calendarDays: [{ date: "2026-12-21", isToday: true, interviews: [], followUps: [] }],
      upcoming: [],
      followUps: [],
      past: [],
      interviews: [],
      applications: [],
    });
    expect(ok).not.toBeNull();
    expect(ok?.today).toBe("2026-12-21");
  });
});
