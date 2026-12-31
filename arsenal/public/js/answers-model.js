// @ts-check

/**
 * Pure display helpers and static EEO guide data for the Answers page.
 * Imported by both browser code and Node unit tests.
 */

/**
 * @typedef {object} AnswerWhere
 * @property {number | null} row
 * @property {string | null} company
 * @property {string} date
 */

/**
 * @typedef {object} AnswerEntry
 * @property {string} id
 * @property {string} question
 * @property {string | null} topic
 * @property {string} answer
 * @property {"saved" | "needed" | "review"} status
 * @property {"user" | "agent"} source
 * @property {AnswerWhere[]} where
 * @property {string} at
 */

/**
 * @typedef {object} StandingAnswer
 * @property {string} topic
 * @property {string} question
 * @property {string} answer
 * @property {boolean} eeo
 */

/**
 * @typedef {object} LearnedAnswerCount
 * @property {string} answer
 * @property {number} count
 */

/**
 * @typedef {object} LearnedSeen
 * @property {number | null} report
 * @property {string} company
 * @property {string | null} date
 */

/**
 * @typedef {object} LearnedQuestion
 * @property {string} key
 * @property {string | null} topic
 * @property {string} question
 * @property {string[]} wordings
 * @property {LearnedAnswerCount[]} answers
 * @property {number} blank
 * @property {number} count
 * @property {LearnedSeen[]} seen
 * @property {boolean} covered
 * @property {boolean} mixed
 */

/**
 * @typedef {object} AnswerBankPayload
 * @property {{ can: string[], ask: string[], never: string[] }} rules
 * @property {StandingAnswer[]} standing
 * @property {AnswerEntry[]} saved
 * @property {AnswerEntry[]} needed
 * @property {AnswerEntry[]} review
 * @property {LearnedQuestion[]} learned
 */

/** @typedef {"open" | "all"} LearnedFilter */

/**
 * Plain-English guide to voluntary EEO self-ID questions. General US rules, not legal advice.
 * @type {readonly { title: string, body: string }[]}
 */
export const EEO_GUIDE_ITEMS = Object.freeze([
  Object.freeze({
    title: "What EEO is",
    body: "EEO stands for Equal Employment Opportunity. Federal law bars hiring decisions based on race, color, religion, sex, national origin, age, disability or veteran status. The self-ID questions are how the government checks that companies follow it.",
  }),
  Object.freeze({
    title: "Why they ask",
    body: "Private employers with 100 or more employees, and federal contractors with 50 or more, report the demographics of their workforce to the government every year. Federal contractors also have to track who applies and who gets hired. Plenty of smaller companies ask anyway because their applicant system has the questions built in.",
  }),
  Object.freeze({
    title: "Who sees your answers",
    body: "Answering is voluntary. The answers are stored apart from your application, recruiters and hiring managers are not supposed to see them, and using them to decide on you is illegal. Choosing not to answer carries no penalty.",
  }),
  Object.freeze({
    title: "Veteran status: where answering can help",
    body: 'Federal contractors set hiring goals for protected veterans, so saying yes can get your application a closer look. You count as a protected veteran if you are a disabled veteran, were discharged in the last 3 years, served on active duty during a war or a campaign with a badge, or earned an Armed Forces Service Medal. If none of those fit, answer "not a protected veteran".',
  }),
  Object.freeze({
    title: "Disability: where answering can help",
    body: "Federal contractors also aim for at least 7% of their workforce to be people with disabilities, and they ask with a standard government form (CC-305): yes, no, or I don't wish to answer. A yes never obligates you to explain anything. Asking for an accommodation is a separate conversation you choose to start.",
  }),
  Object.freeze({
    title: "Race, ethnicity and gender",
    body: 'These are used only for the reports, and answering brings no direct benefit or harm to your application. Many forms ask "Hispanic or Latino?" as its own question before race because the government counts ethnicity apart from race; newer forms may combine the two.',
  }),
]);

/** @type {readonly string[]} */
export const EEO_HOW_ITEMS = Object.freeze([
  'Answer truthfully or choose "Prefer not to answer". Both are fine. Never give a false answer.',
  "If you are a protected veteran or have a disability, answering yes is the one case where it can help.",
  'If neither applies to you, "No" and "Prefer not to answer" come out the same.',
  'Your current setting is "Prefer not to answer" on all of them. To change one, add it under Your answers; that wins on every form from then on.',
]);

/**
 * Formats an ISO date or YYYY-MM-DD calendar date as "Mon D" without shifting local days.
 *
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function formatShortDate(iso) {
  if (!iso) return "";
  let date;
  const bare = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (bare) {
    date = new Date(Number(bare[1]), Number(bare[2]) - 1, Number(bare[3]));
  } else {
    date = new Date(iso);
  }
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/**
 * Summarizes where an agent-logged question was seen (up to 3 occurrences).
 *
 * @param {readonly AnswerWhere[] | null | undefined} where
 * @returns {string}
 */
export function formatSeenWhere(where) {
  if (!Array.isArray(where) || where.length === 0) return "";
  return where
    .filter(Boolean)
    .slice(0, 3)
    .map((item) => {
      const parts = [];
      if (item.company) parts.push(item.company);
      if (item.row) parts.push(`#${item.row}`);
      return parts.join(" ");
    })
    .filter(Boolean)
    .join(", ");
}

/**
 * Filters learned questions by the active toggle ("open" shows only uncovered questions).
 *
 * @param {readonly LearnedQuestion[]} learned
 * @param {LearnedFilter} filter
 * @returns {LearnedQuestion[]}
 */
export function filterLearnedQuestions(learned, filter) {
  if (filter === "open") {
    return learned.filter((item) => !item.covered);
  }
  return [...learned];
}

/**
 * Computes KPI tile counts from an AnswerBankPayload.
 *
 * @param {AnswerBankPayload} bank
 * @returns {{ openCount: number, savedCount: number, standingCount: number, learnedCount: number, learnedOpenCount: number }}
 */
export function computeAnswerCounts(bank) {
  const openCount = bank.needed.length + bank.review.length;
  const learnedOpenCount = bank.learned.filter((item) => !item.covered).length;
  return {
    openCount,
    savedCount: bank.saved.length,
    standingCount: bank.standing.length,
    learnedCount: bank.learned.length,
    learnedOpenCount,
  };
}
