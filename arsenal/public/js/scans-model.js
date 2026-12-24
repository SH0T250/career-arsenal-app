// @ts-check

/**
 * Pure data helpers for the Scans and Source Health page (no DOM, directly testable in Node).
 */

/** @typedef {"failing" | "partial" | "ok"} SourceHealthState */
/** @typedef {"problems" | "failing" | "partial" | "all"} SourceHealthFilterId */
/** @typedef {"on" | "bad" | "search" | "off" | "all"} BoardFilterId */
/** @typedef {"ok" | "acc" | "warn" | "ghost"} ChipTone */

/**
 * @typedef {object} ScanRun
 * @property {string} timestamp
 * @property {string} status
 * @property {number} companies
 * @property {number} boards
 * @property {number} found
 * @property {number} filteredTitle
 * @property {number} filteredLocation
 * @property {number} dupes
 * @property {number} newAdded
 * @property {number} errors
 */

/**
 * @typedef {object} SourceHealthBoard
 * @property {string} name
 * @property {SourceHealthState} state
 * @property {string} ledgerStatus
 * @property {string} checkedAt
 * @property {string | null} lastGood
 * @property {boolean} lastGoodApprox
 * @property {string} lastError
 * @property {string | null} since
 * @property {number} runsInARow
 * @property {"ledger" | "ledger + scan log" | "note"} basis
 * @property {string} source
 * @property {boolean} sinceFloor
 */

/**
 * @typedef {object} SourceHealthNote
 * @property {string} text
 * @property {string} source
 */

/**
 * @typedef {object} SourceHealthSummary
 * @property {string | null} asOf
 * @property {string | null} logDate
 * @property {{ failing: number, partial: number, ok: number, total: number }} counts
 * @property {SourceHealthBoard[]} boards
 * @property {SourceHealthNote[]} notes
 * @property {string} notesUpdated
 */

/**
 * @typedef {object} JobBoardRow
 * @property {string} name
 * @property {"company" | "board"} kind
 * @property {string} provider
 * @property {string} url
 * @property {string} notes
 * @property {boolean} enabled
 * @property {string} method
 * @property {"ok" | "bad" | "search" | "new" | "off"} state
 * @property {string | null} lastStatus
 * @property {string | null} checkedAt
 */

/**
 * @typedef {object} AiSortCounts
 * @property {number} careerTrack
 * @property {number} offTarget
 * @property {number} unsorted
 * @property {number} total
 */

/**
 * @typedef {object} ScansPayload
 * @property {string | null} schedule
 * @property {ScanRun[]} runs
 * @property {SourceHealthSummary | null} sourceHealth
 * @property {JobBoardRow[]} boards
 * @property {string[]} scanLog
 * @property {AiSortCounts} aiSort
 */

export const SCAN_STALE_HOURS = 26;
export const SOURCE_HEALTH_PAGE_SIZE = 30;
export const JOB_BOARDS_PAGE_SIZE = 40;

/** @type {readonly (readonly [SourceHealthFilterId, string])[]} */
export const SOURCE_HEALTH_FILTERS = Object.freeze([
  /** @type {const} */ (["problems", "Needs a Look"]),
  /** @type {const} */ (["failing", "Failing"]),
  /** @type {const} */ (["partial", "Partly Read"]),
  /** @type {const} */ (["all", "All"]),
]);

/** @type {readonly (readonly [BoardFilterId, string])[]} */
export const BOARD_FILTERS = Object.freeze([
  /** @type {const} */ (["on", "Turned On"]),
  /** @type {const} */ (["bad", "Need Attention"]),
  /** @type {const} */ (["search", "Web Search Only"]),
  /** @type {const} */ (["off", "Turned Off"]),
  /** @type {const} */ (["all", "All"]),
]);

/**
 * @param {number | null | undefined} value
 * @returns {string}
 */
export function formatInt(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  return Math.trunc(value).toLocaleString("en-US");
}

/**
 * @param {number} count
 * @param {string} singular
 * @param {string} pluralForm
 * @returns {string}
 */
export function plural(count, singular, pluralForm) {
  return count === 1 ? singular : pluralForm;
}

/**
 * Lightweight client-side payload guard so a malformed response never overwrites good rendered state.
 * @param {unknown} payload
 * @returns {payload is ScansPayload}
 */
