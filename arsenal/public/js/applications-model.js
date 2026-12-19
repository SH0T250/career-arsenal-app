// @ts-check

/**
 * Pure data helpers for the Applications page and selected role panel.
 * No DOM dependency, so Node tests can import and verify every rule directly.
 */

export const DEFAULT_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;
export const MAX_QUERY_LENGTH = 200;
export const MAX_NOTES_LENGTH = 2000;
/** Report byte cap in arsenal/src/applications/readers.ts (200 KB). */
export const REPORT_BYTE_CAP = 200 * 1024;

/** @typedef {"all" | "7d" | "30d"} AgeFilter */
/** @typedef {"date" | "score" | "company" | "status" | "num"} SortField */
/** @typedef {"asc" | "desc"} SortDir */

/**
 * @typedef {object} ApplicationsFilterState
 * @property {string} q
 * @property {string} status Canonical state id, "other", or "" for all.
 * @property {AgeFilter} age
 * @property {SortField} sort
 * @property {SortDir} dir
 */

/**
 * @typedef {object} StateSummary
 * @property {string} id
 * @property {string} label
 * @property {boolean} terminal
 */

/**
 * @typedef {object} ApplicationListItem
 * @property {string} id
 * @property {number} num
 * @property {string} date
 * @property {string | null} appliedDate
 * @property {boolean} appliedDateApprox
 * @property {string} company
 * @property {string} role
 * @property {string} via
 * @property {string} location
 * @property {number | null} score
 * @property {string} scoreText
 * @property {string | null} statusId
 * @property {string} statusLabel
 * @property {string} statusRaw
 * @property {boolean} pdfReady
 * @property {boolean} hasReport
 * @property {boolean} duplicateNum
 */

/**
 * @typedef {object} ApplicationsSummary
 * @property {number} total
 * @property {Record<string, number>} byStatus
 * @property {number} active
 * @property {number} interviewing
 * @property {number} offers
 */

/**
 * @typedef {object} ApplicationsListResponse
 * @property {true} ok
 * @property {boolean} trackerFound
 * @property {string | null} syncedAt
 * @property {number} issues
 * @property {number} total
 * @property {number} matched
 * @property {ApplicationsSummary} summary
 * @property {StateSummary[]} states
 * @property {ApplicationListItem[]} items
 */

/**
 * @typedef {object} StatusHistoryItem
 * @property {string} date
 * @property {string | null} from
 * @property {string} to
 * @property {string} source
 * @property {string} note
 */

/**
 * @typedef {object} ApplicationReport
 * @property {number[]} numbers
 * @property {boolean} available
 * @property {string | null} text
 * @property {boolean} [truncated]
 */

/**
 * @typedef {ApplicationListItem & {
 *   rowKey?: string,
 *   revision?: string,
 *   notes: string,
 *   url: string | null,
 *   report: ApplicationReport | null,
 *   history: StatusHistoryItem[],
 *   historyAmbiguous: boolean,
 *   canEditStatus?: boolean,
 *   canEditNotes?: boolean,
 *   reportTruncated?: boolean,
 * }} ApplicationDetailItem
 */

/**
 * @typedef {object} ApplicationDetailResponse
 * @property {true} ok
 * @property {ApplicationDetailItem} item
 */

/**
 * @typedef {object} ApplicationsStatesResponse
 * @property {true} ok
 * @property {StateSummary[]} states
 */

/**
 * @typedef {{ kind: "heading", level: 4 | 5, text: string }
 *   | { kind: "paragraph", text: string }
 *   | { kind: "list", ordered: boolean, items: string[] }
 *   | { kind: "code", text: string }} ReportBlock
 */

/** @type {Readonly<ApplicationsFilterState>} */
export const DEFAULT_FILTERS = Object.freeze({
  q: "",
  status: "",
  age: "all",
  sort: "date",
  dir: "desc",
});

/** @type {readonly Readonly<{ id: AgeFilter, label: string }>[]} */
export const AGE_OPTIONS = Object.freeze([
  Object.freeze({ id: "all", label: "All time" }),
  Object.freeze({ id: "7d", label: "Last 7 days" }),
  Object.freeze({ id: "30d", label: "Last 30 days" }),
]);

