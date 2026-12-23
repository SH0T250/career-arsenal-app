// @ts-check

/**
 * Pure formatting and filtering helpers for the Learn page.
 * No DOM dependency so Node tests import this directly.
 */

/**
 * @typedef {"course" | "reading" | "project" | "practice" | "exam" | "setup"} LearnStepKind
 */

/**
 * @typedef {"" | "planned" | "studying" | "booked" | "passed"} LearnCertStatus
 */

/**
 * @typedef {object} LearnStep
 * @property {string} id
 * @property {string} title
 * @property {string} url
 * @property {LearnStepKind} kind
 * @property {string | null} done
 */

/**
 * @typedef {object} LearnTopic
 * @property {string} id
 * @property {string} name
 * @property {string} why
 * @property {string} addedAt
 * @property {readonly LearnStep[]} steps
 * @property {number} doneCount
 */

/**
 * @typedef {object} LearnNextStep
 * @property {string} topic
 * @property {string} topicName
 * @property {string} id
 * @property {string} title
 * @property {string} url
 * @property {LearnStepKind} kind
 * @property {null} done
 */

/**
 * @typedef {object} LearnSkillGap
 * @property {string} skill
 * @property {number} postings
 * @property {"critical" | "high" | "medium" | "low"} tier
 * @property {boolean} onPath
 */

/**
 * @typedef {object} LearnCert
 * @property {string} id
 * @property {string} name
 * @property {string} issuer
 * @property {string} kind
 * @property {string} cost
 * @property {string} format
 * @property {string} fit
 * @property {string} plan
 * @property {string} url
 * @property {LearnCertStatus} status
 * @property {string | null} statusAt
 */

/**
 * @typedef {object} LearnStudyBlock
 * @property {string} start
 * @property {string} end
 */

/**
 * @typedef {object} LearnPayload
 * @property {readonly LearnTopic[]} topics
 * @property {LearnNextStep | null} next
 * @property {readonly LearnSkillGap[]} gaps
 * @property {readonly LearnCert[]} certs
 * @property {string | null} certsChecked
 * @property {LearnStudyBlock | null} study
 */

/**
 * @typedef {object} AwesomeListItem
 * @property {string} section
 * @property {string} name
 * @property {string} url
 * @property {string} desc
 */

/**
 * @typedef {object} AwesomeIndexPayload
 * @property {string | null} at
 * @property {string} [source]
 * @property {readonly AwesomeListItem[]} lists
 * @property {boolean} [stale]
 * @property {string} [error]
 * @property {boolean} [loading]
 */

/** @typedef {"all" | "free" | "proctored"} CertFilter */

/** @type {Readonly<Record<string, string>>} */
export const KIND_LABEL = Object.freeze({
  course: "Course",
  reading: "Reading",
  project: "Project",
  practice: "Practice",
  exam: "Exam",
  setup: "Setup",
});

/** @type {Readonly<Record<string, readonly [string, string]>>} */
export const CERT_KIND = Object.freeze({
  free: /** @type {const} */ (["ok", "Free"]),
  course: /** @type {const} */ (["acc", "Low-cost course"]),
  proctored: /** @type {const} */ (["warn", "Proctored exam"]),
});

/** @type {readonly (readonly [LearnCertStatus, string])[]} */
export const CERT_STATUS = Object.freeze([
  /** @type {const} */ (["", "Not started"]),
  /** @type {const} */ (["planned", "Planned"]),
  /** @type {const} */ (["studying", "Studying"]),
  /** @type {const} */ (["booked", "Exam booked"]),
  /** @type {const} */ (["passed", "Passed"]),
]);

/** @type {readonly (readonly [CertFilter, string])[]} */
export const CERT_FILTERS = Object.freeze([
  /** @type {const} */ (["all", "All"]),
  /** @type {const} */ (["free", "Free and low cost"]),
  /** @type {const} */ (["proctored", "Proctored exams"]),
]);

const DEFAULT_AWESOME_SECTIONS = new Set(["Learn", "Business", "Work"]);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Formats 24-hour "HH:MM" into 12-hour clock like "7:30 PM" or "8 AM".
 * @param {string} hm
 * @returns {string}
 */
export function formatTime12(hm) {
  const parts = String(hm || "").split(":");
  const h = Number(parts[0]);
  const m = Number(parts[1] ?? "0");
  if (!Number.isFinite(h) || h < 0 || h > 23) return String(hm || "");
  const h12 = ((h + 11) % 12) + 1;
  const suffix = h < 12 ? "AM" : "PM";
  const mins = Number.isFinite(m) && m > 0 ? `:${String(m).padStart(2, "0")}` : "";
  return `${h12}${mins} ${suffix}`;
}

/**
 * Formats a YYYY-MM-DD or ISO date string into a short label like "Dec 10".
 * @param {string | null | undefined} value
 * @returns {string}
 */
export function formatShortDate(value) {
  if (!value) return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return "";
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  const month = MONTHS[monthIdx];
  if (!month || !Number.isFinite(day) || day < 1 || day > 31) return "";
  return `${month} ${day}`;
}

/**
 * Filters certifications by the segmented toggle.
 * @param {readonly LearnCert[]} certs
 * @param {CertFilter} filter
 * @returns {LearnCert[]}
 */
export function filterCerts(certs, filter) {
  if (filter === "free") return certs.filter((c) => c.kind !== "proctored");
  if (filter === "proctored") return certs.filter((c) => c.kind === "proctored");
  return [...certs];
}

/**
 * Filters awesome lists matching the live dashboard behavior:
 * - Empty query: Learn, Business, and Work sections
 * - Non-empty query: every whitespace-separated word must appear in name, desc, or section
 * @param {readonly AwesomeListItem[]} lists
 * @param {string} query
 * @param {number} [limit]
 * @returns {{ totalHits: number; shown: AwesomeListItem[]; isFiltered: boolean }}
 */
export function filterAwesomeLists(lists, query, limit = 40) {
  const words = String(query || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const hits =
    words.length > 0
      ? lists.filter((item) => {
          const text = `${item.name} ${item.desc} ${item.section}`.toLowerCase();
          return words.every((w) => text.includes(w));
        })
      : lists.filter((item) => DEFAULT_AWESOME_SECTIONS.has(item.section));
  return {
    totalHits: hits.length,
    shown: hits.slice(0, limit),
    isFiltered: words.length > 0,
  };
}

/**
 * Picks the default open topic id: first topic with undone steps, or first topic, or "".
 * @param {readonly LearnTopic[]} topics
 * @returns {string}
 */
export function defaultOpenTopicId(topics) {
  const incomplete = topics.find((t) => t.doneCount < t.steps.length);
  if (incomplete) return incomplete.id;
  return topics[0]?.id ?? "";
}

/**
 * Checks that a URL uses the HTTPS scheme before rendering it as an anchor href.
 * @param {string | null | undefined} url
 * @returns {string}
 */
export function safeExternalHref(url) {
  if (typeof url !== "string" || !url) return "";
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.href : "";
  } catch {
    return "";
  }
}
