import { describe, expect, it } from "vitest";
import {
  approveAllButtonState,
  formatCountsSummary,
  formatIsoDate,
  formatMoney,
  formatUndoResult,
  nextDecisionValue,
} from "../arsenal/public/js/ready-model.js";

describe("ready-model pure helpers", () => {
  it("formats money and ISO dates cleanly", () => {
    expect(formatMoney(19.5)).toBe("19.50");
    expect(formatMoney(0)).toBe("0.00");
    expect(formatMoney(Number.NaN)).toBe("0.00");
    expect(formatIsoDate("2026-12-15")).toBe("Dec 15, 2026");
    expect(formatIsoDate("bad-date")).toBe("bad-date");
  });

  it("formats counts summary and decision toggles", () => {
    expect(formatCountsSummary({ ready: 3, approved: 1, pending: 2, held: 1 })).toBe(
      "3 ready | 1 approved | 1 held or skipped",
    );
    expect(nextDecisionValue("", "approve")).toBe("approve");
    expect(nextDecisionValue("approve", "approve")).toBe("clear");
    expect(nextDecisionValue("hold", "skip")).toBe("skip");
  });

  it("computes Approve All button states accurately", () => {
    expect(
      approveAllButtonState({ ready: 0, approved: 0, pending: 0, held: 0 }, false),
    ).toMatchObject({
      hidden: true,
      disabled: true,
      label: "Nothing to approve",
    });
    expect(
      approveAllButtonState({ ready: 2, approved: 2, pending: 0, held: 1 }, false),
    ).toMatchObject({
      hidden: false,
      disabled: true,
      label: "All approved",
    });
    expect(
      approveAllButtonState({ ready: 3, approved: 1, pending: 2, held: 0 }, false),
    ).toMatchObject({
      hidden: false,
      disabled: false,
      label: "Approve All (2)",
    });
    expect(
      approveAllButtonState({ ready: 3, approved: 1, pending: 2, held: 0 }, true),
    ).toMatchObject({
      hidden: false,
      disabled: false,
      label: "Click again to approve 2",
    });
  });

  it("formats undo result messages for singular, plural, and kept counts", () => {
    expect(formatUndoResult(1, 0)).toBe("Undid Approve All: 1 card put back.");
    expect(formatUndoResult(3, 0)).toBe("Undid Approve All: 3 cards put back.");
    expect(formatUndoResult(2, 1)).toBe(
      "Undid Approve All: 2 cards put back. 1 changed since then kept.",
    );
  });
});
