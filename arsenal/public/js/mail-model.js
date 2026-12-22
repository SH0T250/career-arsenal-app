// @ts-check

/**
 * Pure data helpers for the War Room Email sweep page.
 * No DOM access here, so Node unit tests import this module directly.
 */

/** @typedef {"action" | "replies" | "confirm" | "outreach" | "gig"} MailTabId */
/** @typedef {"action" | "reply" | "confirmation" | "outreach" | "gig"} MailItemKind */
/** @typedef {"interview" | "rejection" | "recruiter" | "other"} MailReplyKind */
/** @typedef {"awaiting_you" | "replied" | "you_sent" | "none"} MailOutreachState */
/** @typedef {"ok" | "gap" | "new"} MailConfirmViewState */

/**
 * @typedef {object} MailItem
 * @property {string} id
 * @property {number} version
 * @property {MailItemKind} kind
 * @property {number | null} appNum
 * @property {string | null} eventDate
 * @property {string} who
 * @property {string} firm
 * @property {string} role
 * @property {string} channel
 * @property {string} title
 * @property {string} detail
 * @property {MailReplyKind | ""} replyKind
 * @property {MailOutreachState | ""} outreachState
 * @property {"ok" | "gap" | ""} confirmState
 * @property {boolean} done
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {object} MailAppRef
 * @property {string} id
 * @property {number} num
 * @property {string} company
 * @property {string} role
 * @property {string | null} statusId
 * @property {string} statusLabel
 * @property {string | null} appliedDate
 * @property {string} date
 */

/**
 * @typedef {object} MailMeta
 * @property {number} version
 * @property {string | null} scannedAt
 * @property {Record<string, number>} labels
 * @property {string} notes
 * @property {string} updatedAt
 */

/**
 * @typedef {object} MailSummary
 * @property {number} needsAction
 * @property {number} overdueAction
 * @property {number} doneAction
 * @property {number} repliesTotal
 * @property {number} recruitersWaiting
 * @property {number} recruitersTotal
 * @property {number} confirmedOk
 * @property {number} confirmedTotal
 * @property {number} confirmationGaps
 * @property {number} confirmationUnscanned
 * @property {number} gigTotal
 */

/**
 * @typedef {object} MailPayload
 * @property {true} ok
 * @property {string} today
 * @property {MailMeta} meta
 * @property {MailItem[]} items
 * @property {MailAppRef[]} applications
 * @property {MailSummary} summary
 */

/**
 * @typedef {object} ConfirmationRow
 * @property {number} appNum
 * @property {MailAppRef | null} app
 * @property {MailItem | null} item
 * @property {MailConfirmViewState} state
 * @property {string} detail
 * @property {boolean} duplicateNum
 */

/** @type {readonly MailTabId[]} */
export const MAIL_TABS = Object.freeze(["action", "replies", "confirm", "outreach", "gig"]);

/** @type {MailTabId} */
export const DEFAULT_MAIL_TAB = "action";

/** @type {Readonly<Record<MailTabId, string>>} */
export const MAIL_TAB_LABELS = Object.freeze({
  action: "Needs action",
  replies: "Replies",
  confirm: "Confirmations",
  outreach: "Recruiters",
  gig: "Gig platforms",
});

/** @type {Readonly<Record<MailReplyKind, { tone: "acc" | "ok" | "warn" | "ghost"; label: string }>>} */
export const MAIL_REPLY_META = Object.freeze({
  interview: Object.freeze({ tone: "acc", label: "Interview" }),
  rejection: Object.freeze({ tone: "ghost", label: "Rejected" }),
  recruiter: Object.freeze({ tone: "ok", label: "Recruiter" }),
  other: Object.freeze({ tone: "ghost", label: "Reply" }),
});

/** @type {Readonly<Record<MailOutreachState, { tone: "acc" | "ok" | "warn" | "ghost"; label: string }>>} */
export const MAIL_OUTREACH_META = Object.freeze({
  awaiting_you: Object.freeze({ tone: "warn", label: "Waiting on you" }),
  replied: Object.freeze({ tone: "ok", label: "You replied" }),
  you_sent: Object.freeze({ tone: "acc", label: "You wrote first" }),
  none: Object.freeze({ tone: "ghost", label: "No reply seen" }),
});

