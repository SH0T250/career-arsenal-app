// @ts-check

/**
 * Pure formatting and state helpers for the Ready to Send page.
 * No DOM dependency, so Node unit tests import it directly.
 */

/**
 * @typedef {"approve" | "skip" | "hold"} ReadyDecision
 */

/**
 * @typedef {object} ReadyCounts
 * @property {number} ready
 * @property {number} approved
 * @property {number} pending
 * @property {number} held
 */

/**
 * Formats a dollar amount to two decimal places.
 * @param {number} value
 * @returns {string}
 */
export function formatMoney(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num.toFixed(2) : "0.00";
}

/**
 * Formats an ISO YYYY-MM-DD date string into a readable US short date.
 * @param {string} iso
 * @returns {string}
 */
export function formatIsoDate(iso) {
  const parts = String(iso || "")
    .split("-")
    .map(Number);
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return String(iso || "");
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

/**
 * Formats the top summary counts line.
 * @param {ReadyCounts} counts
 * @returns {string}
 */
export function formatCountsSummary(counts) {
  const ready = Math.max(0, Number(counts?.ready ?? 0));
  const approved = Math.max(0, Number(counts?.approved ?? 0));
  const held = Math.max(0, Number(counts?.held ?? 0));
  return `${ready} ready | ${approved} approved | ${held} held or skipped`;
}

/**
 * Computes the next decision when a user clicks one of the segmented decision buttons.
 * Clicking the already-active decision clears it.
 * @param {"" | ReadyDecision} current
 * @param {ReadyDecision} clicked
 * @returns {ReadyDecision | "clear"}
 */
export function nextDecisionValue(current, clicked) {
  return current === clicked ? "clear" : clicked;
}

/**
 * Computes the Approve All button label, disabled state, and tooltip.
 * @param {ReadyCounts} counts
 * @param {boolean} confirming
 * @returns {{ hidden: boolean; disabled: boolean; label: string; title: string; pending: number }}
 */
export function approveAllButtonState(counts, confirming) {
  const ready = Math.max(0, Number(counts?.ready ?? 0));
  const pending = Math.max(0, Number(counts?.pending ?? 0));
  if (ready === 0) {
    return {
      hidden: true,
      disabled: true,
      label: "Nothing to approve",
      title: "No ready cards right now.",
      pending: 0,
    };
  }
  if (pending === 0) {
    return {
      hidden: false,
      disabled: true,
      label: "All approved",
      title: "Every ready card is approved.",
      pending: 0,
    };
  }
  if (confirming) {
    return {
      hidden: false,
      disabled: false,
      label: `Click again to approve ${pending}`,
      title: "Click again to confirm. Press Escape to cancel.",
      pending,
    };
  }
  return {
    hidden: false,
    disabled: false,
    label: `Approve All (${pending})`,
    title: "Approve every undecided ready card. Skip and Hold stay as they are.",
    pending,
  };
}

/**
 * Formats the post-undo status message.
 * @param {number} restoredCount
 * @param {number} keptCount
 * @returns {string}
 */
export function formatUndoResult(restoredCount, keptCount) {
  const cardWord = restoredCount === 1 ? "card" : "cards";
  const base = `Undid Approve All: ${restoredCount} ${cardWord} put back.`;
  if (keptCount > 0) {
    return `${base} ${keptCount} changed since then kept.`;
  }
  return base;
}
