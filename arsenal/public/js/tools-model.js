// @ts-check

/**
 * Pure data helpers for the Tools and connectors page (#tools).
 * No DOM calls, no network calls, strict payload validation.
 */

/** @typedef {"green" | "yellow" | "red" | "gray"} ToolStatus */
/** @typedef {"all" | ToolStatus} ToolFilter */

/**
 * @typedef {object} ToolDetail
 * @property {string} name
 * @property {string} status
 * @property {string} why
 */

/**
 * @typedef {object} ToolItem
 * @property {string} id
 * @property {string} name
 * @property {string} purpose
 * @property {string} where
 * @property {boolean} connector
 * @property {"check" | "connector-status.json"} source
 * @property {ToolStatus} status
 * @property {string} reason
 * @property {string | null} checked
 * @property {ToolDetail[]} details
 * @property {boolean} hidden
 * @property {string} note
 * @property {boolean} checking
 */

/**
 * @typedef {object} ToolsCounts
 * @property {number} green
 * @property {number} yellow
 * @property {number} red
 * @property {number} gray
 */

/**
 * @typedef {object} ToolsPayload
 * @property {string | null} updated
 * @property {number} nextRefreshMinutes
 * @property {boolean} running
 * @property {string | null} connectorUpdated
 * @property {ToolsCounts} counts
 * @property {ToolItem[]} tools
 */

/** @type {Readonly<Record<ToolStatus, string>>} */
export const STATUS_WORDS = Object.freeze({
  green: "Working",
  yellow: "Needs a look",
  red: "Broken",
  gray: "Not checked",
});

/** @type {Readonly<Record<ToolStatus, number>>} */
export const STATUS_RANK = Object.freeze({
  red: 0,
  yellow: 1,
  gray: 2,
  green: 3,
});

/** @type {readonly { id: ToolFilter; label: string }[]} */
export const TOOL_FILTERS = Object.freeze([
  Object.freeze({ id: "all", label: "All" }),
  Object.freeze({ id: "red", label: "Broken" }),
  Object.freeze({ id: "yellow", label: "Needs a look" }),
  Object.freeze({ id: "green", label: "Working" }),
  Object.freeze({ id: "gray", label: "Not checked" }),
]);

/**
 * @param {number} count
 * @param {string} singular
 * @param {string} [pluralForm]
 * @returns {string}
 */
export function plural(count, singular, pluralForm) {
  return count === 1 ? singular : (pluralForm ?? `${singular}s`);
}

/**
 * @param {unknown} value
 * @returns {value is ToolStatus}
 */
export function isToolStatus(value) {
  return value === "green" || value === "yellow" || value === "red" || value === "gray";
}

/**
 * @param {unknown} raw
 * @returns {ToolDetail | null}
 */
function parseDetail(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (typeof obj.name !== "string") return null;
  return {
    name: obj.name,
    status: typeof obj.status === "string" ? obj.status : "",
    why: typeof obj.why === "string" ? obj.why : "",
  };
}

/**
 * @param {unknown} raw
 * @returns {ToolItem | null}
 */
function parseToolItem(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (
    typeof obj.id !== "string" ||
    typeof obj.name !== "string" ||
    typeof obj.purpose !== "string" ||
    typeof obj.where !== "string" ||
    typeof obj.connector !== "boolean" ||
    (obj.source !== "check" && obj.source !== "connector-status.json") ||
    !isToolStatus(obj.status) ||
    typeof obj.reason !== "string" ||
    (obj.checked !== null && typeof obj.checked !== "string") ||
    !Array.isArray(obj.details) ||
    typeof obj.hidden !== "boolean" ||
    typeof obj.note !== "string" ||
    typeof obj.checking !== "boolean"
  ) {
    return null;
  }
  /** @type {ToolDetail[]} */
  const details = [];
  for (const item of obj.details) {
    const parsed = parseDetail(item);
    if (!parsed) return null;
    details.push(parsed);
  }
  return {
    id: obj.id,
    name: obj.name,
    purpose: obj.purpose,
    where: obj.where,
    connector: obj.connector,
    source: obj.source,
    status: obj.status,
    reason: obj.reason,
    checked: obj.checked,
    details,
    hidden: obj.hidden,
    note: obj.note,
    checking: obj.checking,
  };
}

/**
 * Strict validator for GET /api/tools responses. Returns null on malformed data
 * so a bad refresh never overwrites valid on-screen state.
 * @param {unknown} raw
 * @returns {ToolsPayload | null}
 */