/** @type {readonly Readonly<{ id: SortField, label: string }>[]} */
export const SORT_OPTIONS = Object.freeze([
  Object.freeze({ id: "date", label: "Date" }),
  Object.freeze({ id: "score", label: "Score" }),
  Object.freeze({ id: "company", label: "Company" }),
  Object.freeze({ id: "status", label: "Status" }),
  Object.freeze({ id: "num", label: "Number" }),
]);

/** @returns {ApplicationsFilterState} */
export function createDefaultFilters() {
  return { ...DEFAULT_FILTERS };
}

/**
 * @param {ApplicationsFilterState} filters
 * @returns {boolean}
 */
export function hasActiveFilters(filters) {
  return (
    filters.q.trim() !== "" ||
    filters.status !== "" ||
    filters.age !== DEFAULT_FILTERS.age ||
    filters.sort !== DEFAULT_FILTERS.sort ||
    filters.dir !== DEFAULT_FILTERS.dir
  );
}

/**
 * Builds the query string for GET /api/applications.
 *
 * @param {ApplicationsFilterState} filters
 * @param {number} [offset=0]
 * @param {number} [limit=DEFAULT_LIMIT]
 * @returns {string}
 */
export function buildApplicationsQueryString(filters, offset = 0, limit = DEFAULT_LIMIT) {
  const params = new URLSearchParams();
  const q = filters.q.trim().slice(0, MAX_QUERY_LENGTH);
  if (q !== "") params.set("q", q);
  if (filters.status !== "") params.set("status", filters.status);
  if (filters.age !== "all") params.set("age", filters.age);
  params.set("sort", filters.sort);
  params.set("dir", filters.dir);
  params.set("limit", String(Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(limit)))));
  if (offset > 0) params.set("offset", String(Math.floor(offset)));
  return params.toString();
}

/**
 * Runtime shape check for GET /api/applications responses so malformed JSON
 * enters the error state cleanly instead of throwing during rendering.
 *
 * @param {unknown} data
 * @returns {data is ApplicationsListResponse}
 */
export function isValidListResponse(data) {
  if (typeof data !== "object" || data === null) return false;
  const d = /** @type {Record<string, unknown>} */ (data);
  if (d.ok !== true) return false;
  if (typeof d.trackerFound !== "boolean") return false;
  if (typeof d.total !== "number" || typeof d.matched !== "number") return false;
  if (typeof d.issues !== "number") return false;
  if (!Array.isArray(d.items) || !Array.isArray(d.states)) return false;
  if (typeof d.summary !== "object" || d.summary === null) return false;
  const s = /** @type {Record<string, unknown>} */ (d.summary);
  if (typeof s.total !== "number" || typeof s.byStatus !== "object" || s.byStatus === null) {
    return false;
  }
  return isValidStatesArray(d.states) && d.items.every((item) => isValidListItem(item));
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidStatesArray(value) {
  return (
    Array.isArray(value) &&
    value.every((state) => {
      if (typeof state !== "object" || state === null) return false;
      const st = /** @type {Record<string, unknown>} */ (state);
      return (
        typeof st.id === "string" &&
        typeof st.label === "string" &&
        typeof st.terminal === "boolean"
      );
    })
  );
}

/**
 * Runtime shape check for GET /api/applications/states responses.
 *
 * @param {unknown} data
 * @returns {boolean}
 */
export function isValidStatesResponse(data) {
  if (typeof data !== "object" || data === null) return false;
  const d = /** @type {Record<string, unknown>} */ (data);
  return d.ok === true && isValidStatesArray(d.states);
}

/**
 * Checks the list item fields the page renders, so a malformed row cannot
 * throw inside score or status rendering.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidListItem(value) {
  if (typeof value !== "object" || value === null) return false;
  const it = /** @type {Record<string, unknown>} */ (value);
  return (
    typeof it.id === "string" &&
    typeof it.num === "number" &&
    typeof it.date === "string" &&
    (it.appliedDate === null || typeof it.appliedDate === "string") &&
    typeof it.appliedDateApprox === "boolean" &&
    typeof it.company === "string" &&
    typeof it.role === "string" &&
    typeof it.location === "string" &&
    (it.score === null || typeof it.score === "number") &&
    typeof it.scoreText === "string" &&
    (it.statusId === null || typeof it.statusId === "string") &&
    typeof it.statusLabel === "string" &&
    typeof it.hasReport === "boolean"
  );
}

