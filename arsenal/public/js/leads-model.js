// @ts-check

/**
 * Pure Job leads inbox helpers shared by the browser page and Node unit tests.
 * No DOM access, no network calls, no inline HTML.
 */

/** @typedef {"postings" | "messages" | "onsite"} LeadTabId */
/** @typedef {"posting" | "linkedin_message" | "onsite"} LeadKind */
/** @typedef {"new" | "reviewing" | "saved" | "applied" | "dismissed"} LeadStatus */
/** @typedef {"career_track" | "off_target" | "unsorted"} LeadLane */
/** @typedef {"newest" | "company" | "status"} PostingsSort */
/** @typedef {"all" | "unread" | "inmail"} MessagesFilter */
/** @typedef {"all" | "company" | "boards" | "other"} OnsiteSourceFilter */

/**
 * @typedef {object} JobLeadRecord
 * @property {string} id
 * @property {number} version
 * @property {LeadKind} kind
 * @property {string} company
 * @property {string} role
 * @property {string} location
 * @property {string} region
 * @property {string} source
 * @property {string | null} url
 * @property {LeadStatus} status
 * @property {LeadLane} lane
 * @property {boolean} remoteOk
 * @property {boolean} unread
 * @property {boolean} inmail
 * @property {string} senderName
 * @property {string} messagePreview
 * @property {string | null} postedDate
 * @property {string} notes
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {object} LeadRegionConfig
 * @property {number} version
 * @property {string} label
 * @property {string} terms
 * @property {string[]} parsedTerms
 * @property {string | null} updatedAt
 */

/**
 * @typedef {object} JobLeadsSummary
 * @property {number} totalActiveCount
 * @property {number} postingsCount
 * @property {number} messagesCount
 * @property {number} unreadMessagesCount
 * @property {number} onsiteTotalCount
 * @property {number} onsiteMatchingCount
 * @property {number} savedCount
 * @property {number} reviewingCount
 */

/**
 * @typedef {object} JobLeadsPayload
 * @property {JobLeadRecord[]} leads
 * @property {JobLeadsSummary} summary
 * @property {LeadRegionConfig} regionConfig
 * @property {string} generatedAt
 */

/** @type {readonly LeadTabId[]} */
export const LEAD_TABS = Object.freeze(["postings", "messages", "onsite"]);

/** @type {LeadTabId} */
export const DEFAULT_LEAD_TAB = "postings";

/** @type {Readonly<Record<LeadStatus, string>>} */
export const LEAD_STATUS_LABELS = Object.freeze({
  new: "New",
  reviewing: "Reviewing",
  saved: "Saved",
  applied: "Applied",
  dismissed: "Dismissed",
});

/** @type {Readonly<Record<LeadLane, string>>} */
export const LEAD_LANE_LABELS = Object.freeze({
  career_track: "Career track",
  off_target: "Off-target",
  unsorted: "Not sorted",
});

/** @type {Readonly<Record<LeadKind, string>>} */
export const LEAD_KIND_LABELS = Object.freeze({
  posting: "Posting",
  linkedin_message: "LinkedIn message",
  onsite: "On-site",
});

/** @type {Readonly<Record<LeadStatus, number>>} */
const STATUS_ORDER = Object.freeze({
  saved: 0,
  reviewing: 1,
  new: 2,
  applied: 3,
  dismissed: 4,
});

