import { describe, expect, it } from "vitest";
import {
  clampDrawerWidth,
  DRAWER_WIDTH,
  formatEditTimestamp,
  isValidEditStateResponse,
  resolveWarroomLayout,
  snapDrawerWidth,
  validateIsoDate,
  validatePanelTitle,
  validateToolNote,
} from "../arsenal/public/js/edit-model.js";

describe("edit-model pure helpers", () => {
  it("clamps and snaps drawer width to 20px steps", () => {
    expect(clampDrawerWidth(100, 1440)).toBe(DRAWER_WIDTH.min);
    expect(clampDrawerWidth(2000, 1440)).toBe(DRAWER_WIDTH.max);
    expect(clampDrawerWidth("bad", 1440)).toBe(DRAWER_WIDTH.def);
    expect(snapDrawerWidth(453, 1440)).toBe(460);
    expect(snapDrawerWidth(447, 1440)).toBe(440);
    expect(snapDrawerWidth(800, 500)).toBe(420);
    // Viewport caps that are not on a 20 px step floor to a supported step.
    expect(snapDrawerWidth(960, 1000)).toBe(560);
    // Desktop widths leave at least 320 px of page beside the rail and drawer.
    for (const vw of [1000, 1100, 1280, 1440]) {
      expect(vw - 84 - 28 - snapDrawerWidth(960, vw)).toBeGreaterThanOrEqual(320);
    }
    expect(snapDrawerWidth(960, 1100) % 20).toBe(0);
  });

  it("resolves War Room layout safely from corrupt input", () => {
    const resolved = resolveWarroomLayout(null);
    expect(resolved.attention.defaultTitle).toBe("Needs Attention");
    expect(resolved.attention.hidden).toBe(false);
    expect(resolved.breakdown.order).toBe(0);
    expect(resolved.activity.order).toBe(1);
  });

  it("validates panel titles, tool notes, and ISO dates", () => {
    expect(validatePanelTitle("Priority items")).toEqual({ ok: true, value: "Priority items" });
    expect(validatePanelTitle("<script>").ok).toBe(false);
    expect(validatePanelTitle("a".repeat(61)).ok).toBe(false);

    expect(validateToolNote("Checked locally")).toEqual({ ok: true, value: "Checked locally" });
    expect(validateToolNote("a".repeat(201)).ok).toBe(false);

    expect(validateIsoDate("")).toEqual({ ok: true, value: null });
    expect(validateIsoDate("2026-12-25")).toEqual({ ok: true, value: "2026-12-25" });
    expect(validateIsoDate("2026-02-29").ok).toBe(false);
    expect(validateIsoDate("12/25/2026").ok).toBe(false);
  });

  it("validates EditStateResponse payloads and formats timestamps", () => {
    expect(
      isValidEditStateResponse({
        ok: true,
        layout: { version: 1, panels: {} },
        followups: {},
        history: [],
      }),
    ).toBe(true);
    expect(isValidEditStateResponse({ ok: false })).toBe(false);
    expect(formatEditTimestamp("2026-12-24T12:30:00Z")).toMatch(/Dec/);
    expect(formatEditTimestamp("not-a-date")).toBe("");
  });
});
