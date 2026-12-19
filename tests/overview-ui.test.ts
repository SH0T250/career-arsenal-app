import { describe, expect, it } from "vitest";
import {
  attentionReasonTone,
  formatActivityTransition,
  formatKpiScore,
  isValidOverviewResponse,
} from "../arsenal/public/js/overview-model.js";

function sampleOverview() {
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
