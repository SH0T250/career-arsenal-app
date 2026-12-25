import { describe, expect, it } from "vitest";
import {
  attentionReasonTone,
  formatActivityTransition,
  formatKpiScore,
  isValidOverviewResponse,
} from "../arsenal/public/js/overview-model.js";

export function sampleOverview() {
  return {
    ok: true,
    trackerFound: true,
    syncedAt: "2026-12-19T12:00:00.000Z",
    issues: 0,
    total: 5,
    kpis: {
      total: 5,
      active: 3,
      interviewing: 1,
      offers: 0,
      recent7d: 2,
      scoredCount: 5,
      averageScore: 3.58,
      topScore: 4.4,
    },
    breakdown: [
      { id: "interview", label: "Interview", terminal: false, count: 1, share: 20 },
      { id: "applied", label: "Applied", terminal: false, count: 1, share: 20 },
    ],
    attention: [
      {
        id: "2",
        num: 2,
        company: "Paper Lantern Studio",
        role: "Product Analyst",
        date: "2026-11-06",
        appliedDate: "2026-11-06",
        appliedDateApprox: false,
        score: 4.1,
        scoreText: "4.1/5",
        statusId: "interview",
        statusLabel: "Interview",
        terminal: false,
        reasonCode: "interview" as const,
        reasonLabel: "Interview in progress",
      },
    ],
    activity: [
      {
        key: "ev:2:2026-11-20:3",
        kind: "status_event" as const,
        applicationId: "2",
        num: 2,
        company: "Paper Lantern Studio",
        role: "Product Analyst",
        date: "2026-11-20",
        from: "Applied",
        to: "Interview",
        statusId: "interview",
        terminal: false,
        source: "web",
        note: "Fictional screening",
        ambiguous: false,
      },
    ],
    pulse: samplePulse(),
    flow: {
      total: 2,
      tiers: [{ id: "strong", label: "Strong Fit (4.0+)", count: 2, share: 100 }],
      outcomes: [
        { id: "waiting", label: "Waiting", count: 1, share: 50 },
        { id: "talking", label: "Talking", count: 1, share: 50 },
      ],
      links: [
        { from: "strong", to: "waiting", count: 1 },
        { from: "strong", to: "talking", count: 1 },
      ],
    },
    weekly: {
      weeks: Array.from({ length: 8 }, (_, i) => ({
        from: `2026-11-${String(2 + i * 2).padStart(2, "0")}`,
        to: `2026-11-${String(8 + i * 2).padStart(2, "0")}`,
        applied: i === 7 ? 2 : 0,
        replies: i === 7 ? 1 : 0,
        interviews: i === 7 ? 1 : 0,
      })),
      maxApplied: 2,
      maxSeries: 2,
      hotIndex: 7,
    },
    insights: [
      {
        id: "weekly-pace",
        tone: "violet" as const,
        tag: "Pace",
        title: "2 sent this week, at or above your 4-week average",
        body: "Your previous four weeks averaged 0 applications per week.",
        cta: "Open Applications",
        href: "#applications",
      },
    ],
    board: {
      columns: [
        { id: "evaluated" as const, label: "Evaluated", count: 0, overflowCount: 0, items: [] },
        { id: "applied" as const, label: "Applied", count: 1, overflowCount: 0, items: [] },
        { id: "responded" as const, label: "Responded", count: 0, overflowCount: 0, items: [] },
        {
          id: "interview" as const,
          label: "Interview",
          count: 1,
          overflowCount: 0,
          items: [
            {
              id: "2",
              num: 2,
              company: "Paper Lantern Studio",
              role: "Product Analyst",
              score: 4.1,
              scoreText: "4.1/5",
              date: "2026-11-06",
            },
          ],
        },
        { id: "offer" as const, label: "Offer", count: 0, overflowCount: 0, items: [] },
      ],
      activeCount: 2,
      closedCount: 0,
    },
    nextActions: [
      {
        id: "next-evaluate-3",
        kind: "evaluate" as const,
        title: "Decide on Blue Heron Analytics",
        detail: "Data Engineer",
        badge: "3.8/5",
        tone: "neutral" as const,
        href: "#applications?id=3",
      },
    ],
  };
}

