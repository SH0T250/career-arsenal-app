// @ts-check

/**
 * Pure data model and formatting helpers for the War Room Profile tabs page.
 * Zero DOM dependencies so Node tests import and verify it directly.
 */

/** @typedef {"summary" | "cv" | "narrative" | "brief"} ProfileTabId */

/**
 * @typedef {object} ProfileTabDef
 * @property {ProfileTabId} id
 * @property {string} label
 * @property {string} file
 * @property {string} description
 */

/**
 * @typedef {object} ProfileHeading
 * @property {1 | 2 | 3 | 4} level
 * @property {string} text
 * @property {string} id
 */

/**
 * @typedef {
 *   | { type: "heading"; level: 1 | 2 | 3 | 4; text: string; id: string }
 *   | { type: "paragraph"; text: string }
 *   | { type: "list"; ordered: boolean; items: string[] }
 *   | { type: "table"; headers: string[]; rows: string[][] }
 *   | { type: "code"; language: string | null; text: string }
 *   | { type: "quote"; text: string }
 *   | { type: "rule" }
 * } ProfileDocumentBlock
 */

/**
 * @typedef {object} ProfileDocument
 * @property {string} path
 * @property {boolean} present
 * @property {boolean} readable
 * @property {string | null} error
 * @property {boolean} truncated
 * @property {string | null} updatedAt
 * @property {number} wordCount
 * @property {number} sectionCount
 * @property {ProfileHeading[]} headings
 * @property {ProfileDocumentBlock[]} blocks
 */

/**
 * @typedef {object} ProfileCompensation
 * @property {string | null} targetRange
 * @property {number | null} min
 * @property {number | null} max
 * @property {string | null} currency
 * @property {string | null} minimum
 * @property {string | null} locationFlexibility
 */

/**
 * @typedef {object} ProfileConfig
 * @property {"config/profile.yml"} path
 * @property {boolean} present
 * @property {boolean} readable
 * @property {string | null} parseError
 * @property {string | null} updatedAt
 * @property {{
 *   name: string | null;
 *   title: string | null;
 *   email: string | null;
 *   phone: string | null;
 *   location: string | null;
 *   timezone: string | null;
 *   yearsOfExperience: number | null;
 *   visaStatus: string | null;
 *   authorizedIn: string[];
 *   needsSponsorship: boolean | null;
 *   outputLanguage: string | null;
 *   links: { label: string; url: string }[];
 * }} identity
 * @property {{
 *   primary: string[];
 *   archetypes: { name: string; level: string | null; fit: string | null }[];
 * }} targetRoles
 * @property {ProfileCompensation} compensation
 * @property {{
 *   headline: string | null;
 *   summary: string | null;
 *   superpowers: string[];
 *   proofPoints: { name: string; url: string | null; heroMetric: string | null }[];
 * }} narrative
 */

/**
 * @typedef {object} ProfileResponse
 * @property {number} filesLoaded
 * @property {4} filesTotal
 * @property {boolean} hasAnyFile
 * @property {ProfileConfig} config
 * @property {{
 *   cv: ProfileDocument;
 *   narrative: ProfileDocument;
 *   brief: ProfileDocument;
 * }} documents
 */

/** @type {readonly Readonly<ProfileTabDef>[]} */
export const PROFILE_TABS = Object.freeze([
  Object.freeze({
    id: "summary",
    label: "Summary",
    file: "config/profile.yml",
    description: "Identity, target roles, compensation range, and positioning.",
  }),
  Object.freeze({
    id: "cv",
    label: "Master CV",
    file: "cv.md",
    description: "Base resume markdown used by the Career Arsenal engine.",
  }),
  Object.freeze({
    id: "narrative",
    label: "Narrative",
    file: "modes/_profile.md",
    description: "Candidate story and evaluation context for matching.",
  }),
  Object.freeze({
    id: "brief",
    label: "Targeting Brief",
    file: "modes/_brief.md",
    description: "Search focus, role scope, and location rules.",
  }),
]);

/** @type {ProfileTabId} */
export const DEFAULT_PROFILE_TAB = "summary";

/**
 * @param {string | null | undefined} value
 * @returns {value is ProfileTabId}
 */
export function isValidProfileTab(value) {
  return value === "summary" || value === "cv" || value === "narrative" || value === "brief";
}

/**
 * @param {string | null | undefined} value
 * @returns {ProfileTabId}
 */
export function normalizeProfileTab(value) {
  return isValidProfileTab(value) ? value : DEFAULT_PROFILE_TAB;
}

/**
 * @param {ProfileTabId} tabId
 * @returns {string}
 */
export function hashForProfileTab(tabId) {
  return tabId === DEFAULT_PROFILE_TAB ? "#profile" : `#profile/${tabId}`;
}

