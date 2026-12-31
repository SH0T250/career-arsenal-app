import { describe, expect, it } from "vitest";
import {
  EEO_GUIDE_ITEMS,
  EEO_HOW_ITEMS,
  computeAnswerCounts,
  filterLearnedQuestions,
  formatSeenWhere,
  formatShortDate,
} from "../arsenal/public/js/answers-model.js";

describe("answers browser model", () => {
  it("formats bare YYYY-MM-DD and ISO dates without crashing", () => {
    expect(formatShortDate("2026-11-03")).toBe("Nov 3");
    expect(formatShortDate("2026-11-03T18:00:00.000Z")).toMatch(/Nov/);
    expect(formatShortDate("")).toBe("");
    expect(formatShortDate("not-a-date")).toBe("");
  });

  it("summarizes up to 3 seen-where occurrences", () => {
    expect(
      formatSeenWhere([
        { row: 12, company: "Northwind Labs", date: "2026-11-03" },
        { row: null, company: "Beacon Health", date: "2026-11-04" },
        { row: 9, company: null, date: "2026-11-05" },
        { row: 15, company: "Ignored Fourth", date: "2026-11-06" },
      ]),
    ).toBe("Northwind Labs #12, Beacon Health, #9");
    expect(formatSeenWhere([])).toBe("");
  });

  it("filters learned questions and computes KPI counts", () => {
    const learned = [
      {
        key: "q:sql",
        topic: null,
        question: "Years of SQL?",
        wordings: ["Years of SQL?"],
        answers: [{ answer: "6", count: 1 }],
        blank: 0,
        count: 1,
        seen: [],
        covered: false,
        mixed: false,
      },
      {
        key: "topic:sponsorship",
        topic: "sponsorship",
        question: "Visa sponsorship",
        wordings: ["Visa sponsorship"],
        answers: [{ answer: "No", count: 2 }],
        blank: 0,
        count: 2,
        seen: [],
        covered: true,
        mixed: false,
      },
    ];

    expect(filterLearnedQuestions(learned, "open")).toHaveLength(1);
    expect(filterLearnedQuestions(learned, "all")).toHaveLength(2);

    const counts = computeAnswerCounts({
      rules: { can: [], ask: [], never: [] },
      standing: [
        { topic: "veteran", question: "Veteran", answer: "Prefer not to answer", eeo: true },
      ],
      saved: [],
      needed: [
        {
          id: "a1",
          question: "Q1",
          topic: null,
          answer: "",
          status: "needed",
          source: "agent",
          where: [],
          at: "2026-11-03T00:00:00.000Z",
        },
      ],
      review: [],
      learned,
    });
    expect(counts).toEqual({
      openCount: 1,
      savedCount: 0,
      standingCount: 1,
      learnedCount: 2,
      learnedOpenCount: 1,
    });
  });

  it("provides the complete 6-card EEO guide and how-to list", () => {
    expect(EEO_GUIDE_ITEMS).toHaveLength(6);
    expect(EEO_HOW_ITEMS).toHaveLength(4);
  });
});