/**
 * Runtime shape check for GET /api/applications/detail responses.
 *
 * @param {unknown} data
 * @returns {data is ApplicationDetailResponse}
 */
export function isValidDetailResponse(data) {
  if (typeof data !== "object" || data === null) return false;
  const d = /** @type {Record<string, unknown>} */ (data);
  if (d.ok !== true || typeof d.item !== "object" || d.item === null) return false;
  const item = /** @type {Record<string, unknown>} */ (d.item);
  if (!isValidListItem(item) || typeof item.notes !== "string") return false;
  if (!(item.url === null || typeof item.url === "string")) return false;
  if (typeof item.historyAmbiguous !== "boolean") return false;
  if (item.canEditStatus !== undefined && typeof item.canEditStatus !== "boolean") return false;
  if (item.canEditNotes !== undefined && typeof item.canEditNotes !== "boolean") return false;
  if (!Array.isArray(item.history)) return false;
  const historyOk = item.history.every((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const e = /** @type {Record<string, unknown>} */ (entry);
    return (
      typeof e.date === "string" &&
      (e.from === null || typeof e.from === "string") &&
      typeof e.to === "string" &&
      typeof e.source === "string" &&
      typeof e.note === "string"
    );
  });
  if (!historyOk) return false;
  if (item.report === null) return true;
  if (typeof item.report !== "object" || item.report === undefined) return false;
  const rep = /** @type {Record<string, unknown>} */ (item.report);
  return typeof rep.available === "boolean" && (rep.text === null || typeof rep.text === "string");
}

/**
 * Accepts only http: or https: URLs and strips embedded credentials.
 * Returns null for javascript:, data:, file:, relative paths, or invalid strings.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function safeExternalUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Safely decodes a percent-encoded hash segment for display via textContent.
 *
 * @param {string} raw
 * @returns {string}
 */
export function safeDisplaySegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Maps a numeric 0-5 score to a badge tier and display text.
 *
 * @param {number | null} score
 * @param {string} scoreText
 * @returns {{ tier: "strong" | "solid" | "low" | "none", label: string }}
 */
export function scoreGrade(score, scoreText) {
  const trimmed = scoreText.trim();
  if (score === null || !Number.isFinite(score)) {
    return { tier: "none", label: trimmed || "Unscored" };
  }
  const label = trimmed || `${score.toFixed(1)}/5`;
  if (score >= 4.0) return { tier: "strong", label };
  if (score >= 3.0) return { tier: "solid", label };
  return { tier: "low", label };
}

/**
 * Maps a canonical status id and terminal flag to a semantic pill tone.
 *
 * @param {string | null} statusId
 * @param {boolean} terminal
 * @returns {"offer" | "interview" | "active" | "terminal" | "neutral"}
 */
export function statusTone(statusId, terminal) {
  if (statusId === "offer") return "offer";
  if (statusId === "interview" || statusId === "interviewing") return "interview";
  if (terminal) return "terminal";
  if (statusId === "applied" || statusId === "responded" || statusId === "evaluated") {
    return "active";
  }
  return "neutral";
}

/**
 * Returns true when a report appears truncated at the backend byte cap or
 * carries an explicit truncated flag.
 *
 * @param {ApplicationDetailItem} item
 * @returns {boolean}
 */
export function isReportTruncated(item) {
  if (item.reportTruncated === true) return true;
  if (!item.report) return false;
  if (item.report.truncated === true) return true;
  if (typeof item.report.text !== "string" || item.report.text.length === 0) return false;
  // decodeCapped drops up to 3 trailing bytes of a split multi-byte UTF-8 sequence.
  const byteLength = new TextEncoder().encode(item.report.text).length;
  return byteLength >= REPORT_BYTE_CAP - 3;
}