export function isValidScansResponse(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const p = /** @type {Record<string, unknown>} */ (payload);
  if (p["schedule"] !== null && typeof p["schedule"] !== "string") return false;
  if (!Array.isArray(p["runs"])) return false;
  if (!Array.isArray(p["boards"])) return false;
  if (!Array.isArray(p["scanLog"])) return false;
  const sh = p["sourceHealth"];
  if (sh !== null) {
    if (!sh || typeof sh !== "object" || Array.isArray(sh)) return false;
    const s = /** @type {Record<string, unknown>} */ (sh);
    if (
      !Array.isArray(s["boards"]) ||
      !Array.isArray(s["notes"]) ||
      !s["counts"] ||
      typeof s["counts"] !== "object"
    ) {
      return false;
    }
  }
  const ai = p["aiSort"];
  if (!ai || typeof ai !== "object" || Array.isArray(ai)) return false;
  return true;
}

/**
 * @param {readonly ScanRun[]} runs
 * @param {number} [nowMs]
 * @param {number} [maxHours]
 * @returns {{ state: "none" | "fresh" | "stale" | "failed", hours: number | null, at: string, status: string }}
 */
export function scanFreshness(runs, nowMs = Date.now(), maxHours = SCAN_STALE_HOURS) {
  const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
  const parsed = last ? Date.parse(last.timestamp) : Number.NaN;
  if (!last || Number.isNaN(parsed)) {
    return { state: "none", hours: null, at: "", status: "" };
  }
  const hours = Math.max(0, (nowMs - parsed) / 3_600_000);
  const state = hours > maxHours ? "stale" : last.status !== "completed" ? "failed" : "fresh";
  return { state, hours, at: last.timestamp, status: last.status };
}

/**
 * @param {string | null | undefined} iso
 * @param {number} [nowMs]
 * @returns {string}
 */
export function formatRelativeAge(iso, nowMs = Date.now()) {
  if (!iso) return "None";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "None";
  const diffMin = Math.max(0, Math.round((nowMs - parsed) / 60_000));
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin} min ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return `${diffHr} hr ago`;
  const diffDays = Math.round(diffHr / 24);
  return `${diffDays} ${diffDays === 1 ? "day" : "days"} ago`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Format an ISO date or timestamp as a short local date ("Dec 23").
 * For YYYY-MM-DD date-only strings, format calendar components directly without timezone shift.
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function formatShortDate(iso) {
  if (!iso) return "-";
  const trimmed = String(iso).trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly && dateOnly[2] && dateOnly[3]) {
    const month = Number(dateOnly[2]) - 1;
    const day = Number(dateOnly[3]);
    const label = MONTHS[month];
    if (label && day >= 1 && day <= 31) return `${label} ${day}`;
    return trimmed;
  }
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return trimmed;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/**
 * Format an ISO timestamp as short local date + time ("Dec 23, 6:00 AM").
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function formatShortDateTime(iso) {
  if (!iso) return "-";
  const d = new Date(String(iso).trim());
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Format a provider slug (e.g. "greenhouse", "lever", "ashby") into clean Title Case.
 * @param {string | null | undefined} provider
 * @returns {string}
 */
