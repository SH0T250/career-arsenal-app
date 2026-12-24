import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildAlertChips,
  buildStatusLights,
  buildWelcomeLine,
  formatAge,
  formatClock,
  isValidOverviewPulse,
  isValidOverviewResponse,
  relativeDay,
  sparklineBars,
  sparklineSummary,
} from "../arsenal/public/js/overview-model.js";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { samplePulse } from "./overview-ui.test.ts";

const repoRoot = repoRootFromImport(import.meta.url);

type Pulse = ReturnType<typeof samplePulse>;

function pulse(patch: Partial<Record<keyof Pulse, unknown>> = {}): Pulse {
  return { ...samplePulse(), ...patch } as Pulse;
}

describe("overview pulse validation", () => {
  it("accepts a well-formed pulse and rejects malformed ones", () => {
    expect(isValidOverviewPulse(samplePulse())).toBe(true);
    expect(isValidOverviewPulse(null)).toBe(false);
    expect(isValidOverviewPulse({ ...samplePulse(), today: "Dec 24" })).toBe(false);
    expect(
      isValidOverviewPulse({ ...samplePulse(), scan: { ...samplePulse().scan, state: "broken" } }),
    ).toBe(false);
    expect(
      isValidOverviewPulse({
        ...samplePulse(),
        sparks: { ...samplePulse().sparks, active: [1, 2] },
      }),
    ).toBe(false);
    expect(
      isValidOverviewPulse({
        ...samplePulse(),
        sparks: { ...samplePulse().sparks, recent: Array(14).fill(-1) },
      }),
    ).toBe(false);
    const { pulse: _drop, ...withoutPulse } = {
      ok: true,
      trackerFound: true,
      syncedAt: null,
      issues: 0,
      total: 0,
      kpis: {},
      breakdown: [],
      attention: [],
      activity: [],
      pulse: samplePulse(),
    };
    void _drop;
    expect(isValidOverviewResponse(withoutPulse)).toBe(false);
  });
});

describe("welcome reminder line", () => {
  it("summarizes interviews, ready packets, and overdue follow-ups", () => {
    const p = pulse({
      interviews: {
        ...samplePulse().interviews,
        soon: 2,
        soonToday: 1,
        soonTomorrow: 1,
        followUpsOverdue: 1,
        next: { company: "Northwind Labs", date: "2026-12-24", time: "14:00" },
      },
    });
    expect(buildWelcomeLine(p)).toBe(
      "2 interviews in the next 2 days, next Northwind Labs today at 2:00 PM. 2 packets waiting in Ready to Send. 1 interview follow-up overdue.",
    );
  });

  it("uses singular forms and the next 7 days when nothing is sooner", () => {
    expect(buildWelcomeLine(pulse())).toBe(
      "1 interview in the next 7 days. 2 packets waiting in Ready to Send.",
    );
  });

  it("stays calm when nothing is scheduled or waiting", () => {
    const p = pulse({
      ready: { state: "idle", pending: 0, approved: 0, total: 0 },
      interviews: {
        ...samplePulse().interviews,
        state: "idle",
        upcoming: 0,
        nextSevenDays: 0,
        next: null,
      },
    });
    expect(buildWelcomeLine(p)).toBe(
      "No interviews in the next 7 days. Nothing is waiting on you right now.",
    );
  });

  it("never includes a personal name", () => {
    expect(buildWelcomeLine(pulse())).not.toMatch(/Austin/i);
  });
});

describe("system status lights", () => {
  it("builds four lights that link to the page that resolves each one", () => {
    const lights = buildStatusLights(pulse());
    expect(lights.map((l) => [l.label, l.href])).toEqual([
      ["Daily Scan", "#scans"],
      ["Email Sweep", "#mail"],
      ["Ready to Send", "#ready"],
      ["Interviews", "#interviews"],
    ]);
    expect(lights[0]?.detail).toBe("3 hr ago");
    expect(lights[1]?.detail).toBe("No sweep logged yet");
    expect(lights[1]?.stateLabel).toBe("Not run yet");
    expect(lights[2]?.detail).toBe("2 packets waiting");
    expect(lights[3]?.detail).toBe("Next on Dec 29");
  });

  it("describes stale, failed, and empty states in plain English", () => {
    const lights = buildStatusLights(
      pulse({
        scan: { state: "warn", at: "2026-12-24T09:00:00.000Z", status: "failed", ageHours: 3 },
        mail: { state: "stale", at: "2026-12-10", ageHours: 340, openActions: 2 },
        ready: { state: "idle", pending: 0, approved: 0, total: 0 },
        interviews: {
          ...samplePulse().interviews,
          followUpsOverdue: 2,
        },
      }),
    );
    expect(lights[0]?.detail).toBe("Last run did not finish, 3 hr ago");
    expect(lights[0]?.stateLabel).toBe("Did not finish");
    expect(lights[1]?.detail).toBe("14 days ago, 2 open actions");
    expect(lights[2]?.detail).toBe("No packets yet");
    expect(lights[3]?.detail).toBe("2 follow-ups overdue");
  });

  it("formats ages, days, and clocks", () => {
    expect(formatAge(0.01)).toBe("Just now");
    expect(formatAge(0.5)).toBe("30 min ago");
    expect(formatAge(5.4)).toBe("5 hr ago");
    expect(formatAge(72)).toBe("3 days ago");
    expect(formatAge(null)).toBe("");
    expect(relativeDay("2026-12-24", "2026-12-25")).toBe("tomorrow");
    expect(relativeDay("2026-12-24", "2026-12-28")).toBe("on Dec 28");
    expect(formatClock("00:30")).toBe("12:30 AM");
    expect(formatClock("13:05")).toBe("1:05 PM");
    expect(formatClock(null)).toBe("");
  });
});

