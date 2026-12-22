import { describe, expect, it } from "vitest";
import {
  ACTION_DETAIL_CLAMP_CHARS,
  clampDetail,
  defaultActionQueueOpen,
  formatItemMeta,
  formatPeekSummary,
  formatShortDate,
  safeActionLink,
  shouldClampDetail,
} from "../arsenal/public/js/action-queue-model.js";

describe("action-queue-model", () => {
  it("keeps only safe in-page hashes and credential-free https URLs", () => {
    const cases = [
      ["#mail", "#mail"],
      ["#applications/42", "#applications/42"],
      ["https://example.com/setup", "https://example.com/setup"],
      ["https://EXAMPLE.COM/path", "https://example.com/path"],
      ["https://user:pass@example.com/secret", ""],
      ["https://user@example.com/secret", ""],
      ["javascript:alert(1)", ""],
      ["http://example.com/insecure", ""],
      ["//evil.example/path", ""],
      ["#a b", ""],
      ["", ""],
      [null, ""],
    ] as const;

    for (const [input, expected] of cases) {
      expect(safeActionLink(input), String(input)).toBe(expected);
    }
  });

  it("expands by default only on War Room desktop (> 900px)", () => {
    expect(defaultActionQueueOpen("overview", 1440)).toBe(true);
    expect(defaultActionQueueOpen("overview", 901)).toBe(true);
    expect(defaultActionQueueOpen("overview", 900)).toBe(false);
    expect(defaultActionQueueOpen("overview", 390)).toBe(false);
    expect(defaultActionQueueOpen("mail", 1440)).toBe(false);
    expect(defaultActionQueueOpen("applications", 1440)).toBe(false);
  });

  it("formats short dates and metadata chips cleanly", () => {
    expect(formatShortDate("2026-12-18")).toBe("Dec 18");
    expect(formatShortDate("2026-01-05T14:00:00.000Z")).toBe("Jan 5");
    expect(formatShortDate("not-a-date")).toBe("");
    expect(formatItemMeta({ added: "2026-12-18", by: "Ops" })).toBe("Added Dec 18 · Ops");
    expect(formatItemMeta({ added: "2026-12-18", by: "" })).toBe("Added Dec 18");
    expect(formatItemMeta({ added: "", by: "Ops" })).toBe("Ops");
    expect(formatItemMeta({})).toBe("");
  });

  it("builds a concise one-line peek summary", () => {
    expect(formatPeekSummary([], 0)).toBe("Nothing open.");
    expect(formatPeekSummary([], 2)).toBe("Nothing open · 2 completed");
    expect(formatPeekSummary([{ title: "One" }, { title: "Two" }], 0)).toBe("One · Two");
    expect(
      formatPeekSummary(
        [{ title: "A" }, { title: "B" }, { title: "C" }, { title: "D" }, { title: "E" }],
        0,
      ),
    ).toBe("A · B · C · 2 more");
    expect(formatPeekSummary([{ title: "A" }, { title: "B" }, { title: "C" }], 0, 25)).toBe(
      "A · B · C · 22 more",
    );
  });

  it("clamps long details cleanly past the threshold", () => {
    const short = "Short note.";
    expect(shouldClampDetail(short)).toBe(false);
    expect(clampDetail(short)).toBe(short);

    const long = "word ".repeat(50).trim();
    expect(long.length).toBeGreaterThan(ACTION_DETAIL_CLAMP_CHARS);
    expect(shouldClampDetail(long)).toBe(true);
    const clamped = clampDetail(long);
    expect(clamped.endsWith("...")).toBe(true);
    expect(clamped.length).toBeLessThanOrEqual(ACTION_DETAIL_CLAMP_CHARS + 3);
  });
});
