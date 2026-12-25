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
    // The time-sensitive upcoming interview stays in the top 3 ahead of lower-urgency cards.
    expect(insights.some((i) => i.id === "upcoming-interviews")).toBe(true);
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

  it("counts each duplicated tracker row once in Applications per week even when events exist", () => {
    const base = sampleApps()[0]!;
    const dupApps: AnalyticsAppInput[] = [
      { ...base, id: "dup-a", num: 99, duplicateNum: true, effectiveDate: "2026-12-22" },
      { ...base, id: "dup-b", num: 99, duplicateNum: true, effectiveDate: "2026-12-23" },
    ];
    const events: AnalyticsEventInput[] = [
      { num: 99, date: "2026-12-22", toState: "Applied" },
      { num: 99, date: "2026-12-23", toState: "Interview" },
    ];
    const weekly = buildOverviewWeekly(dupApps, events, "2026-12-24");
    // Two rows share #99, so the week shows 2 sent, not 3.
    expect(weekly.weeks[7]?.applied).toBe(2);
    // Replies and interviews for a shared number cannot be matched to one row.
    expect(weekly.weeks[7]?.replies).toBe(0);
    expect(weekly.weeks[7]?.interviews).toBe(0);

    // Rows that share a number without the duplicate flag are treated the same way.
    const unflagged = dupApps.map((app) => ({ ...app, duplicateNum: false }));
    const unflaggedWeekly = buildOverviewWeekly(unflagged, events, "2026-12-24");
    expect(unflaggedWeekly.weeks[7]?.applied).toBe(2);
    expect(unflaggedWeekly.weeks[7]?.interviews).toBe(0);
  });

  it("keeps Speculative roles on the Pipeline board and matches the Active KPI count", () => {
    const base = sampleApps()[0]!;
    const apps: AnalyticsAppInput[] = [
      ...sampleApps(),
      {
        ...base,
        id: "6",
        num: 6,
        company: "Cedar Ridge Health",
        statusId: "speculative",
        terminal: false,
      },
      {
        ...base,
        id: "7",
        num: 7,
        company: "Lumen Freight",
        statusId: "offer",
        terminal: true,
      },
      {
        ...base,
        id: "8",
        num: 8,
        company: "Atlas Field Services",
        statusId: "hired",
        terminal: true,
      },
    ];
    const board = buildOverviewBoard(apps);
    const applied = board.columns.find((c) => c.id === "applied");
    expect(applied?.items.map((item) => item.company)).toContain("Cedar Ridge Health");
    expect(applied?.count).toBe(2);
    const offer = board.columns.find((c) => c.id === "offer");
    // Outstanding offers stay in the Offer column; hired roles are archived as closed.
    expect(offer?.count).toBe(1);
    expect(offer?.items.map((item) => item.company)).toEqual(["Lumen Freight"]);
    // Active = non-terminal roles with a status: #1 applied, #2 interview, #3 evaluated, #6 speculative.
    expect(board.activeCount).toBe(4);
    expect(board.activeCount).toBe(
      apps.filter((app) => app.statusId !== null && !app.terminal).length,
    );
    // Rejected, SKIP, and Hired are archived as closed.
    expect(board.closedCount).toBe(3);

    const flow = buildOverviewFlow(apps);
    // Sent roles: #1, #2, #4, #6 speculative, #7 offer, #8 hired.
    expect(flow.total).toBe(6);
    expect(flow.outcomes.find((o) => o.id === "waiting")?.count).toBe(2);
  });

  it("writes interview dates and times in Next actions and Insights as readable copy", () => {
    const pulse = samplePulse();
    pulse.interviews.soon = 1;
    pulse.interviews.soonToday = 0;
    pulse.interviews.next = { company: "Paper Lantern Studio", date: "2026-12-25", time: "14:00" };
    const actions = buildOverviewNextActions(sampleApps(), pulse, "2026-12-24");
    expect(actions[0]?.detail).toBe("Scheduled Dec 25 at 2:00 PM");

    const morning = samplePulse();
    morning.interviews.soon = 1;
    morning.interviews.next = {
      company: "Paper Lantern Studio",
      date: "2026-12-25",
      time: "09:30",
    };
    expect(buildOverviewNextActions([], morning, "2026-12-24")[0]?.detail).toBe(
      "Scheduled Dec 25 at 9:30 AM",
    );

    const insightPulse = samplePulse();
    insightPulse.interviews.nextSevenDays = 1;
    insightPulse.interviews.next = {
      company: "Paper Lantern Studio",
      date: "2026-12-28",
      time: "14:00",
    };
    insightPulse.ready.pending = 0;
    const apps = sampleApps().filter((app) => app.statusId !== "evaluated");
    const weekly = buildOverviewWeekly(apps, [], "2026-12-24");
    const insights = buildOverviewInsights(
      apps.map((app) => ({ ...app, effectiveDate: "2026-12-23" })),
      weekly,
      insightPulse,
      "2026-12-24",
    );
    const upcoming = insights.find((i) => i.id === "upcoming-interviews");
    expect(upcoming?.body).toBe("Next up: Paper Lantern Studio on Dec 28.");
  });

  it("ignores future-dated sends, replies, and interviews in Applications per week", () => {
    const base = sampleApps()[0]!;
    const apps: AnalyticsAppInput[] = [
      { ...base, id: "f1", num: 21, effectiveDate: "2026-12-26" },
      { ...base, id: "f2", num: 22, effectiveDate: "2026-12-22" },
    ];
    const events: AnalyticsEventInput[] = [
      { num: 22, date: "2026-12-26", toState: "interview" },
      { num: 23, date: "2026-12-27", toState: "applied" },
    ];
    const weekly = buildOverviewWeekly(apps, events, "2026-12-24");
    // Only #22 (applied Dec 22) has happened by Thursday Dec 24.
    expect(weekly.weeks[7]?.applied).toBe(1);
    expect(weekly.weeks[7]?.replies).toBe(0);
    expect(weekly.weeks[7]?.interviews).toBe(0);
    expect(weekly.weeks.reduce((sum, w) => sum + w.applied, 0)).toBe(1);
  });

  it("does not claim no reply was logged when the ledger already has a reply", () => {
    const stale = sampleApps().map((app) =>
      app.statusId === "applied" ? { ...app, effectiveDate: "2026-11-03" } : app,
    );
    const weekly = buildOverviewWeekly(stale, [], "2026-12-24");
    const pulse = samplePulse();
    const withoutReply = buildOverviewInsights(stale, weekly, pulse, "2026-12-24", []);
    expect(withoutReply.some((i) => i.id === "waiting-14d")).toBe(true);
    expect(
      buildOverviewNextActions(stale, pulse, "2026-12-24", []).some(
        (a) => a.id === "next-followup-1",
      ),
    ).toBe(true);

    // Role #1 was moved back to Applied after an earlier reply.
    const events: AnalyticsEventInput[] = [
      { num: 1, date: "2026-11-03", toState: "applied" },
      { num: 1, date: "2026-11-10", toState: "responded" },
    ];
    const withReply = buildOverviewInsights(stale, weekly, pulse, "2026-12-24", events);
    expect(withReply.some((i) => i.id === "waiting-14d")).toBe(false);
    expect(
      buildOverviewNextActions(stale, pulse, "2026-12-24", events).some(
        (a) => a.id === "next-followup-1",
      ),
    ).toBe(false);
  });

  it("counts weekly milestones stored with status aliases such as entrevista", () => {
    const weeklyFor = (alias: boolean) => {
      const dir = mkdtempSync(join(tmpdir(), "arsenal-ov-p2-alias-"));
      dirs.push(dir);
      cpSync(demoDir, dir, { recursive: true });
      const db = openDatabase(MEMORY);
      opened.push(db);
      migrate(db);
      syncApplications(db, { dataRoot: dir, engineDir, env: {} });
      if (alias) {
        // Simulate ledger rows kept as configured aliases, for example from an older index.
        db.prepare(
          "UPDATE main.status_events SET to_state = 'entrevista' WHERE to_state = 'Interview'",
        ).run();
        db.prepare(
          "UPDATE main.status_events SET to_state = 'sent' WHERE to_state = 'Applied'",
        ).run();
      }
      return queryOverview(db, {
        dataRoot: dir,
        now: () => new Date("2026-12-24T12:00:00Z"),
      }).weekly;
    };
    const canonical = weeklyFor(false);
    const aliased = weeklyFor(true);
    // Interviews have no date fallback, so this only passes when aliases resolve.
    expect(canonical.weeks.reduce((sum, w) => sum + w.interviews, 0)).toBeGreaterThan(0);
    expect(aliased.weeks.map((w) => w.interviews)).toEqual(
      canonical.weeks.map((w) => w.interviews),
    );
    expect(aliased.weeks.map((w) => w.replies)).toEqual(canonical.weeks.map((w) => w.replies));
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

  it("keeps an upcoming interview in the top 3 insights ahead of the pace card", () => {
    const apps = sampleApps();
    const weekly = buildOverviewWeekly(apps, [], "2026-12-24");
    const pulse = samplePulse();
    pulse.interviews.nextSevenDays = 1;
    const insights = buildOverviewInsights(apps, weekly, pulse, "2026-12-24");
    const ids = insights.map((i) => i.id);
    expect(ids).toHaveLength(3);
    expect(ids).toContain("upcoming-interviews");
    expect(ids.indexOf("upcoming-interviews")).toBeLessThan(
      ids.includes("weekly-pace") ? ids.indexOf("weekly-pace") : 3,
    );
  });

  it("compares completed weeks for pace while the current week is partial", () => {
    const base = sampleApps()[0]!;
    const apps: AnalyticsAppInput[] = [
      { ...base, id: "p1", num: 31, effectiveDate: "2026-12-15" },
      { ...base, id: "p2", num: 32, effectiveDate: "2026-12-16" },
      { ...base, id: "p3", num: 33, effectiveDate: "2026-12-23" },
    ];
    const pulse = samplePulse();
    pulse.interviews.nextSevenDays = 0;
    pulse.ready.pending = 0;
    // Thursday Dec 24: the current week (Dec 21) is partial, so last week is used.
    const weekday = buildOverviewInsights(
      apps,
      buildOverviewWeekly(apps, [], "2026-12-24"),
      pulse,
      "2026-12-24",
    );
    const partial = weekday.find((i) => i.id === "weekly-pace");
    expect(partial?.title).toBe("2 sent last week, at or above your 4-week average");
    expect(partial?.body).toContain("This week is still in progress, with 1 sent so far.");
    // Sunday Dec 27: the current week is complete and is compared directly.
    const sunday = buildOverviewInsights(
      apps,
      buildOverviewWeekly(apps, [], "2026-12-27"),
      pulse,
      "2026-12-27",
    );
    const complete = sunday.find((i) => i.id === "weekly-pace");
    expect(complete?.title).toContain("sent this week");
    expect(complete?.body).not.toContain("still in progress");
  });

  it("sorts stale follow-ups oldest applied first, then by higher score", () => {
    const base = sampleApps()[0]!;
    const apps: AnalyticsAppInput[] = [
      {
        ...base,
        id: "s1",
        num: 41,
        company: "Newer High",
        statusId: "applied",
        effectiveDate: "2026-12-05",
        score: 4.9,
      },
      {
        ...base,
        id: "s2",
        num: 42,
        company: "Oldest Low",
        statusId: "applied",
        effectiveDate: "2026-11-20",
        score: 3.0,
      },
      {
        ...base,
        id: "s3",
        num: 43,
        company: "Oldest High",
        statusId: "applied",
        effectiveDate: "2026-11-20",
        score: 4.5,
      },
    ];
    const pulse = samplePulse();
    pulse.interviews.soon = 0;
    const actions = buildOverviewNextActions(apps, pulse, "2026-12-24", []);
    const followUps = actions.filter((a) => a.id.startsWith("next-followup-")).map((a) => a.id);
    expect(followUps).toEqual(["next-followup-s3", "next-followup-s2"]);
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