describe("needs you now chips", () => {
  it("returns no chips when nothing needs action", () => {
    expect(
      buildAlertChips(
        pulse({
          ready: { state: "ok", pending: 0, approved: 1, total: 1 },
        }),
      ),
    ).toEqual([]);
  });

  it("orders urgent interview items first and links each chip to its page", () => {
    const chips = buildAlertChips(
      pulse({
        interviews: {
          ...samplePulse().interviews,
          soon: 1,
          soonTomorrow: 1,
          followUpsOverdue: 2,
        },
        mail: { state: "stale", at: "2026-12-01", ageHours: 560, openActions: 1 },
        scan: {
          state: "stale",
          at: "2026-12-02T15:00:00.000Z",
          status: "completed",
          ageHours: 500,
        },
        leads: { newCount: 3, unreadMessages: 1 },
      }),
    );
    expect(chips.map((c) => c.label)).toEqual([
      "1 interview tomorrow",
      "2 follow-ups overdue",
      "2 packets ready to send",
      "1 email action open",
      "1 unread message",
      "Daily scan is out of date",
      "Email sweep is out of date",
    ]);
    expect(chips.map((c) => c.href)).toEqual([
      "#interviews",
      "#interviews",
      "#ready",
      "#mail",
      "#leads",
      "#scans",
      "#mail",
    ]);
  });
});

describe("sparkline geometry", () => {
  it("scales bars to the series maximum inside a fixed viewBox", () => {
    const geo = sparklineBars([0, 1, 2, 4]);
    expect(geo.flat).toBe(false);
    expect(geo.max).toBe(4);
    expect(geo.bars[3]?.height).toBe(24);
    expect(geo.bars[0]?.height).toBe(2);
    for (const bar of geo.bars) {
      expect(bar.y + bar.height).toBe(24);
      expect(bar.x + bar.width).toBeLessThanOrEqual(geo.width + 0.01);
    }
  });

  it("draws a flat baseline for empty, zero, and single-point-free series", () => {
    const zero = sparklineBars(Array(14).fill(0));
    expect(zero.flat).toBe(true);
    expect(zero.bars.every((b) => b.height === 2)).toBe(true);
    const single = sparklineBars([0, 0, 0, 3, 0]);
    expect(single.bars[3]?.height).toBe(24);
    expect(single.bars[0]?.height).toBe(2);
    expect(sparklineBars([]).bars).toHaveLength(14);
  });

  it("summarizes series for screen readers", () => {
    expect(sparklineSummary("Roles by date", [0, 0], "in the last 14 days")).toBe(
      "Roles by date: none in the last 14 days.",
    );
    expect(sparklineSummary("Roles by date", [1, 3, 0], "in the last 14 days")).toBe(
      "Roles by date: 4 in the last 14 days, busiest day 3.",
    );
  });
});

describe("overview Part 1 static CSP rules", () => {
  it("builds sparklines with SVG elements and never sets styles or HTML", () => {
    const js = readFileSync(resolve(repoRoot, "arsenal/public/js/pages/overview.js"), "utf8");
    expect(js).toContain("createElementNS");
    expect(js).not.toMatch(/\.style\b/);
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
    expect(js).not.toMatch(/setAttribute\(\s*["']style["']/);
  });

  it("uses a short search placeholder that cannot clip mid-word", () => {
    const html = readFileSync(resolve(repoRoot, "arsenal/public/index.html"), "utf8");
    expect(html).toContain('placeholder="Search"');
  });

  it("uses tabular Outfit numerals on the new Overview elements", () => {
    const css = readFileSync(resolve(repoRoot, "arsenal/public/css/overview.css"), "utf8");
    for (const selector of [".ov-reminder", ".ov-light-detail", ".ov-chip"]) {
      const block = css.slice(css.indexOf(selector + " {"));
      expect(block.slice(0, block.indexOf("}"))).toContain("font-variant-numeric: tabular-nums");
    }
  });
});
