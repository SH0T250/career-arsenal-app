// @ts-check

/**
 * Pure, DOM-free state, validation, and formatting helpers for the War Room
 * Interviews page. Tested directly in Node without a browser.
 */

/** @typedef {"scheduled" | "awaiting_outcome" | "passed" | "rejected" | "cancelled"} InterviewOutcome */
/** @typedef {"follow_up_date" | "awaiting_outcome" | "past_scheduled"} FollowUpReason */

/**
 * @typedef {object} LinkedApplicationSummary
 * @property {string} id
 * @property {number} num
 * @property {string} company
 * @property {string} role
 * @property {string} status
 */

/**
 * @typedef {object} InterviewRecord
 * @property {string} id
 * @property {number} version
 * @property {string | null} applicationId
 * @property {LinkedApplicationSummary | null} linkedApplication
 * @property {string} company
 * @property {string} role
 * @property {string} round
 * @property {string} interviewDate
 * @property {string | null} interviewTime
 * @property {number | null} durationMinutes
 * @property {string} location
 * @property {string | null} calendarUrl
 * @property {string | null} meetingUrl
 * @property {InterviewOutcome} outcome
 * @property {string | null} followUpDate
 * @property {string} notes
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {object} FollowUpItem
 * @property {InterviewRecord} interview
 * @property {string} dueDate
 * @property {boolean} overdue
 * @property {FollowUpReason} reason
 */

/**
 * @typedef {object} CalendarDay
 * @property {string} date
 * @property {boolean} isToday
 * @property {InterviewRecord[]} interviews
 * @property {FollowUpItem[]} followUps
 */

/**
 * @typedef {object} InterviewsSummary
 * @property {number} upcomingCount
 * @property {number} nextSevenDaysCount
 * @property {InterviewRecord | null} nextInterview
 * @property {number} awaitingOutcomeCount
 * @property {number} followUpDueCount
 */

/**
 * @typedef {object} InterviewsPayload
 * @property {true} ok
 * @property {string} today
 * @property {InterviewsSummary} summary
 * @property {CalendarDay[]} calendarDays
 * @property {InterviewRecord[]} upcoming
 * @property {FollowUpItem[]} followUps
 * @property {InterviewRecord[]} past
 * @property {InterviewRecord[]} interviews
 * @property {LinkedApplicationSummary[]} applications
 */

/**
 * @typedef {object} InterviewFormValues
 * @property {string} applicationId
 * @property {string} company
 * @property {string} role
 * @property {string} round
 * @property {string} interviewDate
 * @property {string} interviewTime
 * @property {string} durationMinutes
 * @property {string} location
 * @property {string} calendarUrl
 * @property {string} meetingUrl
 * @property {string} outcome
 * @property {string} followUpDate
 * @property {string} notes
 */

/** @type {readonly Readonly<{ id: InterviewOutcome; label: string }>[]} */
export const OUTCOME_OPTIONS = Object.freeze([
  Object.freeze({ id: "scheduled", label: "Scheduled" }),
  Object.freeze({ id: "awaiting_outcome", label: "Awaiting outcome" }),
  Object.freeze({ id: "passed", label: "Passed" }),
  Object.freeze({ id: "rejected", label: "Rejected" }),
  Object.freeze({ id: "cancelled", label: "Cancelled" }),
]);

/** @type {readonly string[]} */
export const ROUND_SUGGESTIONS = Object.freeze([
  "Recruiter Screen",
  "Hiring Manager",
  "Technical Screen",
  "Panel Interview",
  "Final Round",
]);

const VALID_OUTCOMES = new Set(OUTCOME_OPTIONS.map((item) => item.id));
const VALID_REASONS = new Set(["follow_up_date", "awaiting_outcome", "past_scheduled"]);
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_URL_LENGTH = 2048;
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
const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * @param {string} value
 * @returns {boolean}
 */