/**
 * Computes the next tab id for ARIA tablist keyboard navigation.
 *
 * @param {ProfileTabId} current
 * @param {string} key
 * @returns {ProfileTabId | null}
 */
export function nextProfileTabForKey(current, key) {
  const index = PROFILE_TABS.findIndex((tab) => tab.id === current);
  if (index === -1) return null;
  if (key === "ArrowRight") {
    const next = PROFILE_TABS[(index + 1) % PROFILE_TABS.length];
    return next ? next.id : null;
  }
  if (key === "ArrowLeft") {
    const prev = PROFILE_TABS[(index - 1 + PROFILE_TABS.length) % PROFILE_TABS.length];
    return prev ? prev.id : null;
  }
  if (key === "Home") return PROFILE_TABS[0]?.id ?? null;
  if (key === "End") return PROFILE_TABS[PROFILE_TABS.length - 1]?.id ?? null;
  return null;
}

/**
 * Formats a compensation range cleanly without em or en dashes.
 *
 * @param {ProfileCompensation} comp
 * @returns {string | null}
 */
export function formatCompensationRange(comp) {
  if (comp.targetRange) {
    return comp.currency && !comp.targetRange.toUpperCase().includes(comp.currency.toUpperCase())
      ? `${comp.targetRange} ${comp.currency}`
      : comp.targetRange;
  }
  const currency = comp.currency ?? "USD";
  const fmt = (/** @type {number} */ n) => n.toLocaleString("en-US");
  if (comp.min !== null && comp.max !== null) {
    return `${fmt(comp.min)} - ${fmt(comp.max)} ${currency}`;
  }
  if (comp.min !== null) {
    return `${fmt(comp.min)}+ ${currency}`;
  }
  if (comp.max !== null) {
    return `Up to ${fmt(comp.max)} ${currency}`;
  }
  return null;
}

/**
 * Status badge state for one profile tab.
 *
 * @param {ProfileResponse} data
 * @param {ProfileTabId} tabId
 * @returns {{ state: "ready" | "missing" | "error"; label: string }}
 */
export function tabStatus(data, tabId) {
  if (tabId === "summary") {
    if (!data.config.present) return { state: "missing", label: "Missing" };
    if (!data.config.readable || data.config.parseError)
      return { state: "error", label: "Needs fix" };
    return { state: "ready", label: "Loaded" };
  }
  const doc = data.documents[tabId];
  if (!doc.present) return { state: "missing", label: "Missing" };
  if (!doc.readable || doc.error) return { state: "error", label: "Unreadable" };
  return { state: "ready", label: formatWordCount(doc.wordCount) };
}

/**
 * Formats an ISO timestamp for compact display.
 *
 * @param {string | null} iso
 * @returns {string | null}
 */
export function formatUpdatedAt(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Allowlists only http(s) URLs before attaching to an anchor href.
 *
 * @param {string | null | undefined} url
 * @returns {string | null}
 */
export function safeHref(url) {
  if (typeof url !== "string" || url.trim().length === 0) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * @param {number} words
 * @returns {string}
 */
export function formatWordCount(words) {
  if (words === 1) return "1 word";
  return `${words.toLocaleString("en-US")} words`;
}

/**
 * Runtime guard for GET /api/profile JSON responses before rendering.
 *
 * @param {unknown} value
 * @returns {value is ProfileResponse}
 */
export function isValidProfileResponse(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = /** @type {Record<string, unknown>} */ (value);
  if (
    typeof obj.filesLoaded !== "number" ||
    obj.filesTotal !== 4 ||
    typeof obj.hasAnyFile !== "boolean"
  ) {
    return false;
  }
  const config = obj.config;
  const docs = obj.documents;
  if (typeof config !== "object" || config === null || Array.isArray(config)) return false;
  if (typeof docs !== "object" || docs === null || Array.isArray(docs)) return false;
  const d = /** @type {Record<string, unknown>} */ (docs);
  const cfg = /** @type {Record<string, unknown>} */ (config);
  const isDoc = (/** @type {unknown} */ x) => {
    if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
    const rec = /** @type {Record<string, unknown>} */ (x);
    return (
      typeof rec.path === "string" &&
      typeof rec.present === "boolean" &&
      typeof rec.readable === "boolean" &&
      Array.isArray(rec.headings) &&
      Array.isArray(rec.blocks)
    );
  };
  return (
    typeof cfg.present === "boolean" &&
    typeof cfg.readable === "boolean" &&
    typeof cfg.identity === "object" &&
    cfg.identity !== null &&
    typeof cfg.targetRoles === "object" &&
    cfg.targetRoles !== null &&
    typeof cfg.compensation === "object" &&
    cfg.compensation !== null &&
    typeof cfg.narrative === "object" &&
    cfg.narrative !== null &&
    isDoc(d.cv) &&
    isDoc(d.narrative) &&
    isDoc(d.brief)
  );
}