export function parseToolsPayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (
    (obj.updated !== null && typeof obj.updated !== "string") ||
    typeof obj.nextRefreshMinutes !== "number" ||
    !Number.isFinite(obj.nextRefreshMinutes) ||
    typeof obj.running !== "boolean" ||
    (obj.connectorUpdated !== null && typeof obj.connectorUpdated !== "string") ||
    !obj.counts ||
    typeof obj.counts !== "object" ||
    Array.isArray(obj.counts) ||
    !Array.isArray(obj.tools)
  ) {
    return null;
  }
  const c = /** @type {Record<string, unknown>} */ (obj.counts);
  if (
    typeof c.green !== "number" ||
    typeof c.yellow !== "number" ||
    typeof c.red !== "number" ||
    typeof c.gray !== "number"
  ) {
    return null;
  }
  /** @type {ToolItem[]} */
  const tools = [];
  for (const item of obj.tools) {
    const parsed = parseToolItem(item);
    if (!parsed) return null;
    tools.push(parsed);
  }
  return {
    updated: obj.updated,
    nextRefreshMinutes: obj.nextRefreshMinutes,
    running: obj.running,
    connectorUpdated: obj.connectorUpdated,
    counts: {
      green: c.green,
      yellow: c.yellow,
      red: c.red,
      gray: c.gray,
    },
    tools,
  };
}

/**
 * Relative age matching live dashboard tools-panel.js.
 * @param {string | null} isoTime
 * @param {number} [nowMs]
 * @returns {string}
 */
export function relativeAge(isoTime, nowMs = Date.now()) {
  if (!isoTime) return "Never";
  const parsed = Date.parse(isoTime);
  if (Number.isNaN(parsed)) return "Never";
  const ms = Math.max(0, nowMs - parsed);
  if (ms < 60_000) return "Just now";
  if (ms < 3_600_000) {
    const mins = Math.round(ms / 60_000);
    return `${mins} min ago`;
  }
  if (ms < 86_400_000) {
    const hrs = Math.round(ms / 3_600_000);
    return `${hrs} hr ago`;
  }
  return new Date(parsed).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/**
 * @param {string | null} isoTime
 * @returns {string}
 */
export function formatFullTimestamp(isoTime) {
  if (!isoTime) return "never";
  const parsed = Date.parse(isoTime);
  if (Number.isNaN(parsed)) return "never";
  return new Date(parsed).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Sort tools: visible before hidden, then broken -> needs a look -> not checked -> working,
 * preserving catalog order within ties.
 * @param {readonly ToolItem[]} tools
 * @returns {ToolItem[]}
 */
export function sortTools(tools) {
  return [...tools].sort((a, b) => {
    const hidDiff = Number(a.hidden) - Number(b.hidden);
    if (hidDiff !== 0) return hidDiff;
    return STATUS_RANK[a.status] - STATUS_RANK[b.status];
  });
}

/**
 * Filter tools by status filter and hidden visibility toggle.
 * @param {readonly ToolItem[]} tools
 * @param {ToolFilter} filter
 * @param {boolean} showHidden
 * @returns {ToolItem[]}
 */
export function filterTools(tools, filter, showHidden) {
  return sortTools(tools).filter((item) => {
    if (!showHidden && item.hidden) return false;
    if (filter !== "all" && item.status !== filter) return false;
    return true;
  });
}

/**
 * Summary pill entries matching live dashboard order: red, yellow, gray, green.
 * @param {ToolsCounts} counts
 * @returns {{ status: ToolStatus; count: number; text: string }[]}
 */
export function summaryParts(counts) {
  /** @type {readonly [ToolStatus, string, string][]} */
  const specs = [
    ["red", "broken", "broken"],
    ["yellow", "needs a look", "need a look"],
    ["gray", "not checked", "not checked"],
    ["green", "working", "working"],
  ];
  /** @type {{ status: ToolStatus; count: number; text: string }[]} */
  const out = [];
  for (const [status, sing, plur] of specs) {
    const count = counts[status];
    if (count > 0) {
      out.push({ status, count, text: `${count} ${plural(count, sing, plur)}` });
    }
  }
  return out;
}

/**
 * Format detail status label cleanly (no raw underscores in UI).
 * @param {string} status
 * @returns {string}
 */
export function formatDetailStatus(status) {
  return String(status || "")
    .replace(/_/g, " ")
    .trim();
}