export function isValidCalendarDate(value) {
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

/**
 * Returns a safe https URL string, or null when empty or invalid.
 * Checks length both before and after URL normalization so percent-encoded
 * Unicode URLs match the server validator.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function safeHttpsUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_URL_LENGTH) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (!parsed.hostname || parsed.username !== "" || parsed.password !== "") return null;
    const normalized = parsed.toString();
    if (normalized.length > MAX_URL_LENGTH) return null;
    return normalized;
  } catch {
    return null;
  }
}

/**
 * @param {unknown} raw
 * @returns {LinkedApplicationSummary | null}
 */
function parseLinkedApplication(raw) {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.id !== "string" ||
    typeof raw.num !== "number" ||
    typeof raw.company !== "string" ||
    typeof raw.role !== "string" ||
    typeof raw.status !== "string"
  ) {
    return null;
  }
  return {
    id: raw.id,
    num: raw.num,
    company: raw.company,
    role: raw.role,
    status: raw.status,
  };
}

/**
 * @param {unknown} raw
 * @returns {InterviewRecord | null}
 */
export function parseInterviewRecord(raw) {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.id !== "string" ||
    typeof raw.version !== "number" ||
    !Number.isInteger(raw.version) ||
    raw.version < 1 ||
    typeof raw.company !== "string" ||
    typeof raw.role !== "string" ||
    typeof raw.round !== "string" ||
    typeof raw.interviewDate !== "string" ||
    !isValidCalendarDate(raw.interviewDate) ||
    typeof raw.location !== "string" ||
    typeof raw.outcome !== "string" ||
    !VALID_OUTCOMES.has(/** @type {InterviewOutcome} */ (raw.outcome)) ||
    typeof raw.notes !== "string" ||
    typeof raw.createdAt !== "string" ||
    typeof raw.updatedAt !== "string"
  ) {
    return null;
  }
  const applicationId =
    raw.applicationId === null || typeof raw.applicationId === "string" ? raw.applicationId : null;
  const linkedApplication =
    raw.linkedApplication === null ? null : parseLinkedApplication(raw.linkedApplication);
  const interviewTime =
    typeof raw.interviewTime === "string" && TIME_RE.test(raw.interviewTime)
      ? raw.interviewTime
      : null;
  const durationMinutes =
    typeof raw.durationMinutes === "number" && Number.isInteger(raw.durationMinutes)
      ? raw.durationMinutes
      : null;
  const followUpDate =
    typeof raw.followUpDate === "string" && isValidCalendarDate(raw.followUpDate)
      ? raw.followUpDate
      : null;
  return {
    id: raw.id,
    version: raw.version,
    applicationId,
    linkedApplication,
    company: raw.company,
    role: raw.role,
    round: raw.round,
    interviewDate: raw.interviewDate,
    interviewTime,
    durationMinutes,
    location: raw.location,
    calendarUrl: safeHttpsUrl(raw.calendarUrl),
    meetingUrl: safeHttpsUrl(raw.meetingUrl),
    outcome: /** @type {InterviewOutcome} */ (raw.outcome),
    followUpDate,
    notes: raw.notes,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

/**
 * @param {unknown} raw
 * @returns {FollowUpItem | null}
 */
function parseFollowUpItem(raw) {
  if (!isRecord(raw)) return null;
  const interview = parseInterviewRecord(raw.interview);
  if (
    interview === null ||
    typeof raw.dueDate !== "string" ||
    !isValidCalendarDate(raw.dueDate) ||
    typeof raw.overdue !== "boolean" ||
    typeof raw.reason !== "string" ||
    !VALID_REASONS.has(raw.reason)
  ) {
    return null;
  }
  return {
    interview,
    dueDate: raw.dueDate,
    overdue: raw.overdue,
    reason: /** @type {FollowUpReason} */ (raw.reason),
  };
}

/**
 * @param {unknown} raw
 * @returns {CalendarDay | null}
 */
function parseCalendarDay(raw) {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.date !== "string" ||
    !isValidCalendarDate(raw.date) ||
    typeof raw.isToday !== "boolean" ||
    !Array.isArray(raw.interviews) ||
    !Array.isArray(raw.followUps)
  ) {
    return null;
  }
  /** @type {InterviewRecord[]} */
  const interviews = [];
  for (const item of raw.interviews) {
    const parsed = parseInterviewRecord(item);
    if (parsed === null) return null;
    interviews.push(parsed);
  }
  /** @type {FollowUpItem[]} */
  const followUps = [];
  for (const item of raw.followUps) {
    const parsed = parseFollowUpItem(item);
    if (parsed === null) return null;
    followUps.push(parsed);
  }
  return {
    date: raw.date,
    isToday: raw.isToday,
    interviews,
    followUps,
  };
}

