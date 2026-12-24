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
  if (h > 23) return "";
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