/**
 * Parses plain markdown report text into safe structured blocks for DOM
 * rendering via textContent. Never parses or emits HTML.
 * Headings map to h4/h5 so they nest cleanly under the h3 "Evaluation report" heading.
 *
 * @param {string} rawText
 * @returns {ReportBlock[]}
 */
export function parseReportBlocks(rawText) {
  const lines = rawText.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  /** @type {ReportBlock[]} */
  const blocks = [];
  /** @type {string[]} */
  let paragraphLines = [];
  /** @type {string[]} */
  let listItems = [];
  let listOrdered = false;
  /** @type {string[]} */
  let codeLines = [];
  let inCode = false;

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const text = paragraphLines.join(" ").trim();
    if (text !== "") blocks.push({ kind: "paragraph", text });
    paragraphLines = [];
  };

  const flushList = () => {
    if (listItems.length === 0) return;
    blocks.push({ kind: "list", ordered: listOrdered, items: listItems });
    listItems = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      if (inCode) {
        blocks.push({ kind: "code", text: codeLines.join("\n") });
        codeLines = [];
        inCode = false;
      } else {
        flushParagraph();
        flushList();
        inCode = true;
      }
      continue;
    }

    if (inCode) {
      codeLines.push(line);
      continue;
    }

    // Skip single-line markdown HTML comments such as demo seed markers.
    if (/^<!--.*-->$/.test(trimmed)) {
      flushParagraph();
      flushList();
      continue;
    }

    if (trimmed === "") {
      flushParagraph();
      flushList();
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushParagraph();
      flushList();
      const hashes = headingMatch[1] ?? "#";
      const text = (headingMatch[2] ?? "").trim();
      if (text !== "") {
        blocks.push({ kind: "heading", level: hashes.length <= 2 ? 4 : 5, text });
      }
      continue;
    }

    const unorderedMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (unorderedMatch) {
      flushParagraph();
      if (listItems.length > 0 && listOrdered) flushList();
      listOrdered = false;
      const text = (unorderedMatch[1] ?? "").trim();
      if (text !== "") listItems.push(text);
      continue;
    }

    const orderedMatch = /^\d+\.\s+(.+)$/.exec(trimmed);
    if (orderedMatch) {
      flushParagraph();
      if (listItems.length > 0 && !listOrdered) flushList();
      listOrdered = true;
      const text = (orderedMatch[1] ?? "").trim();
      if (text !== "") listItems.push(text);
      continue;
    }

    flushList();
    paragraphLines.push(trimmed);
  }

  if (inCode && codeLines.length > 0) {
    blocks.push({ kind: "code", text: codeLines.join("\n") });
  }
  flushParagraph();
  flushList();
  return blocks;
}

/**
 * Formats an ISO sync timestamp into a readable local string.
 *
 * @param {string | null} iso
 * @returns {string}
 */
export function formatSyncTimestamp(iso) {
  if (!iso) return "Not synced yet";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "Synced";
  return `Synced ${parsed.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })}`;
}

/**
 * Sequence + AbortController guard so slow responses from earlier fetches never
 * overwrite newer selections or filter results.
 */
export function createRequestGuard() {
  let seq = 0;
  /** @type {AbortController | null} */
  let controller = null;

  return {
    /** Starts a new tracked request, aborting any previous in-flight request. */
    next() {
      if (controller !== null) {
        controller.abort();
      }
      seq += 1;
      controller = new AbortController();
      return { seq, signal: controller.signal };
    },
    /** True only when seq is still the latest active request and not aborted. */
    isCurrent(/** @type {number} */ candidateSeq) {
      return candidateSeq === seq && controller !== null && !controller.signal.aborted;
    },
    /** Cancels any active request and invalidates prior sequence numbers. */
    cancel() {
      seq += 1;
      if (controller !== null) {
        controller.abort();
        controller = null;
      }
    },
  };
}
