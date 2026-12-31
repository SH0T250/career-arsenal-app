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
 * @property {number} [approvable]
 * @property {number} [incompletePending]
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
 * The count is the number of undecided cards Approve All would approve, which
 * leaves out cards that still need a cover letter.
 * @param {ReadyCounts} counts
 * @param {boolean} confirming
 * @param {number} [confirmedCount] Approvable count captured when the confirm step started.
 * @returns {{ hidden: boolean; disabled: boolean; label: string; title: string; pending: number }}
 */
export function approveAllButtonState(counts, confirming, confirmedCount) {
  const ready = Math.max(0, Number(counts?.ready ?? 0));
  const pending = Math.max(0, Number(counts?.pending ?? 0));
  const incomplete = Math.max(0, Number(counts?.incompletePending ?? 0));
  const approvable = Math.max(0, Number(counts?.approvable ?? Math.max(0, pending - incomplete)));
  const skipNote =
    incomplete > 0
      ? ` ${incomplete} ${incomplete === 1 ? "packet that still needs" : "packets that still need"} a cover letter ${incomplete === 1 ? "is" : "are"} skipped.`
      : "";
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
  if (approvable === 0) {
    return {
      hidden: false,
      disabled: true,
      label: "None ready to approve",
      title: `Every undecided packet still needs a cover letter.`,
      pending: 0,
    };
  }
  if (confirming) {
    const n =
      confirmedCount !== undefined && confirmedCount >= 0
        ? Math.min(approvable, confirmedCount)
        : approvable;
    return {
      hidden: false,
      disabled: false,
      label: `Click again to approve ${n}`,
      title: `Click again to confirm. Press Escape to cancel.${skipNote}`,
      pending: n,
    };
  }
  return {
    hidden: false,
    disabled: false,
    label: `Approve All (${approvable})`,
    title: `Approve every undecided ready card that has its cover letter. Skip and Hold stay as they are.${skipNote}`,
    pending: approvable,
  };
}

/**
 * Formats the status message after Approve All, including skipped incomplete packets.
 * @param {number} approved
 * @param {number} skipped
 * @returns {string}
 */
export function formatApproveAllResult(approved, skipped) {
  const a = Math.max(0, Number(approved) || 0);
  const k = Math.max(0, Number(skipped) || 0);
  if (a === 0 && k === 0) return "Nothing to approve.";
  const base = `Approved ${a}.`;
  if (k === 0) return base;
  return `${base} Skipped ${k} that still ${k === 1 ? "needs" : "need"} a cover letter.`;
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