export function formatProviderLabel(provider) {
  const raw = String(provider || "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (lower === "ats") return "ATS";
  if (lower === "rss") return "RSS";
  if (lower === "api") return "API";
  return raw
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((part) => {
      const p = part.toLowerCase();
      if (p === "api" || p === "ats" || p === "rss") return p.toUpperCase();
      return p.charAt(0).toUpperCase() + p.slice(1);
    })
    .join(" ");
}

/**
 * @param {string} status
 * @returns {string}
 */
export function formatRunStatus(status) {
  const s = String(status || "")
    .trim()
    .toLowerCase();
  if (!s) return "Unknown";
  if (s === "completed") return "Completed";
  if (s === "failed") return "Failed";
  if (s === "partial") return "Partial";
  if (s === "running") return "Running";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * @param {SourceHealthState} state
 * @param {string} [ledgerStatus]
 * @returns {{ label: string, tone: ChipTone }}
 */
export function sourceStateInfo(state, ledgerStatus) {
  if (state === "failing") return { label: "Failing", tone: "warn" };
  if (state === "partial") return { label: "Partly Read", tone: "acc" };
  if (ledgerStatus === "empty") return { label: "OK (0 Postings)", tone: "ok" };
  return { label: "OK", tone: "ok" };
}

/** @type {Readonly<Record<string, readonly [string, string]>>} */
const BOARD_LEDGER_INFO = Object.freeze({
  reachable: ["Answered", ""],
  empty: [
    "Answered, 0 Postings",
    "Two or more empty scans usually mean the company moved job sites. Find their new careers page and update your Portals file.",
  ],
  slug_gone: [
    "Board Not Found",
    "The board was removed or the account expired. Find their new careers page and update your Portals file.",
  ],
  auth: [
    "Access Refused",
    "The board returned HTTP 401 or 403. Check whether it now requires sign-in or blocks automated reads.",
  ],
  network: [
    "Network Error",
    "Usually a one-off timeout. Act only if it repeats on the next scans.",
  ],
  server: [
    "Server Error",
    "The site returned a 5xx error. Act only if it repeats on the next scans.",
  ],
  rate_limit: [
    "Rate Limited",
    "The board throttled requests. Check if it clears on the next daily scan.",
  ],
  unverified_zero: [
    "Unverified Zero",
    "Returned zero postings with no successful HTTP response. Check the latest scan log.",
  ],
  partial: ["Partly Read", "Hit a rate limit or page cap. Some postings may have been skipped."],
  unknown: ["No Usable Answer", "Unknown result. Check the latest scan log for details."],
});

/**
 * @param {JobBoardRow} row
 * @returns {{ label: string, tone: ChipTone, todo: string }}
 */
export function boardStatusInfo(row) {
  if (row.state === "off") {
    return { label: "Turned Off", tone: "ghost", todo: "" };
  }
  if (row.state === "search") {
    return {
      label: "Web Search Only",
      tone: "ghost",
      todo: "No job feed. The daily scan skips it; covered by search queries.",
    };
  }
  if (row.state === "new") {
    return {
      label: "Not Scanned Yet",
      tone: "ghost",
      todo: "Picked up by the next daily scan.",
    };
  }
  const key = row.lastStatus ?? "";
  const entry = Object.hasOwn(BOARD_LEDGER_INFO, key) ? BOARD_LEDGER_INFO[key] : undefined;
  const label = entry ? entry[0] : key || "Unknown";
  const todo = entry ? entry[1] : "Unknown result. Check the latest scan log.";
  const tone = row.state === "bad" ? (key === "partial" || key === "empty" ? "acc" : "warn") : "ok";
  return { label, tone, todo };
}

/**
 * @param {readonly SourceHealthBoard[]} boards
 * @param {SourceHealthFilterId} filter
 * @param {string} query
 * @returns {SourceHealthBoard[]}
 */
export function filterSourceHealth(boards, filter, query) {
  const q = String(query || "")
    .trim()
    .toLowerCase();
  return boards.filter((b) => {
    const matchesFilter =
      filter === "all" ? true : filter === "problems" ? b.state !== "ok" : b.state === filter;
    if (!matchesFilter) return false;
    if (!q) return true;
    return (
      b.name.toLowerCase().includes(q) ||
      b.lastError.toLowerCase().includes(q) ||
      b.ledgerStatus.toLowerCase().includes(q)
    );
  });
}

/**
 * @param {readonly JobBoardRow[]} boards
 * @param {BoardFilterId} filter
 * @param {string} query
 * @returns {JobBoardRow[]}
 */
export function filterJobBoards(boards, filter, query) {
  const q = String(query || "")
    .trim()
    .toLowerCase();
  return boards.filter((b) => {
    const matchesFilter =
      filter === "all" ? true : filter === "on" ? b.state !== "off" : b.state === filter;
    if (!matchesFilter) return false;
    if (!q) return true;
    return [b.name, b.notes, b.provider, b.url].some((v) =>
      String(v || "")
        .toLowerCase()
        .includes(q),
    );
  });
}

/**
 * @param {readonly JobBoardRow[]} boards
 * @returns {{ on: number, bad: number, search: number, off: number, all: number }}
 */
export function countJobBoards(boards) {
  const counts = { on: 0, bad: 0, search: 0, off: 0, all: boards.length };
  for (const b of boards) {
    if (b.state !== "off") counts.on++;
    if (b.state === "bad") counts.bad++;
    else if (b.state === "search") counts.search++;
    else if (b.state === "off") counts.off++;
  }
  return counts;
}

/**
 * Allow only https external URLs without embedding protocol literals in source.
 * @param {string | null | undefined} raw
 * @returns {string}
 */
export function safeExternalUrl(raw) {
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