/**
 * Validates the GET /api/interviews response field by field.
 * @param {unknown} raw
 * @returns {InterviewsPayload | null}
 */
export function parseInterviewsPayload(raw) {
  if (!isRecord(raw) || raw.ok !== true) return null;
  if (typeof raw.today !== "string" || !isValidCalendarDate(raw.today)) return null;
  if (!isRecord(raw.summary)) return null;
  const { upcomingCount, nextSevenDaysCount, awaitingOutcomeCount, followUpDueCount } = raw.summary;
  if (
    typeof upcomingCount !== "number" ||
    typeof nextSevenDaysCount !== "number" ||
    typeof awaitingOutcomeCount !== "number" ||
    typeof followUpDueCount !== "number"
  ) {
    return null;
  }
  const nextInterview =
    raw.summary.nextInterview === null ? null : parseInterviewRecord(raw.summary.nextInterview);
  if (raw.summary.nextInterview !== null && nextInterview === null) return null;

  if (
    !Array.isArray(raw.calendarDays) ||
    !Array.isArray(raw.upcoming) ||
    !Array.isArray(raw.followUps) ||
    !Array.isArray(raw.past) ||
    !Array.isArray(raw.interviews) ||
    !Array.isArray(raw.applications)
  ) {
    return null;
  }

  /** @type {CalendarDay[]} */
  const calendarDays = [];
  for (const entry of raw.calendarDays) {
    const parsed = parseCalendarDay(entry);
    if (parsed === null) return null;
    calendarDays.push(parsed);
  }

  /** @type {InterviewRecord[]} */
  const upcoming = [];
  for (const entry of raw.upcoming) {
    const parsed = parseInterviewRecord(entry);
    if (parsed === null) return null;
    upcoming.push(parsed);
  }

  /** @type {FollowUpItem[]} */
  const followUps = [];
  for (const entry of raw.followUps) {
    const parsed = parseFollowUpItem(entry);
    if (parsed === null) return null;
    followUps.push(parsed);
  }

  /** @type {InterviewRecord[]} */
  const past = [];
  for (const entry of raw.past) {
    const parsed = parseInterviewRecord(entry);
    if (parsed === null) return null;
    past.push(parsed);
  }

  /** @type {InterviewRecord[]} */
  const interviews = [];
  for (const entry of raw.interviews) {
    const parsed = parseInterviewRecord(entry);
    if (parsed === null) return null;
    interviews.push(parsed);
  }

  /** @type {LinkedApplicationSummary[]} */
  const applications = [];
  for (const entry of raw.applications) {
    const parsed = parseLinkedApplication(entry);
    if (parsed === null) return null;
    applications.push(parsed);
  }

  return {
    ok: true,
    today: raw.today,
    summary: {
      upcomingCount,
      nextSevenDaysCount,
      nextInterview,
      awaitingOutcomeCount,
      followUpDueCount,
    },
    calendarDays,
    upcoming,
    followUps,
    past,
    interviews,
    applications,
  };
}

/**
 * Formats YYYY-MM-DD as "Mon, Dec 21".
 * @param {string} dateStr
 * @returns {string}
 */
export function formatShortDate(dateStr) {
  const match = DATE_RE.exec(dateStr);
  if (!match) return dateStr;
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  const weekday = WEEKDAY_NAMES[dt.getUTCDay()] ?? "";
  const month = MONTH_NAMES[dt.getUTCMonth()] ?? "";
  return `${weekday}, ${month} ${dt.getUTCDate()}`;
}

/**
 * Formats YYYY-MM-DD for a calendar day cell header.
 * @param {string} dateStr
 * @returns {{ weekday: string; dayNum: string; month: string }}
 */
export function formatCalendarHeader(dateStr) {
  const match = DATE_RE.exec(dateStr);
  if (!match) return { weekday: "", dayNum: dateStr, month: "" };
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return {
    weekday: WEEKDAY_NAMES[dt.getUTCDay()] ?? "",
    dayNum: String(dt.getUTCDate()),
    month: MONTH_NAMES[dt.getUTCMonth()] ?? "",
  };
}

/**
 * Formats 24-hour HH:MM into "2:30 PM", or returns "Time TBD" when null.
 * @param {string | null} timeStr
 * @returns {string}
 */
