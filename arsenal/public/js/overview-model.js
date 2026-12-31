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
 * @property {OverviewPulse} pulse
 * @property {OverviewFlow} flow
 * @property {OverviewWeekly} weekly
 * @property {OverviewInsight[]} insights
 * @property {OverviewBoard} board
 * @property {OverviewNextAction[]} nextActions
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
  if (!isValidOverviewPulse(d.pulse)) return false;
  if (!isValidOverviewFlow(d.flow)) return false;
  if (!isValidOverviewWeekly(d.weekly)) return false;
  if (!Array.isArray(d.insights) || !d.insights.every(isValidOverviewInsight)) return false;
  if (!isValidOverviewBoard(d.board)) return false;
  if (!Array.isArray(d.nextActions) || !d.nextActions.every(isValidOverviewNextAction))
    return false;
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

// ---------------------------------------------------------------------------
// Overview parity Part 1: welcome line, status lights, "Needs you now" chips,
// and KPI sparkline geometry. Pure functions, no DOM.
// ---------------------------------------------------------------------------

/**
 * @typedef {"ok" | "warn" | "stale" | "idle"} OverviewLightState
 */

/**
 * @typedef {object} OverviewPulse
 * @property {string} today
 * @property {string} generatedAt
 * @property {{ state: OverviewLightState, at: string | null, status: string | null, ageHours: number | null }} scan
 * @property {{ state: OverviewLightState, at: string | null, ageHours: number | null, openActions: number }} mail
 * @property {{ state: OverviewLightState, pending: number, approved: number, total: number }} ready
 * @property {{ state: OverviewLightState, upcoming: number, nextSevenDays: number, soon: number, soonToday: number, soonTomorrow: number, followUpsDue: number, followUpsOverdue: number, next: { company: string, date: string, time: string | null } | null }} interviews
 * @property {{ unreadMessages: number }} leads
 * @property {{ days: string[], active: number[], interviews: number[], recent: number[], scored: number[] }} sparks
 */

/**
 * @typedef {object} OverviewStatusLight
 * @property {string} key
 * @property {string} label
 * @property {string} detail
 * @property {OverviewLightState} state
 * @property {string} stateLabel
 * @property {string} href
 */

/**
 * @typedef {object} OverviewAlertChip
 * @property {string} key
 * @property {string} label
 * @property {string} href
 * @property {"now" | "soon" | "info"} level
 */

