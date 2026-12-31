// @ts-check

/**
 * Pure data helpers for the Platforms page (no DOM, directly testable in Node).
 */

/** @typedef {"" | "watching" | "applied" | "assessment" | "active" | "dropped"} PlatformState */
/** @typedef {"all" | "short" | "rated" | "unrated" | "joined"} PlatformFilterId */
/** @typedef {"ok" | "acc" | "warn" | "ghost"} ChipTone */

/**
 * @typedef {object} PlatformSearchLink
 * @property {string} label
 * @property {string} url
 */

/**
 * @typedef {object} PlatformCard
 * @property {string} id
 * @property {string} name
 * @property {string} url
 * @property {string} [kind]
 * @property {number | null} [rating]
 * @property {string} [ratingNote]
 * @property {string} [evidence]
 * @property {number | null} [priority]
 * @property {string} [what]
 * @property {string} [why]
 * @property {string} [howIn]
 * @property {string} [pay]
 * @property {string} [steady]
 * @property {string} [fit]
 * @property {string} [signal]
 * @property {string} [take]
 * @property {string[]} [redditGood]
 * @property {string[]} [redditBad]
 * @property {string} [warn]
 * @property {PlatformSearchLink[]} searches
 * @property {string[]} sources
 * @property {PlatformState} status
 * @property {string | null} statusAt
 */

/** @type {readonly (readonly [PlatformState, string])[]} */
export const PLATFORM_STATUS_OPTIONS = Object.freeze([
  /** @type {const} */ (["", "Not joined"]),
  /** @type {const} */ (["watching", "Watching"]),
  /** @type {const} */ (["applied", "Applied"]),
  /** @type {const} */ (["assessment", "Assessment"]),
  /** @type {const} */ (["active", "Active"]),
  /** @type {const} */ (["dropped", "Dropped"]),
]);

/** @type {Readonly<Record<string, ChipTone>>} */
export const PLATFORM_STATUS_TONE = Object.freeze({
  active: "ok",
  applied: "acc",
  assessment: "acc",
  watching: "ghost",
  dropped: "ghost",
});

/** @type {readonly (readonly [PlatformFilterId, string])[]} */
export const PLATFORM_FILTERS = Object.freeze([
  /** @type {const} */ (["all", "All"]),
  /** @type {const} */ (["short", "Shortlist"]),
  /** @type {const} */ (["rated", "Rated"]),
  /** @type {const} */ (["unrated", "Not Rated"]),
  /** @type {const} */ (["joined", "Joined"]),
]);

/**
 * Rating chip text and tone for a platform card.
 * @param {{ rating?: number | null; ratingNote?: string } | null | undefined} card
 * @returns {{ text: string; tone: ChipTone } | null}
 */
export function platformRating(card) {
  if (typeof card?.rating === "number" && Number.isFinite(card.rating)) {
    /** @type {ChipTone} */
    const tone = card.rating >= 4 ? "ok" : card.rating >= 3 ? "acc" : "warn";
    return { text: card.rating.toFixed(1) + " / 5", tone };
  }
  if (card?.ratingNote) {
    return {
      text: card.ratingNote,
      tone: card.ratingNote === "Not rated" ? "ghost" : "warn",
    };
  }
  return null;
}

/**
 * Filters a list of platform cards by one of the five filter chips.
 * @template {{ priority?: number | null; rating?: number | null; status?: string }} T
 * @param {readonly T[]} list
 * @param {string} [show="all"]
 * @returns {T[]}
 */
export function platformFilter(list = [], show = "all") {
  /** @type {Record<string, (c: T) => boolean>} */
  const predicates = {
    short: (c) => c.priority != null,
    rated: (c) => typeof c.rating === "number" && Number.isFinite(c.rating),
    unrated: (c) => typeof c.rating !== "number" || !Number.isFinite(c.rating),
    joined: (c) => Boolean(c.status),
  };
  const test = predicates[show];
  return test ? list.filter(test) : [...list];
}

/**
 * Human label for a platform status code.
 * @param {string} status
 * @returns {string}
 */
export function platformStatusLabel(status) {
  const match = PLATFORM_STATUS_OPTIONS.find(([value]) => value === status);
  return match ? match[1] : status || "Not joined";
}

/**
 * Strict https-only URL helper for external links.
 * @param {unknown} raw
 * @returns {string}
 */
export function safeHttpsUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.href : "";
  } catch {
    return "";
  }
}

/**
 * Label for a source link (Reddit 1, Reddit 2, or hostname without www.).
 * @param {string} url
 * @param {number} index
 * @returns {string}
 */
export function sourceLabel(url, index) {
  try {
    const host = new URL(url).hostname.replace(/^www\./i, "");
    if (/(^|\.)reddit\.com$/i.test(host)) return "Reddit " + String(index + 1);
    return host;
  } catch {
    return "Source " + String(index + 1);
  }
}

/**
 * Short human date ("Dec 18") for ISO YYYY-MM-DD strings.
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function formatShortDate(iso) {
  if (!iso || typeof iso !== "string") return "";
  const trimmed = iso.trim();
  if (!trimmed) return "";
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed + "T12:00:00" : trimmed);
  if (Number.isNaN(d.getTime())) return trimmed;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