export function formatTimeLabel(timeStr) {
  if (!timeStr) return "Time TBD";
  const match = TIME_RE.exec(timeStr);
  if (!match) return timeStr;
  const hours24 = Number(match[1]);
  const minutes = match[2];
  const suffix = hours24 >= 12 ? "PM" : "AM";
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  return `${hours12}:${minutes} ${suffix}`;
}

/**
 * @param {InterviewOutcome} outcome
 * @returns {string}
 */
export function formatOutcomeLabel(outcome) {
  const found = OUTCOME_OPTIONS.find((item) => item.id === outcome);
  return found ? found.label : outcome;
}

/**
 * @param {FollowUpReason} reason
 * @returns {string}
 */
export function formatFollowUpReason(reason) {
  if (reason === "follow_up_date") return "Follow-up reminder";
  if (reason === "awaiting_outcome") return "Awaiting outcome";
  return "Past scheduled date (update outcome)";
}

/**
 * Client-side form validation mirroring server Zod rules.
 * @param {InterviewFormValues} form
 * @returns {{ ok: true; payload: Record<string, unknown> } | { ok: false; message: string }}
 */
export function validateInterviewForm(form) {
  const company = form.company.trim();
  if (!company) return { ok: false, message: "Company is required." };
  if (company.length > 160) {
    return { ok: false, message: "Company must be at most 160 characters." };
  }

  const role = form.role.trim();
  if (!role) return { ok: false, message: "Role is required." };
  if (role.length > 160) return { ok: false, message: "Role must be at most 160 characters." };

  const round = form.round.trim();
  if (!round) return { ok: false, message: "Round is required." };
  if (round.length > 120) return { ok: false, message: "Round must be at most 120 characters." };

  const interviewDate = form.interviewDate.trim();
  if (!isValidCalendarDate(interviewDate)) {
    return { ok: false, message: "Date must be a valid calendar date (YYYY-MM-DD)." };
  }

  const interviewTime = form.interviewTime.trim();
  if (interviewTime !== "" && !TIME_RE.test(interviewTime)) {
    return { ok: false, message: "Time must use 24-hour HH:MM format." };
  }

  /** @type {number | null} */
  let durationMinutes = null;
  const rawDuration = form.durationMinutes.trim();
  if (rawDuration !== "") {
    const parsed = Number(rawDuration);
    if (!Number.isInteger(parsed) || parsed < 5 || parsed > 480) {
      return { ok: false, message: "Duration must be a whole number between 5 and 480 minutes." };
    }
    durationMinutes = parsed;
  }

  const location = form.location.trim();
  if (location.length > 200) {
    return { ok: false, message: "Location must be at most 200 characters." };
  }

  const rawCalendarUrl = form.calendarUrl.trim();
  /** @type {string | null} */
  let calendarUrl = null;
  if (rawCalendarUrl !== "") {
    calendarUrl = safeHttpsUrl(rawCalendarUrl);
    if (calendarUrl === null) {
      return {
        ok: false,
        message: "Calendar link must be a valid https URL with no credentials (max 2048 chars).",
      };
    }
  }

  const rawMeetingUrl = form.meetingUrl.trim();
  /** @type {string | null} */
  let meetingUrl = null;
  if (rawMeetingUrl !== "") {
    meetingUrl = safeHttpsUrl(rawMeetingUrl);
    if (meetingUrl === null) {
      return {
        ok: false,
        message: "Meeting link must be a valid https URL with no credentials (max 2048 chars).",
      };
    }
  }

  if (!VALID_OUTCOMES.has(/** @type {InterviewOutcome} */ (form.outcome))) {
    return { ok: false, message: "Outcome is not valid." };
  }

  const followUpDate = form.followUpDate.trim();
  if (followUpDate !== "" && !isValidCalendarDate(followUpDate)) {
    return { ok: false, message: "Follow-up date must be a valid calendar date (YYYY-MM-DD)." };
  }

  const notes = form.notes.replace(/\r\n?/g, "\n").trimEnd();
  if (notes.length > 4000) {
    return { ok: false, message: "Notes must be at most 4000 characters." };
  }

  return {
    ok: true,
    payload: {
      applicationId: form.applicationId.trim() || null,
      company,
      role,
      round,
      interviewDate,
      interviewTime: interviewTime || null,
      durationMinutes,
      location,
      calendarUrl,
      meetingUrl,
      outcome: form.outcome,
      followUpDate: followUpDate || null,
      notes,
    },
  };
}