/** @type {Readonly<Record<MailConfirmViewState, { tone: "acc" | "ok" | "warn" | "ghost"; label: string }>>} */
export const MAIL_CONFIRM_META = Object.freeze({
  ok: Object.freeze({ tone: "ok", label: "Found" }),
  gap: Object.freeze({ tone: "warn", label: "Not found" }),
  new: Object.freeze({ tone: "ghost", label: "Not scanned" }),
});

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTHS = Object.freeze([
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
]);

const APPLIED_FAMILY_IDS = new Set([
  "applied",
  "responded",
  "assessment",
  "interview",
  "offer",
  "hired",
  "rejected",
]);

/**
 * @param {unknown} value
 * @returns {value is MailTabId}
 */
export function isValidMailTab(value) {
  return typeof value === "string" && MAIL_TABS.includes(/** @type {MailTabId} */ (value));
}

/**
 * @param {MailTabId} tab
 * @returns {string}
 */
export function hashForMailTab(tab) {
  return tab === DEFAULT_MAIL_TAB ? "#mail" : `#mail/${tab}`;
}

/**
 * @param {string | null | undefined} value
 * @returns {string}
 */
export function shortDate(value) {
  if (!value) return "";
  const dayPart = value.slice(0, 10);
  const match = ISO_DAY_RE.exec(dayPart);
  if (!match) return value;
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  const month = MONTHS[monthIdx];
  if (!month || !Number.isFinite(day)) return value;
  return `${month} ${day}`;
}

/**
 * @param {string} isoDay
 * @param {string} today
 * @returns {string}
 */
export function relativeDay(isoDay, today) {
  const m1 = ISO_DAY_RE.exec(isoDay);
  const m2 = ISO_DAY_RE.exec(today);
  if (!m1 || !m2) return shortDate(isoDay);
  const d1 = Date.UTC(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]));
  const d2 = Date.UTC(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]));
  const diff = Math.round((d1 - d2) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff > 1 && diff <= 6) return `In ${diff} days`;
  return shortDate(isoDay);
}

/**
 * Groups an action item matching the War Room Email sweep layout:
 * Coming up (rank 0), No date (rank 1), Past due (rank 2), Done (rank 3).
 *
 * @param {MailItem} item
 * @param {string} today
 * @returns {{ rank: number; label: "Coming up" | "No date" | "Past due" | "Done" }}
 */
export function actionGroup(item, today) {
  if (item.done) return { rank: 3, label: "Done" };
  if (!item.eventDate || !ISO_DAY_RE.test(item.eventDate)) {
    return { rank: 1, label: "No date" };
  }
  if (item.eventDate < today) {
    return { rank: 2, label: "Past due" };
  }
  return { rank: 0, label: "Coming up" };
}

/**
 * @param {readonly MailItem[]} items
 * @param {string} today
 * @param {boolean} [includeDone]
 * @returns {MailItem[]}
 */
export function sortMailActions(items, today, includeDone = false) {
  return items
    .filter((item) => item.kind === "action" && (includeDone || !item.done))
    .slice()
    .sort((a, b) => {
      const ga = actionGroup(a, today);
      const gb = actionGroup(b, today);
      if (ga.rank !== gb.rank) return ga.rank - gb.rank;
      if (ga.rank === 0) {
        return (a.eventDate ?? "").localeCompare(b.eventDate ?? "") || a.id.localeCompare(b.id);
      }
      if (ga.rank === 2) {
        return (b.eventDate ?? "").localeCompare(a.eventDate ?? "") || a.id.localeCompare(b.id);
      }
      return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
    });
}

/**
 * @param {readonly MailItem[]} items
 * @returns {MailItem[]}
 */
export function sortMailReplies(items) {
  return items
    .filter((item) => item.kind === "reply")
    .slice()
    .sort(
      (a, b) =>
        (b.eventDate ?? "").localeCompare(a.eventDate ?? "") ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.id.localeCompare(b.id),
    );
}

