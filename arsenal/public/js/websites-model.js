// @ts-check

/**
 * Pure data helpers for the Powerful Websites page (no DOM, directly testable in Node).
 */

/** @typedef {"ok" | "acc" | "warn"} WebsiteTone */

/**
 * @typedef {object} WebsiteRow
 * @property {string} category
 * @property {string} name
 * @property {string} does
 * @property {string} url
 * @property {string} notes
 * @property {string[]} noteLinks
 * @property {string} demo
 * @property {string} status
 * @property {string} checked
 */

/**
 * @typedef {object} WebsitesDirectory
 * @property {string} generated
 * @property {string[]} categories
 * @property {WebsiteRow[]} rows
 */

export const WEBSITES_PAGE_SIZE = 60;

/**
 * Tone for the Link Status chip.
 * @param {string | null | undefined} status
 * @returns {WebsiteTone}
 */
export function websiteTone(status) {
  const s = status || "";
  if (/unreachable|not reachable/i.test(s)) return "warn";
  if (/reachable|updated/i.test(s)) return "ok";
  if (/sign-in/i.test(s)) return "acc";
  return "warn";
}

/**
 * Formats an ISO date string as "Dec 18, 2026".
 * @param {string | null | undefined} raw
 * @returns {string}
 */
export function formatWebsiteDate(raw) {
  if (!raw || typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed + "T12:00:00" : trimmed);
  if (Number.isNaN(d.getTime())) return trimmed;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/**
 * Hostname display under a website name (strips leading www.).
 * @param {string | null | undefined} url
 * @returns {string}
 */
export function hostOf(url) {
  if (!url || typeof url !== "string") return "";
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

/**
 * Strict https-only URL check.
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
 * Counts rows per category.
 * @param {readonly WebsiteRow[]} rows
 * @returns {Record<string, number>}
 */
export function categoryCounts(rows) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const row of rows) {
    counts[row.category] = (counts[row.category] || 0) + 1;
  }
  return counts;
}

/**
 * Filters rows by category ("all" or exact category name) and free-text query.
 * @param {readonly WebsiteRow[]} rows
 * @param {string} category
 * @param {string} query
 * @returns {WebsiteRow[]}
 */
export function filterWebsites(rows, category, query) {
  const inCat = category === "all" ? [...rows] : rows.filter((r) => r.category === category);
  const q = query.trim().toLowerCase();
  if (!q) return inCat;
  return inCat.filter((r) =>
    (r.name + " " + r.does + " " + r.notes + " " + r.category + " " + r.url)
      .toLowerCase()
      .includes(q),
  );
}
