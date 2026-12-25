import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildOverviewBoard,
  buildOverviewFlow,
  buildOverviewInsights,
  buildOverviewNextActions,
  buildOverviewWeekly,
  type AnalyticsAppInput,
  type AnalyticsEventInput,
} from "../arsenal/src/overview/analytics.ts";
import { overviewResponseSchema, queryOverview } from "../arsenal/src/applications/overview.ts";
import { createActionQueueItem, listActionQueue } from "../arsenal/src/action-queue/store.ts";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { closeDatabase, MEMORY, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import {
  computeFlowLayout,
  formatUsd,
  formatWeekRange,
  isValidOverviewResponse,
  mergeNextActions,
  summarizeCareerCosts,
  summarizeMasterResume,
  summarizeToolsForOverview,
  weeklyScaleStep,
} from "../arsenal/public/js/overview-model.js";
import { sampleOverview, samplePulse } from "./overview-ui.test.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = resolve(repoRoot, "engine");
const demoDir = resolve(repoRoot, "demo");

const opened: Database[] = [];
const dirs: string[] = [];

afterEach(() => {
  while (opened.length > 0) {
    const db = opened.pop();
    if (db) closeDatabase(db);
  }
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function sampleApps(): AnalyticsAppInput[] {
  return [
    {
      id: "1",
      num: 1,
      company: "Northwind Labs",
      role: "Platform Engineer",
      date: "2026-11-03",
      effectiveDate: "2026-11-03",
      score: 4.4,
      scoreText: "4.4/5",
      statusId: "applied",
      terminal: false,
    },
    {
      id: "2",
      num: 2,
      company: "Paper Lantern Studio",
      role: "Product Analyst",
      date: "2026-11-06",
      effectiveDate: "2026-11-06",
      score: 4.1,
      scoreText: "4.1/5",
      statusId: "interview",
      terminal: false,
    },
    {
      id: "3",
      num: 3,
      company: "Blue Heron Analytics",
      role: "Data Engineer",
      date: "2026-11-10",
      effectiveDate: "2026-11-10",
      score: 4.2,
      scoreText: "4.2/5",
      statusId: "evaluated",
      terminal: false,
    },
    {
      id: "4",
      num: 4,
      company: "Kindling Robotics",
      role: "Field Support Engineer",
      date: "2026-11-18",
      effectiveDate: "2026-11-18",
      score: 3.2,
      scoreText: "3.2/5",
      statusId: "rejected",
      terminal: true,
    },
    {
      id: "5",
      num: 5,
      company: "Harborlight Mutual",
      role: "Program Coordinator",
      date: "2026-12-01",
      effectiveDate: "2026-12-01",
      score: 2.4,
      scoreText: "2.4/5",
      statusId: "skip",
      terminal: true,
    },
  ];
}

describe("Overview parity Part 2 analytics", () => {
  it("builds OV5 Pipeline flow from score tiers to outcomes and excludes unsent roles", () => {
    const flow = buildOverviewFlow(sampleApps());
    // Apps 1 (applied), 2 (interview), 4 (rejected) were sent; 3 (evaluated) and 5 (skip) were not.
    expect(flow.total).toBe(3);
    expect(flow.tiers.map((t) => [t.id, t.count])).toEqual([
      ["strong", 2],
      ["good", 1],
    ]);
    expect(flow.outcomes.map((o) => [o.id, o.count])).toEqual([
      ["waiting", 1],
      ["talking", 1],
      ["closed", 1],
    ]);
    expect(flow.links).toEqual([
      { from: "strong", to: "waiting", count: 1 },
      { from: "strong", to: "talking", count: 1 },
      { from: "good", to: "closed", count: 1 },
    ]);
  });

  it("builds OV6 Applications per week over 8 Monday-to-Sunday weeks with deduped milestones", () => {
    const events: AnalyticsEventInput[] = [
      { num: 1, date: "2026-11-03", toState: "Applied" },
      { num: 1, date: "2026-11-04", toState: "Applied" }, // duplicate should not double count
      { num: 2, date: "2026-11-06", toState: "Applied" },
      { num: 2, date: "2026-11-20", toState: "Interview" },
      { num: 4, date: "2026-11-18", toState: "Rejected" },
    ];
    const weekly = buildOverviewWeekly(sampleApps(), events, "2026-12-24");
    expect(weekly.weeks).toHaveLength(8);
    expect(weekly.weeks[0]?.from).toBe("2026-11-02");
    expect(weekly.weeks[7]?.from).toBe("2026-12-21");
    // Week of Nov 2 has apps #1 and #2 applied
    expect(weekly.weeks[0]?.applied).toBe(2);
    // Week of Nov 16 has app #4 fallback applied + reply (Rejected) + app #2 reply & interview
    expect(weekly.weeks[2]?.replies).toBe(2);
    expect(weekly.weeks[2]?.interviews).toBe(1);
    expect(weekly.hotIndex).toBe(0);
  });

  it("builds OV7 Insights capped at 3 cards from real pipeline signals", () => {
    const apps = sampleApps();
    const weekly = buildOverviewWeekly(apps, [], "2026-12-24");
    const pulse = samplePulse();
    const insights = buildOverviewInsights(apps, weekly, pulse, "2026-12-24");
    expect(insights.length).toBeGreaterThan(0);
    expect(insights.length).toBeLessThanOrEqual(3);
    expect(insights.some((i) => i.id === "waiting-14d")).toBe(true);
    expect(insights.some((i) => i.id === "high-score-evaluated")).toBe(true);
    for (const card of insights) {
      expect(card.href.startsWith("#")).toBe(true);
    }
  });

  it("builds OV11 Pipeline board with 5 active stages and closed summary", () => {
    const board = buildOverviewBoard(sampleApps());
    expect(board.columns.map((c) => c.id)).toEqual([
      "evaluated",
      "applied",
      "responded",
      "interview",
      "offer",
    ]);
    expect(board.activeCount).toBe(3);
    expect(board.closedCount).toBe(2);
    expect(board.columns.find((c) => c.id === "interview")?.items[0]?.company).toBe(
      "Paper Lantern Studio",
    );
  });

  it("builds OV12 Next actions prioritizing urgent interviews, follow-ups, and high fits", () => {
    const pulse = samplePulse();
    pulse.interviews.soon = 1;
    pulse.interviews.soonToday = 1;
    pulse.interviews.next = { company: "Paper Lantern Studio", date: "2026-12-24", time: "10:00" };
    pulse.ready.pending = 2;
    const actions = buildOverviewNextActions(sampleApps(), pulse, "2026-12-24");
    expect(actions[0]?.kind).toBe("interview");
    expect(actions.some((a) => a.kind === "ready")).toBe(true);
    expect(actions.some((a) => a.kind === "followup")).toBe(true);
    const appLink = actions.find((a) => a.kind === "evaluate")?.href ?? "";
    expect(appLink).toMatch(/^#applications\//);

    // Overdue-only follow-ups (followUpsDue === 0, followUpsOverdue > 0) must still appear
    const overduePulse = samplePulse();
    overduePulse.interviews.followUpsDue = 0;
    overduePulse.interviews.followUpsOverdue = 2;
    const overdueActions = buildOverviewNextActions([], overduePulse, "2026-12-24");
    expect(overdueActions[0]?.title).toBe("Send 2 interview follow-ups");
    expect(overdueActions[0]?.badge).toBe("Overdue");

    // Duplicate tracker numbers should not collapse in weekly fallback
    const dupApps: AnalyticsAppInput[] = [
      {
        ...sampleApps()[0]!,
        id: "dup-a",
        num: 99,
        duplicateNum: true,
        effectiveDate: "2026-12-22",
      },
      {
        ...sampleApps()[0]!,
        id: "dup-b",
        num: 99,
        duplicateNum: true,
        effectiveDate: "2026-12-23",
      },
    ];
    const dupWeekly = buildOverviewWeekly(dupApps, [], "2026-12-24");
    expect(dupWeekly.weeks[7]?.applied).toBe(2);
  });

  it("returns valid strict Zod Part 2 fields from queryOverview on the demo workspace", () => {
    const dir = mkdtempSync(join(tmpdir(), "arsenal-ov-p2-"));
    dirs.push(dir);
    cpSync(demoDir, dir, { recursive: true });
    const db = openDatabase(MEMORY);
    opened.push(db);
    migrate(db);
    syncApplications(db, { dataRoot: dir, engineDir, env: {} });

    const payload = queryOverview(db, {
      dataRoot: dir,
      now: () => new Date("2026-12-24T12:00:00Z"),
    });
    expect(() => overviewResponseSchema.parse(payload)).not.toThrow();
    expect(isValidOverviewResponse(payload)).toBe(true);
    expect(payload.flow.total).toBe(3);
    expect(payload.weekly.weeks).toHaveLength(8);
    expect(payload.board.columns).toHaveLength(5);
  });
});

describe("Overview parity Part 2 browser model helpers", () => {
  it("computes SVG flow layout without NaN or negative dimensions", () => {
    const flow = buildOverviewFlow(sampleApps());
    const layout = computeFlowLayout(flow, 220, 10, 32);
    expect(layout.leftNodes).toHaveLength(2);
    expect(layout.rightNodes).toHaveLength(3);
    expect(layout.ribbons).toHaveLength(3);
    for (const r of layout.ribbons) {
      expect(r.d).toContain("M");
      expect(r.d).not.toContain("NaN");
    }
  });

  it("formats weekly ranges, scale steps, and USD amounts cleanly", () => {
    expect(weeklyScaleStep(3)).toBe(1);
    expect(weeklyScaleStep(18)).toBe(5);
    expect(formatWeekRange("2026-12-14", "2026-12-20")).toBe("Dec 14 to 20");
    expect(formatWeekRange("2026-11-30", "2026-12-06")).toBe("Nov 30 to Dec 6");
    expect(formatUsd(29.5)).toBe("$29.50");
  });

  it("summarizes OV8 Monthly costs, OV9 Master resume, OV10 Tools, and OV12 merged next actions", () => {
    const costs = summarizeCareerCosts({
      careerCosts: {
        updated: "2026-12-20",
        monthlyTotal: 49,
        annualMonthly: 10,
        monthlyEquivalent: 59,
        soonest: { service: "Job Board Pro", nextCharge: "2026-12-28" },
        items: [
          {
            id: "c1",
            service: "Job Board Pro",
            plan: "Monthly",
            cycle: "monthly",
            amount: 49,
            nextCharge: "2026-12-28",
            soonest: true,
          },
        ],
      },
    });
    expect(costs.available).toBe(true);
    expect(costs.monthlyEquivalent).toBe(59);
    expect(costs.subtitle).toContain("Job Board Pro");

    const resume = summarizeMasterResume({
      cv: {
        present: true,
        readable: true,
        sectionCount: 3,
        wordCount: 420,
        updatedAt: "2026-12-19",
        headings: [{ text: "Experience" }, { text: "Certifications" }],
        blocks: [
          { type: "heading", level: 2, text: "Certifications" },
          { type: "list", ordered: false, items: ["AWS Solutions Architect", "PMP"] },
        ],
      },
    });
    expect(resume.present).toBe(true);
    expect(resume.certCount).toBe(2);

    const tools = summarizeToolsForOverview({
      updated: "2026-12-24T12:00:00Z",
      nextRefreshMinutes: 30,
      running: false,
      counts: { green: 2, yellow: 1, red: 0, gray: 0 },
      tools: [
        {
          id: "node",
          name: "Node.js",
          purpose: "Runtime",
          status: "green",
          reason: "OK",
          checked: null,
          hidden: false,
          note: "",
        },
        {
          id: "hidden",
          name: "Hidden",
          purpose: "Hidden",
          status: "gray",
          reason: "",
          checked: null,
          hidden: true,
          note: "",
        },
      ],
    });
    expect(tools.visibleTools).toHaveLength(1);
    expect(tools.counts.green).toBe(2);

    const aqDb = openDatabase(MEMORY);
    opened.push(aqDb);
    migrate(aqDb);
    createActionQueueItem(aqDb, {
      title: "Send thank-you note",
      detail: "After screening call",
      addedDate: "2026-12-24",
      by: "user",
      link: "#interviews",
      autoRule: "",
    });
    const realAq = listActionQueue(aqDb);
    const merged = mergeNextActions(realAq, sampleOverview().nextActions);
    expect(merged[0]?.title).toBe("Send thank-you note");
    expect(merged[0]?.tone).toBe("accent");
    expect(merged[0]?.href).toBe("#interviews");
    expect(merged[0]?.badge).toBe("Added Dec 24");
    expect(merged[1]?.title).toBe("Decide on Blue Heron Analytics");

    const unreadableCv = summarizeMasterResume({
      documents: {
        cv: {
          present: true,
          readable: false,
          error: "Permission denied reading cv.md",
          sectionCount: 0,
          wordCount: 0,
          updatedAt: null,
          headings: [],
          blocks: [],
        },
      },
    });
    expect(unreadableCv.present).toBe(true);
    expect(unreadableCv.readable).toBe(false);
    expect(unreadableCv.readError).toBe("Permission denied reading cv.md");
  });

  it("rejects malformed Part 2 payloads in isValidOverviewResponse", () => {
    const valid = sampleOverview();
    expect(isValidOverviewResponse(valid)).toBe(true);
    expect(isValidOverviewResponse({ ...valid, flow: null })).toBe(false);
    expect(isValidOverviewResponse({ ...valid, weekly: { ...valid.weekly, weeks: [] } })).toBe(
      false,
    );
    expect(isValidOverviewResponse({ ...valid, board: { ...valid.board, columns: [] } })).toBe(
      false,
    );
  });
});