/**
 * @param {readonly MailItem[]} items
 * @returns {MailItem[]}
 */
export function sortMailOutreach(items) {
  return items
    .filter((item) => item.kind === "outreach")
    .slice()
    .sort(
      (a, b) =>
        (b.eventDate ?? "").localeCompare(a.eventDate ?? "") ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.id.localeCompare(b.id),
    );
}

/**
 * @param {readonly MailItem[]} items
 * @returns {MailItem[]}
 */
export function sortMailGig(items) {
  return items
    .filter((item) => item.kind === "gig")
    .slice()
    .sort(
      (a, b) =>
        a.who.localeCompare(b.who) ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.id.localeCompare(b.id),
    );
}

/**
 * @param {MailAppRef} app
 * @returns {boolean}
 */
export function isAppliedFamilyApp(app) {
  if (app.statusId && APPLIED_FAMILY_IDS.has(app.statusId.toLowerCase())) return true;
  return APPLIED_FAMILY_IDS.has(app.statusLabel.trim().toLowerCase());
}

const DUPLICATE_NOTE = "Duplicate tracker number; open Applications to disambiguate.";

/**
 * Joins tracked applications against logged confirmation items.
 * Gaps sort first, then Not scanned, then Found, matching the War Room layout.
 *
 * @param {readonly MailItem[]} items
 * @param {readonly MailAppRef[]} applications
 * @returns {ConfirmationRow[]}
 */
export function buildConfirmationRows(items, applications) {
  /** @type {Map<number, MailItem>} */
  const byAppNum = new Map();
  for (const item of items) {
    if (item.kind === "confirmation" && item.appNum !== null) {
      byAppNum.set(item.appNum, item);
    }
  }

  /** @type {Record<MailConfirmViewState, number>} */
  const rank = { gap: 0, new: 1, ok: 2 };
  /** @type {Set<number>} */
  const seenNums = new Set();
  /** @type {ConfirmationRow[]} */
  const rows = [];

  /** @type {Map<number, number>} */
  const numCounts = new Map();
  for (const app of applications) {
    numCounts.set(app.num, (numCounts.get(app.num) ?? 0) + 1);
  }
  const appliedApps = applications.filter((app) => isAppliedFamilyApp(app));

  for (const app of appliedApps) {
    const isDuplicateNum = (numCounts.get(app.num) ?? 0) > 1;
    seenNums.add(app.num);
    // A saved confirmation for a shared tracker number still shows on both rows,
    // so the user can see, edit, or delete it. Mark found / Mark gap stay off
    // for shared numbers because the row cannot tell which application it is.
    const rec = byAppNum.get(app.num) ?? null;
    if (!rec) {
      rows.push({
        appNum: app.num,
        app,
        item: null,
        state: "new",
        detail: isDuplicateNum
          ? "Duplicate tracker number; open Applications to disambiguate."
          : "Applied after the last email sweep, or not checked yet.",
        duplicateNum: isDuplicateNum,
      });
    } else if (rec.confirmState === "gap") {
      const gapDetail = rec.detail || "No confirmation email found.";
      rows.push({
        appNum: app.num,
        app,
        item: rec,
        state: "gap",
        detail: isDuplicateNum ? gapDetail + " · " + DUPLICATE_NOTE : gapDetail,
        duplicateNum: isDuplicateNum,
      });
    } else {
      const parts = [rec.eventDate ? shortDate(rec.eventDate) : "", rec.who, rec.detail].filter(
        Boolean,
      );
      if (isDuplicateNum) parts.push(DUPLICATE_NOTE);
      rows.push({
        appNum: app.num,
        app,
        item: rec,
        state: "ok",
        detail: parts.join(" · "),
        duplicateNum: isDuplicateNum,
      });
    }
  }

  // Keep any logged confirmation rows whose application number is not currently in the tracker.
  for (const [appNum, rec] of byAppNum.entries()) {
    if (seenNums.has(appNum)) continue;
    const state = rec.confirmState === "gap" ? "gap" : "ok";
    const detail =
      state === "gap"
        ? rec.detail || "No confirmation email found."
        : [rec.eventDate ? shortDate(rec.eventDate) : "", rec.who, rec.detail]
            .filter(Boolean)
            .join(" · ");
    rows.push({
      appNum,
      app: null,
      item: rec,
      state,
      detail,
      duplicateNum: false,
    });
  }

  return rows.sort((a, b) => {
    if (rank[a.state] !== rank[b.state]) return rank[a.state] - rank[b.state];
    const dateA = a.app?.appliedDate || a.app?.date || a.item?.eventDate || "";
    const dateB = b.app?.appliedDate || b.app?.date || b.item?.eventDate || "";
    return dateB.localeCompare(dateA) || b.appNum - a.appNum;
  });
}

