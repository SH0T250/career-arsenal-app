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
  sparklineLine,
  sparklineSummary,
} from "../arsenal/public/js/overview-model.js";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { sampleOverview, samplePulse } from "./overview-ui.test.ts";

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
    const full = sampleOverview();
    expect(isValidOverviewResponse(full)).toBe(true);
    const { pulse: _drop, ...withoutPulse } = full;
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
    expect(lights[3]?.detail).toBe("Next interview on Dec 29");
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
    expect(lights[1]?.detail).toBe("Out of date, 14 days ago, 2 open actions");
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
    expect(formatClock("13:99")).toBe("");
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
        leads: { unreadMessages: 1 },
      }),
    );
    expect(chips.map((c) => c.label)).toEqual([
      "1 interview tomorrow",
      "2 follow-ups overdue",
      "2 packets waiting for review",
      "1 email action open",
      "1 unread message",
      "Daily Scan is out of date",
      "Email Sweep is out of date",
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

describe("overview round 3 labels", () => {
  it("labels an approved packet that needs a cover letter", () => {
    const p = pulse({ ready: { state: "warn", pending: 0, approved: 1, total: 1 } });
    const ready = buildStatusLights(p).find((light) => light.key === "ready");
    expect(ready?.detail).toBe("Needs a cover letter");
    expect(buildAlertChips(p).map((chip) => chip.label)).toContain(
      "Ready to Send needs a cover letter",
    );
  });

  it("asks the user to check Ready to Send when packets cannot be read", () => {
    const p = pulse({ ready: { state: "stale", pending: 0, approved: 0, total: 0 } });
    const ready = buildStatusLights(p).find((light) => light.key === "ready");
    expect(ready?.detail).toBe("Could not read packets");
    expect(ready?.stateLabel).toBe("Check");
    expect(buildAlertChips(p).map((chip) => chip.label)).toContain("Check Ready to Send");
  });

  it("labels a follow-up due today for screen readers", () => {
    const p = pulse({
      interviews: {
        ...samplePulse().interviews,
        state: "warn",
        followUpsDue: 1,
        followUpsOverdue: 0,
        soon: 0,
      },
    });
    const interviews = buildStatusLights(p).find((light) => light.key === "interviews");
    expect(interviews?.stateLabel).toBe("Follow-up due today");
  });

  it("asks the user to check a scan time that is in the future or invalid", () => {
    const p = pulse({
      scan: { state: "warn", at: "invalid", status: "invalid", ageHours: null },
    });
    expect(buildAlertChips(p).map((chip) => chip.label)).toContain("Check the Daily Scan time");
    expect(buildStatusLights(p).find((light) => light.key === "scan")?.detail).toBe(
      "Check the scan time",
    );
  });
});

describe("line sparkline geometry", () => {
  it("spaces long series evenly across the fixed viewBox", () => {
    for (const n of [8, 14, 30, 90]) {
      const series = Array.from({ length: n }, (_, i) => (i * 7) % 5);
      const geo = sparklineLine(series);
      expect(geo.points).toHaveLength(n);
      expect(geo.points[0]?.x).toBe(3);
      expect(geo.points[n - 1]?.x).toBe(81);
      const gaps = geo.points.slice(1).map((p, i) => p.x - (geo.points[i]?.x ?? 0));
      for (const gap of gaps) expect(gap).toBeGreaterThan(0);
      expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThan(0.02);
      for (const p of geo.points) {
        expect(p.y).toBeGreaterThanOrEqual(3);
        expect(p.y).toBeLessThanOrEqual(21);
      }
      expect(geo.line.split(" ")).toHaveLength(n);
    }
  });

  it("puts the peak at the top and zero on the baseline", () => {
    const geo = sparklineLine([0, 2, 4]);
    expect(geo.max).toBe(4);
    expect(geo.points[2]?.y).toBe(3);
    expect(geo.points[0]?.y).toBe(21);
    expect(geo.last).toEqual({ x: 81, y: 3 });
    expect(geo.area.startsWith("3,24 ")).toBe(true);
  });

  it("draws flat and empty series as a quiet baseline", () => {
    const zero = sparklineLine(Array(14).fill(0));
    expect(zero.flat).toBe(true);
    expect(zero.points.every((p) => p.y === 21)).toBe(true);
    expect(sparklineLine([]).points).toHaveLength(14);
    const single = sparklineLine([3]);
    expect(single.points[0]?.x).toBe(42);
    expect(single.area).toBe("");
  });
});
