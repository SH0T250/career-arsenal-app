// @ts-check

/**
 * Pure presentation and validation helpers for the Action Queue strip.
 * Zero DOM dependencies, so Node tests import this directly.
 */

/**
 * @typedef {"" | "mail-sweep"} ActionQueueAutoRule
 */

/**
 * @typedef {object} ActionQueueOpenItem
 * @property {string} id
 * @property {number} version
 * @property {string} title
 * @property {string} detail
 * @property {string} added
 * @property {string} by
 * @property {string} link
 * @property {ActionQueueAutoRule} autoRule
 */

/**
 * @typedef {object} ActionQueueDoneItem
 * @property {string} id
 * @property {number} version
 * @property {string} title
 * @property {string} doneAt
 */

/**
 * @typedef {object} ActionQueuePayload
 * @property {true} ok
 * @property {string} updated
 * @property {string} mailScannedAt
 * @property {ActionQueueOpenItem[]} items
 * @property {ActionQueueDoneItem[]} done
 * @property {{ open: number; totalOpen: number; done: number; autoHidden: number; capped: boolean }} counts
 */

export const ACTION_DETAIL_CLAMP_CHARS = 160;

/** @type {Readonly<Record<Exclude<ActionQueueAutoRule, "">, string>>} */
export const AUTO_RULE_LABELS = Object.freeze({
  "mail-sweep": "Auto: mail sweep > 72h",
});

const HASH_LINK_RE = /^#[\w/-]{1,40}$/;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Allows only safe in-page hash links (#page) or credential-free https URLs.
 * Returns normalized URL string when valid, or "" otherwise.
 * @param {unknown} raw
 * @returns {string}
 */
export function safeActionLink(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return "";
  if (HASH_LINK_RE.test(s)) return s;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== "https:") return "";
    if (parsed.username || parsed.password) return "";
    return parsed.href;
  } catch {
    return "";
  }
}

/**
 * Live War Room rule: full list on War Room (overview) desktop (> 900px),
 * collapsed to a one-line strip on all other pages or narrow viewports.
 * @param {string} pageId
 * @param {number} viewportWidth
 * @returns {boolean}
 */
export function defaultActionQueueOpen(pageId, viewportWidth) {
  return pageId === "overview" && viewportWidth > 900;
}

/**
 * Formats an ISO date or timestamp prefix as "Dec 18".
 * @param {unknown} value
 * @returns {string}
 */
export function formatShortDate(value) {
  const m = ISO_DAY_RE.exec(String(value ?? ""));
  if (!m) return "";
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  const monthName = MONTHS[monthIdx];
  if (!monthName || !Number.isInteger(day) || day < 1 || day > 31) return "";
  return `${monthName} ${day}`;
}

/**
 * Formats the metadata chip ("Added Dec 18 · Ops") for an open item.
 * @param {{ added?: string; by?: string }} item
 * @returns {string}
 */
export function formatItemMeta(item) {
  const parts = [];
  const short = formatShortDate(item.added);
  if (short) parts.push(`Added ${short}`);
  if (item.by && item.by.trim()) parts.push(item.by.trim());
  return parts.join(" · ");
}

/**
 * One-line collapsed summary matching the live dashboard peek strip.
 * @param {readonly { title: string }[]} items
 * @param {number} doneCount
 * @param {number} [totalOpen]
 * @returns {string}
 */
export function formatPeekSummary(items, doneCount, totalOpen = items.length) {
  if (items.length === 0) {
    if (doneCount > 0) {
      return `Nothing open · ${doneCount} completed`;
    }
    return "Nothing open.";
  }
  const head = items
    .slice(0, 3)
    .map((item) => item.title)
    .join(" · ");
  const extra = Math.max(totalOpen, items.length) - 3;
  return extra > 0 ? `${head} · ${extra} more` : head;
}

/**
 * @param {string} detail
 * @returns {boolean}
 */
export function shouldClampDetail(detail) {
  return detail.length > ACTION_DETAIL_CLAMP_CHARS;
}

/**
 * @param {string} detail
 * @param {number} [maxChars]
 * @returns {string}
 */
export function clampDetail(detail, maxChars = ACTION_DETAIL_CLAMP_CHARS) {
  if (detail.length <= maxChars) return detail;
  const cut = detail.slice(0, maxChars).trimEnd();
  const lastSpace = cut.lastIndexOf(" ");
  const base = lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${base}...`;
}