const MONTH_NAMES = [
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

/**
 * @param {unknown} value
 * @returns {value is LeadTabId}
 */
export function isValidLeadTab(value) {
  return value === "postings" || value === "messages" || value === "onsite";
}

/**
 * @param {LeadTabId} tab
 * @returns {string}
 */
export function hashForLeadTab(tab) {
  return tab === DEFAULT_LEAD_TAB ? "#leads" : `#leads/${tab}`;
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Splits comma- or semicolon-delimited region terms into clean deduplicated tokens.
 * @param {string} raw
 * @returns {string[]}
 */
export function parseRegionTerms(raw) {
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const part of String(raw || "").split(/[,;]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Work mode words. An uppercase two-letter code right after one of these, and followed by a
 * lowercase word, reads as the English word "or" (for example "Remote OR hybrid"), not a state.
 */
const MODE_WORD_BEFORE_RE =
  /(?:^|[^A-Za-z])(?:remote|hybrid|onsite|on-site|office|in-person|in office|fully|flexible|either|from home|wfh)\s+$/i;
const MODE_WORD_BEFORE_COMMA_RE =
  /(?:^|[^A-Za-z])(?:remote|hybrid|onsite|on-site|office|in-person|in office|fully|flexible|either|from home|wfh)\s*,\s*$/i;
const MODE_WORD_AFTER_RE =
  /^\s+(?:remote|hybrid|onsite|on-site|office|in-person|in office|fully|flexible|either|wfh)(?![A-Za-z])/i;

/**
 * Finds an uppercase two-letter state code in a location part.
 * The code must be bounded by the start, whitespace, or , ( / - on the left and by the end,
 * whitespace, or , ) . ! - / on the right. A code that follows a work mode word (or starts the
 * part, or a work mode word followed by a comma) and is followed by a lowercase word is skipped,
 * so "Remote OR hybrid" and "Remote, OR hybrid" do not match OR. After a comma, the code is only
 * skipped when a work mode word also follows it, so "Sweet Home, OR area" still matches OR. The
 * code is only read as "or" when a work mode word follows it, so "WA residents only" matches WA.
 * @param {string} part
 * @param {string} upper
 * @returns {boolean}
 */
function upperStateCodeMatches(part, upper) {
  const re = new RegExp(`(?:^|[\\s,(/\\-])${escapeRegExp(upper)}(?=$|[\\s,).!\\-/])`, "g");
  let match = re.exec(part);
  while (match !== null) {
    const start = match.index + match[0].length - upper.length;
    const before = part.slice(0, start);
    const after = part.slice(start + upper.length);
    const spacedBefore = start === 0 || /\s$/.test(before);
    const conjunction =
      spacedBefore &&
      MODE_WORD_AFTER_RE.test(after) &&
      ((start === 0 && upper === "OR") ||
        (start !== 0 &&
          (MODE_WORD_BEFORE_RE.test(before) || MODE_WORD_BEFORE_COMMA_RE.test(before))));
    if (!conjunction) return true;
    match = re.exec(part);
  }
  return false;
}

/**
 * Matches a lead's location or region field against configured region terms.
 * Empty term list matches every lead.
 * @param {string} location
 * @param {string} region
 * @param {readonly string[]} parsedTerms
 * @returns {boolean}
 */
export function matchesRegionTerms(location, region, parsedTerms) {
  if (parsedTerms.length === 0) return true;
  const locationParts = String(location || "")
    .split(/[;·|]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const regionParts = String(region || "")
    .split(/[;·|,]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (locationParts.length === 0 && regionParts.length === 0) return false;

  for (const term of parsedTerms) {
    const escaped = escapeRegExp(term);
    const wordRe = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i");
    if (regionParts.some((part) => wordRe.test(part))) {
      return true;
    }
    if (/^[a-z]{2}$/i.test(term)) {
      const upper = term.toUpperCase();
      const afterCommaRe = new RegExp(`,\\s*${escaped}(?:$|\\s*(?:[0-9]{5}|[,).!\\-/]|$))`, "i");
      if (
        locationParts.some((part) => upperStateCodeMatches(part, upper) || afterCommaRe.test(part))
      ) {
        return true;
      }
      continue;
    }
    if (locationParts.some((part) => wordRe.test(part))) {
      return true;
    }
  }
  return false;
}

/**
 * Returns a normalized HTTPS URL string or null when unsafe or empty.
 * @param {string | null | undefined} value
 * @returns {string | null}
 */
export function safeExternalUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Classifies a lead's source as "company", "boards", or "other".
 * @param {string} source
 * @param {string | null} url
 * @returns {"company" | "boards" | "other"}
 */
export function classifySourceKind(source, url) {
  const lower = String(source || "").toLowerCase();
  if (/(indeed|glassdoor|linkedin|ziprecruiter|dice|wellfound|builtin)/i.test(lower)) {
    return "boards";
  }
  if (/(company|careers|greenhouse|lever|ashby|workday|direct)/i.test(lower)) {
    return "company";
  }
  if (url) {
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (/(?:^|\.)(indeed|glassdoor|linkedin|ziprecruiter|dice)\.(?:com|org)$/.test(host)) {
        return "boards";
      }
      if (/(?:^|\.)(greenhouse\.io|lever\.co|ashbyhq\.com|myworkdayjobs\.com)$/.test(host)) {
        return "company";
      }
      if (host.includes("craigslist")) {
        return "other";
      }
      return "company";
    } catch {
      return "other";
    }
  }
  return lower ? "other" : "company";
}

/**
 * Formats YYYY-MM-DD as "Dec 21" (or "Dec 21, 2025" when not matching currentYear).
 * @param {string | null | undefined} dateStr
 * @param {number} [currentYear]
 * @returns {string}
 */
export function formatLeadDate(dateStr, currentYear) {
  if (!dateStr) return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return dateStr;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const monthName = MONTH_NAMES[month - 1];
  if (!monthName) return dateStr;
  if (currentYear !== undefined && year !== currentYear) {
    return `${monthName} ${day}, ${year}`;
  }
  return `${monthName} ${day}`;
}

/**
 * @param {JobLeadRecord} lead
 * @param {string} query
 * @returns {boolean}
 */
function matchesSearch(lead, query) {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    lead.company,
    lead.role,
    lead.location,
    lead.region,
    lead.source,
    lead.senderName,
    lead.messagePreview,
    lead.notes,
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(q);
}

/**
 * @param {readonly JobLeadRecord[]} leads
 * @param {{
 *   lanes: ReadonlySet<LeadLane>;
 *   remoteOnly: boolean;
 *   showDismissed: boolean;
 *   query: string;
 *   sort: PostingsSort;
 * }} filters
 * @returns {JobLeadRecord[]}
 */
export function filterPostings(leads, filters) {
  const filtered = leads.filter((lead) => {
    if (lead.kind !== "posting") return false;
    if (!filters.showDismissed && lead.status === "dismissed") return false;
    if (!filters.lanes.has(lead.lane)) return false;
    if (filters.remoteOnly && !lead.remoteOk) return false;
    return matchesSearch(lead, filters.query);
  });

  return [...filtered].sort((a, b) => {
    if (filters.sort === "company") {
      return a.company.localeCompare(b.company) || a.role.localeCompare(b.role);
    }
    if (filters.sort === "status") {
      const diff = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
      if (diff !== 0) return diff;
    }
    const dateA = a.postedDate ?? a.createdAt.slice(0, 10);
    const dateB = b.postedDate ?? b.createdAt.slice(0, 10);
    return dateB.localeCompare(dateA) || b.updatedAt.localeCompare(a.updatedAt);
  });
}

/**
 * @param {readonly JobLeadRecord[]} leads
 * @param {{
 *   filter: MessagesFilter;
 *   showDismissed: boolean;
 *   query: string;
 * }} filters
 * @returns {JobLeadRecord[]}
 */
export function filterMessages(leads, filters) {
  return leads.filter((lead) => {
    if (lead.kind !== "linkedin_message") return false;
    if (!filters.showDismissed && lead.status === "dismissed") return false;
    if (filters.filter === "unread" && !lead.unread) return false;
    if (filters.filter === "inmail" && !lead.inmail) return false;
    return matchesSearch(lead, filters.query);
  });
}

/**
 * @param {readonly JobLeadRecord[]} leads
 * @param {{
 *   sourceFilter: OnsiteSourceFilter;
 *   regionOnly: boolean;
 *   showDismissed: boolean;
 *   query: string;
 * }} filters
 * @param {readonly string[]} parsedTerms
 * @returns {JobLeadRecord[]}
 */
export function filterOnsite(leads, filters, parsedTerms) {
  return leads.filter((lead) => {
    if (lead.kind !== "onsite") return false;
    if (!filters.showDismissed && lead.status === "dismissed") return false;
    if (filters.regionOnly && !matchesRegionTerms(lead.location, lead.region, parsedTerms)) {
      return false;
    }
    if (
      filters.sourceFilter !== "all" &&
      classifySourceKind(lead.source, lead.url) !== filters.sourceFilter
    ) {
      return false;
    }
    return matchesSearch(lead, filters.query);
  });
}

/**
 * Builds the On-site tab label from the configured region label.
 * @param {LeadRegionConfig} regionConfig
 * @returns {string}
 */
export function onsiteTabLabel(regionConfig) {
  const label = regionConfig.label.trim();
  return label ? `On-site (${label})` : "On-site";
}