const LIGHT_STATES = new Set(["ok", "warn", "stale", "idle"]);
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isNullableAge(value) {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isNullableString(value) {
  return value === null || typeof value === "string";
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isSeries(value) {
  return Array.isArray(value) && value.length === 14 && value.every(isNonNegInt);
}

/**
 * @param {unknown} value
 * @returns {value is OverviewPulse}
 */
export function isValidOverviewPulse(value) {
  if (typeof value !== "object" || value === null) return false;
  const p = /** @type {Record<string, any>} */ (value);
  if (typeof p.today !== "string" || !ISO_DAY_RE.test(p.today)) return false;
  if (typeof p.generatedAt !== "string") return false;
  const scan = p.scan;
  if (
    typeof scan !== "object" ||
    scan === null ||
    !LIGHT_STATES.has(scan.state) ||
    !isNullableString(scan.at) ||
    !isNullableString(scan.status) ||
    !isNullableAge(scan.ageHours)
  ) {
    return false;
  }
  const mail = p.mail;
  if (
    typeof mail !== "object" ||
    mail === null ||
    !LIGHT_STATES.has(mail.state) ||
    !isNullableString(mail.at) ||
    !isNullableAge(mail.ageHours) ||
    !isNonNegInt(mail.openActions)
  ) {
    return false;
  }
  const ready = p.ready;
  if (
    typeof ready !== "object" ||
    ready === null ||
    !LIGHT_STATES.has(ready.state) ||
    !isNonNegInt(ready.pending) ||
    !isNonNegInt(ready.approved) ||
    !isNonNegInt(ready.total)
  ) {
    return false;
  }
  const iv = p.interviews;
  if (
    typeof iv !== "object" ||
    iv === null ||
    !LIGHT_STATES.has(iv.state) ||
    !isNonNegInt(iv.upcoming) ||
    !isNonNegInt(iv.nextSevenDays) ||
    !isNonNegInt(iv.soon) ||
    !isNonNegInt(iv.soonToday) ||
    !isNonNegInt(iv.soonTomorrow) ||
    !isNonNegInt(iv.followUpsDue) ||
    !isNonNegInt(iv.followUpsOverdue) ||
    !(
      iv.next === null ||
      (typeof iv.next === "object" &&
        typeof iv.next.company === "string" &&
        typeof iv.next.date === "string" &&
        isNullableString(iv.next.time))
    )
  ) {
    return false;
  }
  const leads = p.leads;
  if (typeof leads !== "object" || leads === null || !isNonNegInt(leads.unreadMessages)) {
    return false;
  }
  const sparks = p.sparks;
  if (
    typeof sparks !== "object" ||
    sparks === null ||
    !Array.isArray(sparks.days) ||
    sparks.days.length !== 14 ||
    !sparks.days.every((/** @type {unknown} */ d) => typeof d === "string" && ISO_DAY_RE.test(d)) ||
    !isSeries(sparks.active) ||
    !isSeries(sparks.interviews) ||
    !isSeries(sparks.recent) ||
    !isSeries(sparks.scored)
  ) {
    return false;
  }
  return true;
}

/**
 * @param {number} n
 * @param {string} one
 * @param {string} [many]
 * @returns {string}
 */
export function pluralize(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Plain-English age such as "Just now", "3 hr ago", or "2 days ago".
 *
 * @param {number | null} hours
 * @returns {string}
 */
export function formatAge(hours) {
  if (hours === null || !Number.isFinite(hours)) return "";
  if (hours < 1) {
    const minutes = Math.round(hours * 60);
    if (minutes >= 60) return "1 hr ago";
    return minutes <= 1 ? "Just now" : `${minutes} min ago`;
  }
  if (hours < 48) return `${Math.round(hours)} hr ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/**
 * "Dec 24" from a YYYY-MM-DD day or an ISO timestamp's date part.
 *
 * @param {string | null} value
 * @returns {string}
 */
export function formatShortDay(value) {
  if (typeof value !== "string") return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!m) return "";
  const month = MONTHS[Number(m[2]) - 1];
  return month ? `${month} ${Number(m[3])}` : "";
}

/**
 * Whole calendar days from one YYYY-MM-DD day to another.
 *
 * @param {string} from
 * @param {string} to
 * @returns {number}
 */
export function dayGap(from, to) {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

/**
 * @param {string} today
 * @param {string} date
 * @returns {string}
 */
export function relativeDay(today, date) {
  const gap = dayGap(today, date);
  if (gap === 0) return "today";
  if (gap === 1) return "tomorrow";
  return `on ${formatShortDay(date)}`;
}

/**
 * 12-hour clock from "HH:MM".
 *
 * @param {string | null} time
 * @returns {string}
 */
export function formatClock(time) {
  if (typeof time !== "string") return "";
  const m = /^(\d{1,2}):(\d{2})/.exec(time);
  if (!m) return "";
  const h = Number(m[1]);
  if (h > 23 || Number(m[2]) > 59) return "";
  return `${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
}

/**
 * @param {OverviewLightState} state
 * @returns {string}
 */
export function lightStateLabel(state) {
  if (state === "ok") return "Up to date";
  if (state === "warn") return "Needs a look";
  if (state === "stale") return "Out of date";
  return "Not run yet";
}

/**
 * The calm reminder line under the welcome heading.
 *
 * @param {OverviewPulse} pulse
 * @returns {string}
 */
export function buildWelcomeLine(pulse) {
  const parts = [];
  const iv = pulse.interviews;
  if (iv.soon > 0) {
    const next = iv.next;
    let when = "";
    if (next) {
      const clock = formatClock(next.time);
      when = `, next ${next.company} ${relativeDay(pulse.today, next.date)}${clock ? ` at ${clock}` : ""}`;
    }
    parts.push(`${pluralize(iv.soon, "interview")} in the next 2 days${when}.`);
  } else if (iv.nextSevenDays > 0) {
    parts.push(`${pluralize(iv.nextSevenDays, "interview")} in the next 7 days.`);
  } else {
    parts.push("No interviews in the next 7 days.");
  }
  if (pulse.ready.pending > 0) {
    parts.push(`${pluralize(pulse.ready.pending, "packet")} waiting in Ready to Send.`);
  }
  if (iv.followUpsOverdue > 0) {
    parts.push(`${pluralize(iv.followUpsOverdue, "interview follow-up")} overdue.`);
  }
  if (iv.followUpsDue > 0) {
    parts.push(`${pluralize(iv.followUpsDue, "interview follow-up")} due today.`);
  }
  if (buildAlertChips(pulse).length === 0 && parts.length === 1) {
    parts.push("Nothing is waiting on you right now.");
  }
  return parts.join(" ");
}

/**
 * @param {OverviewPulse} pulse
 * @returns {OverviewStatusLight[]}
 */
export function buildStatusLights(pulse) {
  const scan = pulse.scan;
  let scanDetail = "No scan logged yet";
  if (scan.at !== null) {
    const age = formatAge(scan.ageHours);
    if (scan.ageHours === null) scanDetail = "Check the scan time";
    else if (scan.state === "warn") scanDetail = `Last run did not finish${age ? `, ${age}` : ""}`;
    else scanDetail = age || `Last run ${formatShortDay(scan.at)}`;
    if (scan.state === "stale") scanDetail = `Out of date, ${scanDetail}`;
  }

  const mail = pulse.mail;
  let mailDetail = "No sweep logged yet";
  if (mail.at !== null) {
    const age = formatAge(mail.ageHours);
    mailDetail =
      mail.ageHours === null
        ? "Check the sweep time"
        : age || `Last sweep ${formatShortDay(mail.at)}`;
    if (mail.state === "stale") mailDetail = `Out of date, ${mailDetail}`;
    if (mail.openActions > 0) {
      mailDetail += `, ${pluralize(mail.openActions, "open action")}`;
    }
  }

  const ready = pulse.ready;
  let readyDetail = "No packets yet";
  if (ready.state === "stale") readyDetail = "Could not read packets";
  else if (ready.pending > 0) readyDetail = `${pluralize(ready.pending, "packet")} waiting`;
  else if (ready.state === "warn") readyDetail = "Needs a cover letter";
  else if (ready.total > 0) readyDetail = `All ${ready.total} reviewed`;

  const iv = pulse.interviews;
  let ivDetail = "None scheduled";
  if (iv.followUpsOverdue > 0) {
    ivDetail = `${pluralize(iv.followUpsOverdue, "follow-up")} overdue`;
  } else if (iv.followUpsDue > 0) {
    ivDetail = `${pluralize(iv.followUpsDue, "follow-up")} due today`;
  } else if (iv.next) {
    ivDetail = `Next interview ${relativeDay(pulse.today, iv.next.date)}`;
  } else if (iv.upcoming > 0) {
    ivDetail = `${pluralize(iv.upcoming, "interview")} upcoming`;
  }

  /** @type {OverviewStatusLight[]} */
  const lights = [
    {
      key: "scan",
      label: "Daily Scan",
      detail: scanDetail,
      state: scan.state,
      stateLabel:
        scan.state === "warn"
          ? scan.ageHours === null
            ? "Check the scan time"
            : "Did not finish"
          : lightStateLabel(scan.state),
      href: "#scans",
    },
    {
      key: "mail",
      label: "Email Sweep",
      detail: mailDetail,
      state: mail.state,
      stateLabel: lightStateLabel(mail.state),
      href: "#mail",
    },
    {
      key: "ready",
      label: "Ready to Send",
      detail: readyDetail,
      state: ready.state,
      stateLabel:
        ready.state === "warn"
          ? "Waiting on you"
          : ready.state === "ok"
            ? "Reviewed"
            : ready.state === "stale"
              ? "Check"
              : "Empty",
      href: "#ready",
    },
    {
      key: "interviews",
      label: "Interviews",
      detail: ivDetail,
      state: iv.state,
      stateLabel:
        iv.followUpsOverdue > 0
          ? "Follow-up overdue"
          : iv.followUpsDue > 0
            ? "Follow-up due today"
            : iv.soon > 0
              ? "Coming up soon"
              : iv.state === "ok"
                ? "Scheduled"
                : "None scheduled",
      href: "#interviews",
    },
  ];
  return lights;
}

/**
 * @param {OverviewPulse} pulse
 * @returns {OverviewAlertChip[]}
 */
export function buildAlertChips(pulse) {
  /** @type {OverviewAlertChip[]} */
  const chips = [];
  const iv = pulse.interviews;
  if (iv.soon > 0) {
    const label =
      iv.soonToday > 0 && iv.soonToday === iv.soon
        ? `${pluralize(iv.soon, "interview")} today`
        : iv.soonTomorrow > 0 && iv.soonTomorrow === iv.soon
          ? `${pluralize(iv.soon, "interview")} tomorrow`
          : `${pluralize(iv.soon, "interview")} in the next 2 days`;
    chips.push({ key: "interviews-soon", label, href: "#interviews", level: "now" });
  }
  if (iv.followUpsOverdue > 0) {
    chips.push({
      key: "followups-overdue",
      label: `${pluralize(iv.followUpsOverdue, "follow-up")} overdue`,
      href: "#interviews",
      level: "now",
    });
  }
  if (iv.followUpsDue > 0) {
    chips.push({
      key: "followups-due",
      label: `${pluralize(iv.followUpsDue, "follow-up")} due today`,
      href: "#interviews",
      level: "soon",
    });
  }
  if (pulse.ready.pending > 0) {
    chips.push({
      key: "ready-pending",
      label: `${pluralize(pulse.ready.pending, "packet")} waiting for review`,
      href: "#ready",
      level: "soon",
    });
  } else if (pulse.ready.state === "warn") {
    chips.push({
      key: "ready-cover",
      label: "Ready to Send needs a cover letter",
      href: "#ready",
      level: "soon",
    });
  } else if (pulse.ready.state === "stale") {
    chips.push({
      key: "ready-unreadable",
      label: "Check Ready to Send",
      href: "#ready",
      level: "soon",
    });
  }
  if (pulse.mail.openActions > 0) {
    chips.push({
      key: "mail-actions",
      label: `${pluralize(pulse.mail.openActions, "email action")} open`,
      href: "#mail",
      level: "soon",
    });
  }
  if (pulse.leads.unreadMessages > 0) {
    chips.push({
      key: "leads-unread",
      label: `${pluralize(pulse.leads.unreadMessages, "unread message")}`,
      href: "#leads",
      level: "soon",
    });
  }
  if (pulse.scan.state === "stale" || pulse.scan.state === "warn") {
    chips.push({
      key: "scan-stale",
      label:
        pulse.scan.state === "warn" && pulse.scan.ageHours === null
          ? "Check the Daily Scan time"
          : pulse.scan.state === "warn"
            ? "Daily Scan did not finish"
            : "Daily Scan is out of date",
      href: "#scans",
      level: "info",
    });
  }
  if (pulse.mail.state === "stale" || (pulse.mail.state === "warn" && pulse.mail.at !== null)) {
    chips.push({
      key: "mail-stale",
      label:
        pulse.mail.state === "warn" ? "Check the Email Sweep time" : "Email Sweep is out of date",
      href: "#mail",
      level: "info",
    });
  }
  return chips;
}

/**
 * Geometry for a bar sparkline drawn as SVG rects. Bars are laid out in a
 * fixed viewBox, so no inline styles are needed.
 *
 * @param {readonly number[]} series
 * @param {{ width?: number, height?: number, gap?: number }} [options]
 * @returns {{ width: number, height: number, flat: boolean, max: number, bars: { x: number, y: number, width: number, height: number, value: number }[] }}
 */
export function sparklineBars(series, options = {}) {
  const width = options.width ?? 84;
  const height = options.height ?? 24;
  const gap = options.gap ?? 2;
  const values = series.length > 0 ? series : Array.from({ length: 14 }, () => 0);
  const n = values.length;
  const barWidth = Math.max(1, (width - gap * (n - 1)) / n);
  const max = values.reduce((m, v) => (v > m ? v : m), 0);
  const min = values.reduce((m, v) => (v < m ? v : m), max);
  const minBar = 2;
  const bars = values.map((value, i) => {
    const h = max === 0 ? minBar : Math.max(minBar, Math.round((value / max) * height));
    return {
      x: Math.round(i * (barWidth + gap) * 100) / 100,
      y: height - h,
      width: Math.round(barWidth * 100) / 100,
      height: h,
      value,
    };
  });
  return { width, height, flat: max === min, max, bars };
}

/**
 * Geometry for a line sparkline drawn as an SVG polyline with a soft area
 * underneath. Works for any series length: points are spaced evenly across a
 * fixed viewBox, so long series never turn into dense barcode stripes.
 *
 * @param {readonly number[]} series
 * @param {{ width?: number, height?: number, pad?: number }} [options]
 * @returns {{ width: number, height: number, flat: boolean, max: number, line: string, area: string, last: { x: number, y: number } | null, points: { x: number, y: number, value: number }[] }}
 */
export function sparklineLine(series, options = {}) {
  const width = options.width ?? 84;
  const height = options.height ?? 24;
  const pad = options.pad ?? 3;
  const values = series.length > 0 ? series : Array.from({ length: 14 }, () => 0);
  const n = values.length;
  const max = values.reduce((m, v) => (v > m ? v : m), 0);
  const min = values.reduce((m, v) => (v < m ? v : m), max);
  const top = pad;
  const bottom = height - pad;
  const round = (/** @type {number} */ v) => Math.round(v * 100) / 100;
  const points = values.map((value, i) => {
    const x = n === 1 ? width / 2 : pad + (i * (width - pad * 2)) / (n - 1);
    const y = max === 0 ? bottom : bottom - (value / max) * (bottom - top);
    return { x: round(x), y: round(y), value };
  });
  const line = points.map((p) => `${p.x},${p.y}`).join(" ");
  const first = points[0];
  const last = points[points.length - 1] ?? null;
  const area = first && last && n > 1 ? `${first.x},${height} ${line} ${last.x},${height}` : "";
  return {
    width,
    height,
    flat: max === min,
    max,
    line,
    area,
    last: last ? { x: last.x, y: last.y } : null,
    points,
  };
}

/**
 * Screen-reader summary for a sparkline.
 *
 * @param {string} subject
 * @param {readonly number[]} series
 * @param {string} window
 * @returns {string}
 */
export function sparklineSummary(subject, series, window) {
  const total = series.reduce((s, v) => s + v, 0);
  if (total === 0) return `${subject}: none ${window}.`;
  const peak = series.reduce((m, v) => (v > m ? v : m), 0);
  return `${subject}: ${total} ${window}, busiest day ${peak}.`;
}

// ---------------------------------------------------------------------------
// Overview parity Part 2 (OV5-OV12): Pipeline flow, Applications per week,
// Insights, Monthly costs, Master resume, Tools summary, Pipeline board,
// and Next actions. Pure functions, no DOM.
// ---------------------------------------------------------------------------

/**
 * @typedef {"strong" | "good" | "explore" | "unscored"} OverviewFlowTierId
 * @typedef {"waiting" | "talking" | "offer" | "closed"} OverviewFlowOutcomeId
 *
 * @typedef {object} OverviewFlowNode
 * @property {string} id
 * @property {string} label
 * @property {number} count
 * @property {number} share
 *
 * @typedef {object} OverviewFlowLink
 * @property {OverviewFlowTierId} from
 * @property {OverviewFlowOutcomeId} to
 * @property {number} count
 *
 * @typedef {object} OverviewFlow
 * @property {number} total
 * @property {OverviewFlowNode[]} tiers
 * @property {OverviewFlowNode[]} outcomes
 * @property {OverviewFlowLink[]} links
 *
 * @typedef {object} OverviewWeeklyBucket
 * @property {string} from
 * @property {string} to
 * @property {number} applied
 * @property {number} replies
 * @property {number} interviews
 *
 * @typedef {object} OverviewWeekly
 * @property {OverviewWeeklyBucket[]} weeks
 * @property {number} maxApplied
 * @property {number} maxSeries
 * @property {number | null} hotIndex
 *
 * @typedef {object} OverviewInsight
 * @property {string} id
 * @property {"gold" | "violet" | "mint"} tone
 * @property {string} tag
 * @property {string} title
 * @property {string} body
 * @property {string} cta
 * @property {string} href
 *
 * @typedef {object} OverviewBoardItem
 * @property {string} id
 * @property {number} num
 * @property {string} company
 * @property {string} role
 * @property {number | null} score
 * @property {string} scoreText
 * @property {string} date
 *
 * @typedef {object} OverviewBoardColumn
 * @property {"evaluated" | "applied" | "responded" | "interview" | "offer"} id
 * @property {string} label
 * @property {number} count
 * @property {number} overflowCount
 * @property {OverviewBoardItem[]} items
 *
 * @typedef {object} OverviewBoard
 * @property {OverviewBoardColumn[]} columns
 * @property {number} activeCount
 * @property {number} closedCount
 *
 * @typedef {object} OverviewNextAction
 * @property {string} id
 * @property {"interview" | "followup" | "ready" | "mail" | "evaluate" | "lead"} kind
 * @property {string} title
 * @property {string} detail
 * @property {string} badge
 * @property {"warn" | "accent" | "violet" | "gold" | "neutral"} tone
 * @property {string} href
 */

const VALID_FLOW_TIERS = new Set(["strong", "good", "explore", "unscored"]);
const VALID_FLOW_OUTCOMES = new Set(["waiting", "talking", "offer", "closed"]);
const VALID_INSIGHT_TONES = new Set(["gold", "violet", "mint"]);
const VALID_BOARD_STAGES = new Set(["evaluated", "applied", "responded", "interview", "offer"]);
const VALID_NEXT_KINDS = new Set(["interview", "followup", "ready", "mail", "evaluate", "lead"]);
const VALID_NEXT_TONES = new Set(["warn", "accent", "violet", "gold", "neutral"]);

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidFlowNode(value) {
  if (typeof value !== "object" || value === null) return false;
  const n = /** @type {Record<string, unknown>} */ (value);
  return (
    typeof n.id === "string" &&
    n.id.length > 0 &&
    typeof n.label === "string" &&
    n.label.length > 0 &&
    isNonNegInt(n.count) &&
    typeof n.share === "number" &&
    Number.isInteger(n.share) &&
    n.share >= 0 &&
    n.share <= 100
  );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidOverviewFlow(value) {
  if (typeof value !== "object" || value === null) return false;
  const f = /** @type {Record<string, unknown>} */ (value);
  if (!isNonNegInt(f.total)) return false;
  if (!Array.isArray(f.tiers) || !f.tiers.every(isValidFlowNode)) return false;
  if (!Array.isArray(f.outcomes) || !f.outcomes.every(isValidFlowNode)) return false;
  if (!Array.isArray(f.links)) return false;
  return f.links.every((raw) => {
    if (typeof raw !== "object" || raw === null) return false;
    const l = /** @type {Record<string, unknown>} */ (raw);
    return (
      typeof l.from === "string" &&
      VALID_FLOW_TIERS.has(l.from) &&
      typeof l.to === "string" &&
      VALID_FLOW_OUTCOMES.has(l.to) &&
      typeof l.count === "number" &&
      Number.isInteger(l.count) &&
      l.count > 0
    );
  });
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidOverviewWeekly(value) {
  if (typeof value !== "object" || value === null) return false;
  const w = /** @type {Record<string, unknown>} */ (value);
  if (!Array.isArray(w.weeks) || w.weeks.length !== 8) return false;
  if (!isNonNegInt(w.maxApplied) || !isNonNegInt(w.maxSeries)) return false;
  if (
    w.hotIndex !== null &&
    !(
      typeof w.hotIndex === "number" &&
      Number.isInteger(w.hotIndex) &&
      w.hotIndex >= 0 &&
      w.hotIndex < 8
    )
  ) {
    return false;
  }
  return w.weeks.every((raw) => {
    if (typeof raw !== "object" || raw === null) return false;
    const b = /** @type {Record<string, unknown>} */ (raw);
    return (
      typeof b.from === "string" &&
      ISO_DAY_RE.test(b.from) &&
      typeof b.to === "string" &&
      ISO_DAY_RE.test(b.to) &&
      isNonNegInt(b.applied) &&
      isNonNegInt(b.replies) &&
      isNonNegInt(b.interviews)
    );
  });
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidOverviewInsight(value) {
  if (typeof value !== "object" || value === null) return false;
  const i = /** @type {Record<string, unknown>} */ (value);
  return (
    typeof i.id === "string" &&
    i.id.length > 0 &&
    typeof i.tone === "string" &&
    VALID_INSIGHT_TONES.has(i.tone) &&
    typeof i.tag === "string" &&
    i.tag.length > 0 &&
    typeof i.title === "string" &&
    i.title.length > 0 &&
    typeof i.body === "string" &&
    i.body.length > 0 &&
    typeof i.cta === "string" &&
    i.cta.length > 0 &&
    typeof i.href === "string" &&
    i.href.startsWith("#")
  );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidOverviewBoard(value) {
  if (typeof value !== "object" || value === null) return false;
  const b = /** @type {Record<string, unknown>} */ (value);
  if (!isNonNegInt(b.activeCount) || !isNonNegInt(b.closedCount)) return false;
  if (!Array.isArray(b.columns) || b.columns.length !== 5) return false;
  return b.columns.every((raw) => {
    if (typeof raw !== "object" || raw === null) return false;
    const col = /** @type {Record<string, unknown>} */ (raw);
    if (!(
      typeof col.id === "string" &&
      VALID_BOARD_STAGES.has(col.id) &&
      typeof col.label === "string" &&
      col.label.length > 0 &&
      isNonNegInt(col.count) &&
      isNonNegInt(col.overflowCount) &&
      Array.isArray(col.items)
    )) {
      return false;
    }
    return col.items.every((itemRaw) => {
      if (typeof itemRaw !== "object" || itemRaw === null) return false;
      const item = /** @type {Record<string, unknown>} */ (itemRaw);
      return (
        typeof item.id === "string" &&
        item.id.length > 0 &&
        typeof item.num === "number" &&
        Number.isInteger(item.num) &&
        item.num > 0 &&
        typeof item.company === "string" &&
        typeof item.role === "string" &&
        (item.score === null || (typeof item.score === "number" && Number.isFinite(item.score))) &&
        typeof item.scoreText === "string" &&
        typeof item.date === "string"
      );
    });
  });
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidOverviewNextAction(value) {
  if (typeof value !== "object" || value === null) return false;
  const a = /** @type {Record<string, unknown>} */ (value);
  return (
    typeof a.id === "string" &&
    a.id.length > 0 &&
    typeof a.kind === "string" &&
    VALID_NEXT_KINDS.has(a.kind) &&
    typeof a.title === "string" &&
    a.title.length > 0 &&
    typeof a.detail === "string" &&
    typeof a.badge === "string" &&
    a.badge.length > 0 &&
    typeof a.tone === "string" &&
    VALID_NEXT_TONES.has(a.tone) &&
    typeof a.href === "string" &&
    a.href.startsWith("#")
  );
}

/**
 * Computes pure SVG geometry for OV5 Pipeline flow so the browser never sets
 * inline styles. All coordinates live inside the SVG viewBox.
 *
 * @param {OverviewFlow} flow
 * @param {number} [height]
 * @param {number} [gap]
 * @param {number} [minHeight]
 * @returns {{
 *   leftNodes: Array<OverviewFlowNode & { y: number, h: number }>,
 *   rightNodes: Array<OverviewFlowNode & { y: number, h: number }>,
 *   ribbons: Array<{ from: OverviewFlowTierId, to: OverviewFlowOutcomeId, fromLabel: string, toLabel: string, count: number, d: string }>
 * }}
 */
export function computeFlowLayout(flow, height = 220, gap = 10, minHeight = 30) {
  /**
   * @param {OverviewFlowNode[]} nodes
   */
  const placeColumn = (nodes) => {
    if (nodes.length === 0) return [];
    const avail = Math.max(minHeight * nodes.length, height - gap * (nodes.length - 1));
    /** @type {Set<string>} */
    const small = new Set();
    /** @type {(n: OverviewFlowNode) => number} */
    let heightOf = () => minHeight;
    for (;;) {
      const big = nodes.filter((n) => !small.has(n.id));
      const sum = big.reduce((acc, n) => acc + n.count, 0);
      const k = sum > 0 ? (avail - minHeight * small.size) / sum : 0;
      const add = big.filter((n) => n.count * k < minHeight);
      if (add.length === 0 || add.length === big.length) {
        heightOf = (n) => (small.has(n.id) ? minHeight : Math.max(minHeight, n.count * k));
        break;
      }
      for (const n of add) small.add(n.id);
    }
    let y = 0;
    return nodes.map((n) => {
      const h = heightOf(n);
      const placed = { ...n, y, h };
      y += h + gap;
      return placed;
    });
  };

  const leftNodes = placeColumn(flow.tiers);
  const rightNodes = placeColumn(flow.outcomes);
  const leftById = new Map(leftNodes.map((n) => [n.id, { ...n, used: 0 }]));
  const rightById = new Map(rightNodes.map((n) => [n.id, { ...n, used: 0 }]));

  const x0 = 152;
  const x1 = 448;
  const cx = (x0 + x1) / 2;
  /** @type {Array<{ from: OverviewFlowTierId, to: OverviewFlowOutcomeId, fromLabel: string, toLabel: string, count: number, d: string }>} */
  const ribbons = [];

  for (const link of flow.links) {
    const a = leftById.get(link.from);
    const b = rightById.get(link.to);
    if (!a || !b || a.count <= 0 || b.count <= 0) continue;
    const t0 = (a.h * link.count) / a.count;
    const t1 = (b.h * link.count) / b.count;
    const y0 = a.y + a.used;
    const y1 = b.y + b.used;
    a.used += t0;
    b.used += t1;
    const d = [
      `M${x0.toFixed(1)} ${y0.toFixed(1)}`,
      `C${cx.toFixed(1)} ${y0.toFixed(1)} ${cx.toFixed(1)} ${y1.toFixed(1)} ${x1.toFixed(1)} ${y1.toFixed(1)}`,
      `L${x1.toFixed(1)} ${(y1 + t1).toFixed(1)}`,
      `C${cx.toFixed(1)} ${(y1 + t1).toFixed(1)} ${cx.toFixed(1)} ${(y0 + t0).toFixed(1)} ${x0.toFixed(1)} ${(y0 + t0).toFixed(1)}Z`,
    ].join(" ");
    ribbons.push({
      from: link.from,
      to: link.to,
      fromLabel: a.label,
      toLabel: b.label,
      count: link.count,
      d,
    });
  }

  return { leftNodes, rightNodes, ribbons };
}

/**
 * Computes a clean y-axis step for OV6 Applications per week (4 intervals).
 *
 * @param {number} maxSeries
 * @returns {number}
 */
export function weeklyScaleStep(maxSeries) {
  const safeMax = Math.max(1, maxSeries);
  const candidates = [1, 2, 5, 10, 20, 25, 50, 100, 250, 500];
  for (const s of candidates) {
    if (s * 4 >= safeMax) return s;
  }
  return Math.ceil(safeMax / 4);
}

/**
 * Formats a Monday-to-Sunday week range ("Dec 14 to Dec 20" or "Dec 14 to 20").
 *
 * @param {string} from
 * @param {string} to
 * @returns {string}
 */
export function formatWeekRange(from, to) {
  const a = formatShortDay(from);
  const b = formatShortDay(to);
  if (!a || !b) return `${from} to ${to}`;
  const aMonth = a.split(" ")[0];
  const bParts = b.split(" ");
  if (aMonth && aMonth === bParts[0] && bParts[1]) {
    return `${a} to ${bParts[1]}`;
  }
  return `${a} to ${b}`;
}

/**
 * Formats a USD dollar figure with two decimals.
 *
 * @param {number} amount
 * @returns {string}
 */
export function formatUsd(amount) {
  if (!Number.isFinite(amount)) return "$0.00";
  return `$${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * @typedef {object} OverviewCostsSummary
 * @property {boolean} available
 * @property {number} monthlyEquivalent
 * @property {number} monthlyTotal
 * @property {number} annualMonthly
 * @property {string} updated
 * @property {string} subtitle
 * @property {Array<{ id: string, service: string, plan: string, cycle: "monthly" | "annual", amount: number, nextCharge: string, soonest: boolean }>} items
 */

/**
 * Pure summary of GET /api/ready careerCosts for OV8 Monthly costs card.
 *
 * @param {unknown} readyPayload
 * @returns {OverviewCostsSummary}
 */
export function summarizeCareerCosts(readyPayload) {
  if (typeof readyPayload !== "object" || readyPayload === null) {
    return {
      available: false,
      monthlyEquivalent: 0,
      monthlyTotal: 0,
      annualMonthly: 0,
      updated: "",
      subtitle: "What your job search tools cost each month.",
      items: [],
    };
  }
  const cc = /** @type {Record<string, unknown> | undefined} */ (
    /** @type {Record<string, unknown>} */ (readyPayload).careerCosts
  );
  if (typeof cc !== "object" || cc === null || !Array.isArray(cc.items)) {
    return {
      available: false,
      monthlyEquivalent: 0,
      monthlyTotal: 0,
      annualMonthly: 0,
      updated: "",
      subtitle: "What your job search tools cost each month.",
      items: [],
    };
  }
  const items = cc.items
    .filter((x) => typeof x === "object" && x !== null)
    .map((raw) => {
      const it = /** @type {Record<string, unknown>} */ (raw);
      return {
        id: typeof it.id === "string" ? it.id : "",
        service: typeof it.service === "string" ? it.service : "Tool",
        plan: typeof it.plan === "string" ? it.plan : "",
        cycle: /** @type {"monthly" | "annual"} */ (it.cycle === "annual" ? "annual" : "monthly"),
        amount: typeof it.amount === "number" && Number.isFinite(it.amount) ? it.amount : 0,
        nextCharge: typeof it.nextCharge === "string" ? it.nextCharge : "",
        soonest: Boolean(it.soonest),
      };
    });

  const monthlyEquivalent =
    typeof cc.monthlyEquivalent === "number" && Number.isFinite(cc.monthlyEquivalent)
      ? cc.monthlyEquivalent
      : 0;
  const monthlyTotal =
    typeof cc.monthlyTotal === "number" && Number.isFinite(cc.monthlyTotal) ? cc.monthlyTotal : 0;
  const annualMonthly =
    typeof cc.annualMonthly === "number" && Number.isFinite(cc.annualMonthly)
      ? cc.annualMonthly
      : 0;
  const updated = typeof cc.updated === "string" ? cc.updated : "";

  const soonest =
    typeof cc.soonest === "object" && cc.soonest !== null
      ? /** @type {Record<string, unknown>} */ (cc.soonest)
      : null;
  let subtitle = "What your job search tools cost each month.";
  if (soonest && typeof soonest.service === "string" && typeof soonest.nextCharge === "string") {
    const dayLabel = formatShortDay(soonest.nextCharge) || soonest.nextCharge;
    subtitle = `Next charge: ${soonest.service} on ${dayLabel}.`;
  } else if (items.length > 0) {
    subtitle = "Active job search tools and subscriptions.";
  }

  return {
    available: true,
    monthlyEquivalent,
    monthlyTotal,
    annualMonthly,
    updated,
    subtitle,
    items,
  };
}

/**
 * @typedef {object} OverviewResumeBlock
 * @property {string} type
 * @property {number} [level]
 * @property {string} [text]
 * @property {boolean} [ordered]
 * @property {string[]} [items]
 * @property {string[]} [headers]
 * @property {string[][]} [rows]
 *
 * @typedef {object} OverviewResumeSummary
 * @property {boolean} available
 * @property {boolean} present
 * @property {boolean} readable
 * @property {string | null} readError
 * @property {number} sectionCount
 * @property {number} wordCount
 * @property {number} certCount
 * @property {string | null} updatedAt
 * @property {string[]} headings
 * @property {OverviewResumeBlock[]} blocks
 */

/**
 * Pure summary of GET /api/profile cv document for OV9 Master resume card.
 *
 * @param {unknown} profilePayload
 * @returns {OverviewResumeSummary}
 */
export function summarizeMasterResume(profilePayload) {
  if (typeof profilePayload !== "object" || profilePayload === null) {
    return {
      available: false,
      present: false,
      readable: false,
      readError: null,
      sectionCount: 0,
      wordCount: 0,
      certCount: 0,
      updatedAt: null,
      headings: [],
      blocks: [],
    };
  }
  const root = /** @type {Record<string, unknown>} */ (profilePayload);
  const docs =
    typeof root.documents === "object" && root.documents !== null
      ? /** @type {Record<string, unknown>} */ (root.documents)
      : null;
  const cv = /** @type {Record<string, unknown> | undefined} */ (docs ? docs.cv : root.cv);
  if (typeof cv !== "object" || cv === null) {
    return {
      available: false,
      present: false,
      readable: false,
      readError: null,
      sectionCount: 0,
      wordCount: 0,
      certCount: 0,
      updatedAt: null,
      headings: [],
      blocks: [],
    };
  }
  const present = Boolean(cv.present);
  const readable = present && Boolean(cv.readable);
  const readError = typeof cv.error === "string" && cv.error.trim() ? cv.error.trim() : null;
  const sectionCount =
    typeof cv.sectionCount === "number" && Number.isInteger(cv.sectionCount) ? cv.sectionCount : 0;
  const wordCount =
    typeof cv.wordCount === "number" && Number.isInteger(cv.wordCount) ? cv.wordCount : 0;
  const updatedAt = typeof cv.updatedAt === "string" ? cv.updatedAt : null;
  const headings = Array.isArray(cv.headings)
    ? cv.headings
        .filter((h) => typeof h === "object" && h !== null && typeof h.text === "string")
        .map((h) => String(h.text))
    : [];
  const blocks = Array.isArray(cv.blocks)
    ? /** @type {OverviewResumeBlock[]} */ (
        cv.blocks.filter((b) => typeof b === "object" && b !== null && typeof b.type === "string")
      )
    : [];

  let certCount = 0;
  let inCerts = false;
  for (const block of blocks) {
    if (block.type === "heading") {
      inCerts = /certification/i.test(block.text ?? "");
      continue;
    }
    if (inCerts && block.type === "list" && Array.isArray(block.items)) {
      certCount += block.items.length;
    }
  }

  return {
    available: true,
    present,
    readable,
    readError,
    sectionCount,
    wordCount,
    certCount,
    updatedAt,
    headings,
    blocks,
  };
}

/**
 * @typedef {object} OverviewToolRow
 * @property {string} id
 * @property {string} name
 * @property {string} purpose
 * @property {"green" | "yellow" | "red" | "gray"} status
 * @property {string} reason
 * @property {string | null} checked
 * @property {string} note
 *
 * @typedef {object} OverviewToolsSummary
 * @property {boolean} available
 * @property {boolean} running
 * @property {string | null} updated
 * @property {number} nextRefreshMinutes
 * @property {{ green: number, yellow: number, red: number, gray: number }} counts
 * @property {OverviewToolRow[]} visibleTools
 * @property {number} hiddenCount
 */

/**
 * Pure summary of GET /api/tools for OV10 Tools summary rows.
 *
 * @param {unknown} toolsPayload
 * @returns {OverviewToolsSummary}
 */
export function summarizeToolsForOverview(toolsPayload) {
  const emptyCounts = { green: 0, yellow: 0, red: 0, gray: 0 };
  if (typeof toolsPayload !== "object" || toolsPayload === null) {
    return {
      available: false,
      running: false,
      updated: null,
      nextRefreshMinutes: 30,
      counts: emptyCounts,
      visibleTools: [],
      hiddenCount: 0,
    };
  }
  const t = /** @type {Record<string, unknown>} */ (toolsPayload);
  if (!Array.isArray(t.tools)) {
    return {
      available: false,
      running: false,
      updated: null,
      nextRefreshMinutes: 30,
      counts: emptyCounts,
      visibleTools: [],
      hiddenCount: 0,
    };
  }
  const rawCounts =
    typeof t.counts === "object" && t.counts !== null
      ? /** @type {Record<string, unknown>} */ (t.counts)
      : {};
  const counts = {
    green: typeof rawCounts.green === "number" ? rawCounts.green : 0,
    yellow: typeof rawCounts.yellow === "number" ? rawCounts.yellow : 0,
    red: typeof rawCounts.red === "number" ? rawCounts.red : 0,
    gray: typeof rawCounts.gray === "number" ? rawCounts.gray : 0,
  };
  const validStatus = new Set(["green", "yellow", "red", "gray"]);
  const visibleTools = t.tools
    .filter(
      (raw) =>
        typeof raw === "object" &&
        raw !== null &&
        !(/** @type {Record<string, unknown>} */ (raw).hidden),
    )
    .map((raw) => {
      const item = /** @type {Record<string, unknown>} */ (raw);
      const st =
        typeof item.status === "string" && validStatus.has(item.status) ? item.status : "gray";
      return {
        id: typeof item.id === "string" ? item.id : "",
        name: typeof item.name === "string" ? item.name : "Tool",
        purpose: typeof item.purpose === "string" ? item.purpose : "",
        status: /** @type {"green" | "yellow" | "red" | "gray"} */ (st),
        reason: typeof item.reason === "string" ? item.reason : "",
        checked: typeof item.checked === "string" ? item.checked : null,
        note: typeof item.note === "string" ? item.note : "",
      };
    });

  return {
    available: true,
    running: Boolean(t.running),
    updated: typeof t.updated === "string" ? t.updated : null,
    nextRefreshMinutes:
      typeof t.nextRefreshMinutes === "number" && t.nextRefreshMinutes > 0
        ? t.nextRefreshMinutes
        : 30,
    counts,
    visibleTools,
    hiddenCount: t.tools.length - visibleTools.length,
  };
}

/**
 * Formats an ISO timestamp as a concise relative age ("Just now", "5 min ago", "2 hr ago").
 *
 * @param {string | null} iso
 * @param {number} [nowMs]
 * @returns {string}
 */
export function formatRelativeChecked(iso, nowMs = Date.now()) {
  if (!iso) return "Not checked";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "Not checked";
  const hours = Math.max(0, (nowMs - parsed) / 3_600_000);
  return formatAge(hours) || "Just now";
}

/**
 * Merges open Action Queue items (from GET /api/action-queue) ahead of
 * pipeline next actions (from GET /api/overview) for OV12 Next actions.
 *
 * @param {unknown} actionQueuePayload
 * @param {OverviewNextAction[]} pipelineActions
 * @param {number} [limit]
 * @returns {OverviewNextAction[]}
 */
export function mergeNextActions(actionQueuePayload, pipelineActions, limit = 8) {
  /** @type {OverviewNextAction[]} */
  const merged = [];
  if (typeof actionQueuePayload === "object" && actionQueuePayload !== null) {
    const rawItems = /** @type {Record<string, unknown>} */ (actionQueuePayload).items;
    if (Array.isArray(rawItems)) {
      for (const raw of rawItems) {
        if (typeof raw !== "object" || raw === null) continue;
        const item = /** @type {Record<string, unknown>} */ (raw);
        if (typeof item.status === "string" && item.status !== "open") continue;
        const title = typeof item.title === "string" ? item.title.trim() : "";
        if (!title) continue;
        const id = typeof item.id === "string" ? `aq-${item.id}` : `aq-${merged.length}`;
        const added =
          typeof item.added === "string" && item.added
            ? formatShortDay(item.added) || item.added
            : "";
        const detail =
          typeof item.detail === "string" && item.detail.trim()
            ? item.detail.trim()
            : added
              ? `Added ${added}`
              : "Open item in Action Queue";
        const rawLink = typeof item.link === "string" ? item.link.trim() : "";
        // Keep in-app hash links and safe https links. Anything else gets an empty href,
        // and the Overview renders that item as a button that jumps to the Action Queue.
        let href = "";
        if (/^#[\w/-]{1,40}$/.test(rawLink)) {
          href = rawLink;
        } else if (/^https:\/\//i.test(rawLink)) {
          try {
            const parsed = new URL(rawLink);
            if (parsed.protocol === "https:" && !parsed.username && !parsed.password) {
              href = parsed.href;
            }
          } catch {
            href = "";
          }
        }
        const badge = added ? `Added ${added}` : "Action Queue";
        merged.push({
          id,
          kind: "followup",
          title,
          detail,
          badge,
          tone: "accent",
          href,
        });
        if (merged.length >= limit) break;
      }
    }
  }
  for (const action of pipelineActions) {
    if (merged.length >= limit) break;
    merged.push(action);
  }
  return merged;
}
