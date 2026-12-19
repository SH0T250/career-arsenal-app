// @ts-check

/**
 * Pure data helpers and runtime response validation for the War Room Overview
 * page. No DOM dependency, so Node tests can import and verify every rule.
 */

/**
 * @typedef {"offer" | "interview" | "responded" | "evaluated" | "applied_followup" | "applied_recent" | "active"} OverviewAttentionReason
 */

/**
 * @typedef {object} OverviewKpis
 * @property {number} total
 * @property {number} active
 * @property {number} interviewing
 * @property {number} offers
 * @property {number} recent7d
 * @property {number} scoredCount
 * @property {number | null} averageScore
 * @property {number | null} topScore
 */

/**
 * @typedef {object} OverviewStatusBucket
 * @property {string} id
 * @property {string} label
 * @property {boolean} terminal
 * @property {number} count
 * @property {number} share
 */

/**
 * @typedef {object} OverviewAttentionItem
 * @property {string} id
 * @property {number} num
 * @property {string} company
 * @property {string} role
 * @property {string} date
 * @property {string | null} appliedDate
 * @property {boolean} appliedDateApprox
 * @property {number | null} score
 * @property {string} scoreText
 * @property {string | null} statusId
 * @property {string} statusLabel
 * @property {boolean} terminal
 * @property {OverviewAttentionReason} reasonCode
 * @property {string} reasonLabel
 */

/**
 * @typedef {object} OverviewActivityItem
 * @property {string} key
 * @property {"status_event" | "application"} kind
 * @property {string | null} applicationId
 * @property {number} num
 * @property {string | null} company
 * @property {string | null} role
 * @property {string} date
 * @property {string | null} from
 * @property {string} to
 * @property {string | null} statusId
 * @property {boolean} terminal
 * @property {string} source
 * @property {string} note
 * @property {boolean} ambiguous
 */

/**
 * @typedef {object} OverviewResponse
 * @property {true} ok
 * @property {boolean} trackerFound
 * @property {string | null} syncedAt
 * @property {number} issues
 * @property {number} total
 * @property {OverviewKpis} kpis
 * @property {OverviewStatusBucket[]} breakdown
 * @property {OverviewAttentionItem[]} attention
 * @property {OverviewActivityItem[]} activity
 */

const VALID_REASONS = new Set([
  "offer",
  "interview",
  "responded",
  "evaluated",
  "applied_followup",
  "applied_recent",
  "active",
]);

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isNonNegInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isNullableFiniteNumber(value) {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidKpis(value) {
  if (typeof value !== "object" || value === null) return false;
  const k = /** @type {Record<string, unknown>} */ (value);
  return (
    isNonNegInt(k.total) &&
    isNonNegInt(k.active) &&
    isNonNegInt(k.interviewing) &&
    isNonNegInt(k.offers) &&
    isNonNegInt(k.recent7d) &&
    isNonNegInt(k.scoredCount) &&
    isNullableFiniteNumber(k.averageScore) &&
    isNullableFiniteNumber(k.topScore)
  );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidBucket(value) {
  if (typeof value !== "object" || value === null) return false;
  const b = /** @type {Record<string, unknown>} */ (value);
  return (
    typeof b.id === "string" &&
    b.id.length > 0 &&
    typeof b.label === "string" &&
    b.label.length > 0 &&
    typeof b.terminal === "boolean" &&
    isNonNegInt(b.count) &&
    typeof b.share === "number" &&
    Number.isFinite(b.share) &&
    b.share >= 0 &&
    b.share <= 100
  );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidAttentionItem(value) {
  if (typeof value !== "object" || value === null) return false;
  const a = /** @type {Record<string, unknown>} */ (value);
  return (
    typeof a.id === "string" &&
    a.id.length > 0 &&
    typeof a.num === "number" &&
    Number.isInteger(a.num) &&
    a.num > 0 &&
    typeof a.company === "string" &&
    typeof a.role === "string" &&
    typeof a.date === "string" &&
    (a.appliedDate === null || typeof a.appliedDate === "string") &&
    typeof a.appliedDateApprox === "boolean" &&
    isNullableFiniteNumber(a.score) &&
    typeof a.scoreText === "string" &&
    (a.statusId === null || typeof a.statusId === "string") &&
    typeof a.statusLabel === "string" &&
    typeof a.terminal === "boolean" &&
    typeof a.reasonCode === "string" &&
    VALID_REASONS.has(a.reasonCode) &&
    typeof a.reasonLabel === "string"
  );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidActivityItem(value) {
  if (typeof value !== "object" || value === null) return false;
  const ev = /** @type {Record<string, unknown>} */ (value);
  return (
    typeof ev.key === "string" &&
    ev.key.length > 0 &&
    (ev.kind === "status_event" || ev.kind === "application") &&
    (ev.applicationId === null ||
      (typeof ev.applicationId === "string" && ev.applicationId.length > 0)) &&
    typeof ev.num === "number" &&
    Number.isInteger(ev.num) &&
    ev.num >= 0 &&
    (ev.company === null || typeof ev.company === "string") &&
    (ev.role === null || typeof ev.role === "string") &&
    typeof ev.date === "string" &&
    (ev.from === null || typeof ev.from === "string") &&
    typeof ev.to === "string" &&
    (ev.statusId === null || typeof ev.statusId === "string") &&
    typeof ev.terminal === "boolean" &&
    typeof ev.source === "string" &&
    typeof ev.note === "string" &&
    typeof ev.ambiguous === "boolean"
  );
}

/**
 * Runtime shape check for GET /api/overview responses so malformed JSON enters
 * the error state cleanly instead of throwing during rendering.
 *
 * @param {unknown} data
 * @returns {data is OverviewResponse}
 */
export function isValidOverviewResponse(data) {
  if (typeof data !== "object" || data === null) return false;
  const d = /** @type {Record<string, unknown>} */ (data);
  if (d.ok !== true) return false;
  if (typeof d.trackerFound !== "boolean") return false;
  if (!(d.syncedAt === null || typeof d.syncedAt === "string")) return false;
  if (!isNonNegInt(d.issues) || !isNonNegInt(d.total)) return false;
  if (!isValidKpis(d.kpis)) return false;
  if (!Array.isArray(d.breakdown) || !d.breakdown.every(isValidBucket)) return false;
  if (!Array.isArray(d.attention) || !d.attention.every(isValidAttentionItem)) return false;
  if (!Array.isArray(d.activity) || !d.activity.every(isValidActivityItem)) return false;
  return true;
}

/**
 * Formats an average or top score on the 0-5 scale for KPI cards.
 *
 * @param {number | null} score
 * @returns {string}
 */
export function formatKpiScore(score) {
  if (score === null || !Number.isFinite(score)) return "None";
  return `${score.toFixed(1)}/5`;
}

/**
 * Formats a concise transition label for an activity feed entry.
 *
 * @param {OverviewActivityItem} item
 * @returns {string}
 */
export function formatActivityTransition(item) {
  const from = item.from ? item.from.trim() : "";
  const to = item.to.trim() || "Updated";
  if (from && from !== "-") return `${from} -> ${to}`;
  return to;
}

/**
 * Maps an attention reason code to a semantic badge tone.
 *
 * @param {OverviewAttentionReason} reasonCode
 * @returns {"offer" | "interview" | "followup" | "active"}
 */
export function attentionReasonTone(reasonCode) {
  if (reasonCode === "offer") return "offer";
  if (reasonCode === "interview" || reasonCode === "responded") return "interview";
  if (reasonCode === "applied_followup") return "followup";
  return "active";
}