/**
 * @template T
 * @param {readonly T[]} list
 * @param {string} query
 * @param {(entry: T) => readonly (string | number | null | undefined)[]} fields
 * @returns {T[]}
 */
export function filterMailList(list, query, fields) {
  const needle = query.trim().toLowerCase();
  if (!needle) return list.slice();
  return list.filter((entry) =>
    fields(entry).some((val) => val != null && String(val).toLowerCase().includes(needle)),
  );
}

/**
 * @param {Record<string, number>} labels
 * @returns {string}
 */
export function formatLabelsFooter(labels) {
  const parts = Object.entries(labels)
    .filter(([k, n]) => k.trim() !== "" && Number.isFinite(n))
    .map(([k, n]) => `${k} ${n}`);
  if (parts.length === 0) return "";
  return `Mailbox labels as of the last sweep: ${parts.join(" · ")}.`;
}

/** Limits shared with the server schema for mailbox labels. */
export const MAX_LABELS = 20;
export const MAX_LABEL_NAME = 60;

/**
 * Returns a clear message when parsed labels exceed the saved limits, or null.
 * The server rejects the same cases instead of silently dropping labels.
 *
 * @param {Record<string, number>} labels
 * @returns {string | null}
 */
export function labelLimitError(labels) {
  const names = Object.keys(labels);
  if (
    names.some((name) => name === "__proto__" || name === "constructor" || name === "prototype")
  ) {
    return "That mailbox label name is not allowed.";
  }
  if (names.some((name) => name.length > MAX_LABEL_NAME)) {
    return "Mailbox label names must be " + String(MAX_LABEL_NAME) + " characters or fewer.";
  }
  if (names.length > MAX_LABELS) {
    return (
      "Use " +
      String(MAX_LABELS) +
      " mailbox labels or fewer (you entered " +
      String(names.length) +
      ")."
    );
  }
  return null;
}

/**
 * Parses "Action: 3, Replies: 4" into { Action: 3, Replies: 4 }.
 *
 * @param {string} raw
 * @returns {{ labels: Record<string, number>; error: string | null }}
 */
export function parseLabelsText(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return { labels: {}, error: null };
  // A null prototype keeps a label literally named __proto__ as an own entry,
  // so the limit check sees it instead of silently dropping it.
  /** @type {Record<string, number>} */
  const labels = Object.create(null);
  const chunks = trimmed.split(/[,\n]+/);
  for (const chunk of chunks) {
    const part = chunk.trim();
    if (!part) continue;
    const sep = part.lastIndexOf(":");
    if (sep <= 0) {
      return {
        labels: {},
        error: `Label "${part}" must use "Name: count" format, for example "Action: 3".`,
      };
    }
    const name = part.slice(0, sep).trim();
    const countText = part.slice(sep + 1).trim();
    const count = Number(countText);
    if (!name || !countText || !Number.isInteger(count) || count < 0 || count > 999_999) {
      return {
        labels: {},
        error: `Label "${part}" needs a non-negative whole number count.`,
      };
    }
    labels[name] = count;
  }
  return { labels, error: null };
}

/**
 * @param {Record<string, number>} labels
 * @returns {string}
 */
export function serializeLabelsText(labels) {
  return Object.entries(labels)
    .map(([k, n]) => `${k}: ${n}`)
    .join(", ");
}