export function samplePulse() {
  const days = Array.from({ length: 14 }, (_, i) => `2026-12-${String(11 + i).padStart(2, "0")}`);
  return {
    today: "2026-12-24",
    generatedAt: "2026-12-24T18:00:00.000Z",
    scan: {
      state: "ok" as const,
      at: "2026-12-24T15:00:00.000Z",
      status: "completed",
      ageHours: 3,
    },
    mail: { state: "idle" as const, at: null, ageHours: null, openActions: 0 },
    ready: { state: "warn" as const, pending: 2, approved: 0, total: 2 },
    interviews: {
      state: "ok" as const,
      upcoming: 1,
      nextSevenDays: 1,
      soon: 0,
      soonToday: 0,
      soonTomorrow: 0,
      followUpsDue: 0,
      followUpsOverdue: 0,
      next: { company: "Paper Lantern Studio", date: "2026-12-29", time: "10:00" },
    },
    leads: { unreadMessages: 0 },
    sparks: {
      days,
      active: [0, 1, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0, 0, 0],
      interviews: days.map(() => 0),
      recent: [0, 1, 0, 0, 2, 0, 1, 0, 1, 0, 0, 0, 0, 0],
      scored: [0, 1, 0, 0, 2, 0, 1, 0, 1, 0, 0, 0, 0, 0],
    },
  };
}

describe("overview-model", () => {
  it("validates well-formed overview responses including num 0 activity and rejects malformed payloads", () => {
    expect(isValidOverviewResponse(sampleOverview())).toBe(true);
    expect(
      isValidOverviewResponse({
        ...sampleOverview(),
        activity: [{ ...sampleOverview().activity[0], num: 0, applicationId: null }],
      }),
    ).toBe(true);
    expect(isValidOverviewResponse(null)).toBe(false);
    expect(isValidOverviewResponse({})).toBe(false);
    expect(isValidOverviewResponse({ ...sampleOverview(), ok: false })).toBe(false);
    expect(isValidOverviewResponse({ ...sampleOverview(), total: -1 })).toBe(false);
    expect(
      isValidOverviewResponse({
        ...sampleOverview(),
        kpis: { ...sampleOverview().kpis, averageScore: Number.NaN },
      }),
    ).toBe(false);
    expect(
      isValidOverviewResponse({
        ...sampleOverview(),
        breakdown: [{ id: "applied", label: "Applied", terminal: false, count: 1, share: 105 }],
      }),
    ).toBe(false);
    expect(
      isValidOverviewResponse({
        ...sampleOverview(),
        attention: [{ ...sampleOverview().attention[0], reasonCode: "unknown_reason" }],
      }),
    ).toBe(false);
    expect(
      isValidOverviewResponse({
        ...sampleOverview(),
        activity: [{ ...sampleOverview().activity[0], kind: "other" }],
      }),
    ).toBe(false);
    expect(
      isValidOverviewResponse({
        ...sampleOverview(),
        activity: [{ ...sampleOverview().activity[0], key: "" }],
      }),
    ).toBe(false);
  });

  it("formats KPI scores and activity transitions cleanly", () => {
    expect(formatKpiScore(4.4)).toBe("4.4/5");
    expect(formatKpiScore(3.58)).toBe("3.6/5");
    expect(formatKpiScore(null)).toBe("None");
    expect(formatKpiScore(Number.NaN)).toBe("None");

    const base = sampleOverview().activity[0];
    if (!base) throw new Error("missing sample activity");
    expect(formatActivityTransition(base)).toBe("Applied -> Interview");
    expect(formatActivityTransition({ ...base, from: "-" })).toBe("Interview");
    expect(formatActivityTransition({ ...base, from: null })).toBe("Interview");
  });

  it("maps attention reasons to semantic tones", () => {
    expect(attentionReasonTone("offer")).toBe("offer");
    expect(attentionReasonTone("interview")).toBe("interview");
    expect(attentionReasonTone("responded")).toBe("interview");
    expect(attentionReasonTone("applied_followup")).toBe("followup");
    expect(attentionReasonTone("evaluated")).toBe("active");
    expect(attentionReasonTone("applied_recent")).toBe("active");
    expect(attentionReasonTone("active")).toBe("active");
  });
});
