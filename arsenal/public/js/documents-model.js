// @ts-check

/**
 * Pure filtering, sorting, and formatting helpers for the Documents page.
 * Zero DOM dependencies so Vitest tests import and exercise them directly.
 */

/** @typedef {"all" | "applied" | "staged" | "prep"} DocFilterId */
/** @typedef {"recent" | "company"} DocSortId */
/** @typedef {"cv" | "cover" | "prep" | "jd" | "report" | "data"} DocFileKind */

/**
 * @typedef {object} DocFile
 * @property {string} name
 * @property {string} rel
 * @property {DocFileKind} kind
 * @property {string} label
 * @property {string} url
 */

/**
 * @typedef {object} DocEntry
 * @property {string} id
 * @property {number} num
 * @property {string} company
 * @property {string} role
 * @property {string} status
 * @property {string | null} statusId
 * @property {string} activityDate
 * @property {string} url
 * @property {string} folder
 * @property {string} rel
 * @property {boolean} staged
 * @property {boolean} hasPrep
 * @property {readonly DocFile[]} files
 */

/** @type {readonly { id: DocFilterId; label: string }[]} */
export const DOC_FILTERS = Object.freeze([
  Object.freeze({ id: "all", label: "All" }),
  Object.freeze({ id: "applied", label: "Applied" }),
  Object.freeze({ id: "staged", label: "Not yet applied" }),
  Object.freeze({ id: "prep", label: "Has interview prep" }),
]);

/** @type {readonly { id: DocSortId; label: string }[]} */
export const DOC_SORTS = Object.freeze([
  Object.freeze({ id: "recent", label: "Most recent activity" }),
  Object.freeze({ id: "company", label: "Company A to Z" }),
]);

export const DOC_PAGE_SIZE = 30;

/**
 * @param {readonly DocEntry[]} entries
 * @returns {{ all: number; applied: number; staged: number; prep: number }}
 */
export function countDocumentsByFilter(entries) {
  let applied = 0;
  let staged = 0;
  let prep = 0;
  for (const entry of entries) {
    if (entry.staged) staged += 1;
    else applied += 1;
    if (entry.hasPrep) prep += 1;
  }
  return { all: entries.length, applied, staged, prep };
}

/**
 * @param {DocEntry} entry
 * @param {string} query
 * @returns {boolean}
 */
export function matchesDocumentQuery(entry, query) {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (entry.company.toLowerCase().includes(needle)) return true;
  if (entry.role.toLowerCase().includes(needle)) return true;
  if (entry.folder.toLowerCase().includes(needle)) return true;
  if (entry.status.toLowerCase().includes(needle)) return true;
  if (String(entry.num).includes(needle)) return true;
  return entry.files.some(
    (f) => f.name.toLowerCase().includes(needle) || f.label.toLowerCase().includes(needle),
  );
}

/**
 * @param {readonly DocEntry[]} entries
 * @param {{ show: DocFilterId; sort: DocSortId; query: string }} state
 * @returns {DocEntry[]}
 */
export function filterAndSortDocuments(entries, state) {
  const filtered = entries.filter((entry) => {
    if (state.show === "applied" && entry.staged) return false;
    if (state.show === "staged" && !entry.staged) return false;
    if (state.show === "prep" && !entry.hasPrep) return false;
    return matchesDocumentQuery(entry, state.query);
  });

  return [...filtered].sort((a, b) => {
    if (state.sort === "company") {
      return a.company.localeCompare(b.company) || a.num - b.num;
    }
    return b.activityDate.localeCompare(a.activityDate) || b.num - a.num;
  });
}

/**
 * Compact card file list hides raw payload JSON files (matching mission.js).
 *
 * @param {readonly DocFile[]} files
 * @returns {DocFile[]}
 */
export function compactFiles(files) {
  return files.filter((file) => file.kind !== "data");
}

/**
 * @param {string} isoDate
 * @returns {string}
 */
export function formatShortDate(isoDate) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
  if (!match) return isoDate.trim() || "No date";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const mon = months[month - 1];
  if (!mon || !Number.isFinite(year) || !Number.isFinite(day)) return isoDate.trim();
  return `${mon} ${day}`;
}

/**
 * @param {string} status
 * @param {string | null} statusId
 * @returns {"st-applied" | "st-interview" | "st-offer" | "st-evaluated" | "st-rejected" | "st-other"}
 */
export function stageClassFor(status, statusId) {
  const key = (statusId || status).trim().toLowerCase();
  if (key === "applied" || key === "responded") return "st-applied";
  if (key === "interview") return "st-interview";
  if (key === "offer" || key === "hired") return "st-offer";
  if (key === "evaluated" || key === "review" || key === "inbox") return "st-evaluated";
  if (key === "rejected" || key === "skip" || key === "dismissed") return "st-rejected";
  return "st-other";
}

/**
 * @param {number} total
 * @param {number} limit
 * @returns {string}
 */
export function formatMoreLabel(total, limit) {
  const remaining = Math.max(0, total - limit);
  const step = Math.min(DOC_PAGE_SIZE, remaining);
  return `Show ${step} more of ${remaining}`;
}

/**
 * @param {string} raw
 * @returns {string}
 */
export function safeExternalUrl(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : "";
  } catch {
    return "";
  }
}

/**
 * Formats a concise status message for HTTP 207 partial-sync responses so
 * conflict file names and error details are visible to the user.
 *
 * @param {readonly string[] | undefined} actions
 * @param {readonly string[] | undefined} errors
 * @returns {string}
 */
export function formatPartialSyncMessage(actions, errors) {
  const actionCount = Array.isArray(actions) ? actions.length : 0;
  const cleanErrors = Array.isArray(errors)
    ? errors.filter((item) => typeof item === "string" && item.trim().length > 0)
    : [];
  if (cleanErrors.length === 0) {
    return actionCount > 0
      ? `Synced ${actionCount} update${actionCount === 1 ? "" : "s"} with warnings.`
      : "Sync completed with warnings.";
  }
  const prefix =
    actionCount > 0
      ? `Synced ${actionCount} update${actionCount === 1 ? "" : "s"} with ${cleanErrors.length} issue${cleanErrors.length === 1 ? "" : "s"}: `
      : `Sync finished with ${cleanErrors.length} issue${cleanErrors.length === 1 ? "" : "s"}: `;
  const detail =
    cleanErrors.length <= 2
      ? cleanErrors.join("; ")
      : `${cleanErrors.slice(0, 2).join("; ")} (+${cleanErrors.length - 2} more)`;
  return `${prefix}${detail}`;
}
