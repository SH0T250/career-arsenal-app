// @ts-check

/**
 * The War Room Overview page: KPI summary strip, pipeline status breakdown,
 * needs-attention queue, and recent activity feed.
 * Every element is built with the DOM API and textContent: zero HTML strings,
 * zero inline styles, strict CSP safe.
 */

import {
  createRequestGuard,
  formatSyncTimestamp,
  scoreGrade,
  statusTone,
} from "../applications-model.js";
import {
  attentionReasonTone,
  buildAlertChips,
  buildStatusLights,
  buildWelcomeLine,
  computeFlowLayout,
  formatActivityTransition,
  formatKpiScore,
  formatRelativeChecked,
  formatShortDay,
  formatUsd,
  formatWeekRange,
  isValidOverviewResponse,
  mergeNextActions,
  sparklineLine,
  sparklineSummary,
  summarizeCareerCosts,
  summarizeMasterResume,
  summarizeToolsForOverview,
  weeklyScaleStep,
} from "../overview-model.js";
import { hashFor, hashForApplication } from "../router.js";
import {
  applyWarroomLayoutToDom,
  EDIT_LAYOUT_EVENT,
  getCurrentWarroomLayout,
} from "../edit-mode.js";

/** @typedef {import("../overview-model.js").OverviewActivityItem} OverviewActivityItem */
/** @typedef {import("../overview-model.js").OverviewAttentionItem} OverviewAttentionItem */
/** @typedef {import("../overview-model.js").OverviewResponse} OverviewResponse */
/** @typedef {import("../overview-model.js").OverviewStatusBucket} OverviewStatusBucket */
/** @typedef {import("../overview-model.js").OverviewPulse} OverviewPulse */
/** @typedef {import("../overview-model.js").OverviewFlow} OverviewFlow */
/** @typedef {import("../overview-model.js").OverviewWeekly} OverviewWeekly */
/** @typedef {import("../overview-model.js").OverviewInsight} OverviewInsight */
/** @typedef {import("../overview-model.js").OverviewBoard} OverviewBoard */
/** @typedef {import("../overview-model.js").OverviewNextAction} OverviewNextAction */
/** @typedef {import("../overview-model.js").OverviewCostsSummary} OverviewCostsSummary */
/** @typedef {import("../overview-model.js").OverviewResumeSummary} OverviewResumeSummary */
/** @typedef {import("../overview-model.js").OverviewToolsSummary} OverviewToolsSummary */

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * @typedef {object} MountOverviewOptions
 * @property {typeof fetch} [fetchImpl]
 */

/**
 * @typedef {object} OverviewController
 * @property {HTMLElement} element
 * @property {() => void} onRefresh
 * @property {() => void} destroy
 */

/**
 * @typedef {{ attr: string, value: string }} FocusKey
 */

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isAbortError(value) {
  return (
    (value instanceof Error ||
      (typeof DOMException !== "undefined" && value instanceof DOMException)) &&
    value.name === "AbortError"
  );
}

/**
 * @param {Document} doc
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeAttr(value) {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replaceAll('"', '\\"');
}

/**
 * @param {Document} doc
 * @param {HTMLElement} container
 * @returns {FocusKey | null}
 */
function captureFocusKey(doc, container) {
  const active = doc.activeElement;
  if (!(active instanceof HTMLElement) || !container.contains(active)) return null;
  for (const attr of ["data-ov-link", "data-focus-key", "data-testid"]) {
    const val = active.getAttribute(attr);
    if (val !== null) return { attr, value: val };
  }
  return null;
}

/**
 * @param {HTMLElement} container
 * @param {FocusKey | null} key
 * @param {HTMLElement | null} [fallback]
 */
function restoreFocusKey(container, key, fallback) {
  if (key === null) return;
  const escaped = escapeAttr(key.value);
  const target = container.querySelector(`[${key.attr}="${escaped}"]`);
  if (target instanceof HTMLElement) {
    target.focus({ preventScroll: true });
    return;
  }
  if (fallback instanceof HTMLElement) {
    fallback.focus({ preventScroll: true });
  }
}

/**
 * OV2 compact system status lights. Each light links to the page that
 * inspects or fixes it, and names its state in text for screen readers.
 *
 * @param {Document} doc
 * @param {OverviewPulse} pulse
 * @returns {HTMLElement}
 */
function buildStatusLightRow(doc, pulse) {
  const nav = el(doc, "section", "ov-lights");
  nav.setAttribute("aria-labelledby", "ov-lights-heading");
  nav.setAttribute("data-testid", "overview-lights");
  const lightsHeading = el(doc, "h2", "ov-sr-only", "System status");
  lightsHeading.id = "ov-lights-heading";
  nav.append(lightsHeading);
  const list = el(doc, "ul", "ov-lights-list");
  for (const light of buildStatusLights(pulse)) {
    const li = el(doc, "li", "ov-light-item");
    const link = doc.createElement("a");
    link.className = "ov-light";
    link.href = light.href;
    link.setAttribute("data-state", light.state);
    link.setAttribute("data-ov-link", "light-" + light.key);
    link.setAttribute("data-testid", "overview-light-" + light.key);
    const dot = el(doc, "span", "ov-light-dot");
    dot.setAttribute("aria-hidden", "true");
    const text = el(doc, "span", "ov-light-text");
    text.append(
      el(doc, "span", "ov-light-label", light.label),
      el(doc, "span", "ov-light-detail", light.detail),
    );
    const sr = el(doc, "span", "ov-sr-only", ", " + light.stateLabel);
    link.append(dot, text, sr);
    li.append(link);
    list.append(li);
  }
  nav.append(list);
  return nav;
}

/**
 * OV3 "Needs you now" alert chips, or a calm quiet state.
 *
 * @param {Document} doc
 * @param {OverviewPulse} pulse
 * @returns {HTMLElement}
 */
function buildNeedsYou(doc, pulse) {
  const chips = buildAlertChips(pulse);
  const box = el(doc, "section", "ov-needs");
  box.setAttribute("aria-labelledby", "ov-needs-heading");
  box.setAttribute("data-testid", "overview-needs");
  const head = el(doc, "div", "ov-needs-head");
  const title = el(doc, "h2", "ov-needs-title", "Needs You Now");
  title.id = "ov-needs-heading";
  head.append(title);
  if (chips.length > 0) {
    const count = el(doc, "span", "ov-panel-count", String(chips.length));
    count.setAttribute("aria-label", chips.length === 1 ? "1 item" : chips.length + " items");
    head.append(count);
  }
  box.append(head);

  if (chips.length === 0) {
    const quiet = el(doc, "p", "ov-needs-quiet", "All clear. Nothing needs you right now.");
    quiet.setAttribute("data-testid", "overview-needs-quiet");
    box.append(quiet);
    return box;
  }

  const list = el(doc, "ul", "ov-needs-list");
  for (const chip of chips) {
    const li = el(doc, "li", "ov-needs-item");
    const link = doc.createElement("a");
    link.className = "ov-chip";
    link.href = chip.href;
    link.setAttribute("data-level", chip.level);
    link.setAttribute("data-ov-link", "chip-" + chip.key);
    link.setAttribute("data-testid", "overview-chip-" + chip.key);
    const dot = el(doc, "span", "ov-chip-dot");
    dot.setAttribute("aria-hidden", "true");
    link.append(dot, el(doc, "span", "ov-chip-label", chip.label));
    li.append(link);
    list.append(li);
  }
  box.append(list);
  return box;
}

/**
 * OV4 SVG bar sparkline. Built with createElementNS and attributes only, so it
 * stays inside the strict CSP. Flat or empty series draw a quiet baseline.
 *
 * @param {Document} doc
 * @param {readonly number[]} series
 * @param {string} subject
 * @param {string} windowText
 * @param {string} testId
 * @returns {SVGSVGElement}
 */
function buildSparkline(doc, series, subject, windowText, testId) {
  const geo = sparklineLine(series);
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", geo.flat ? "ov-spark is-flat" : "ov-spark");
  svg.setAttribute("viewBox", "0 0 " + geo.width + " " + geo.height);
  svg.setAttribute("width", String(geo.width));
  svg.setAttribute("height", String(geo.height));
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", sparklineSummary(subject, series, windowText));
  svg.setAttribute("focusable", "false");
  svg.setAttribute("data-testid", testId);
  if (geo.area) {
    const area = doc.createElementNS(SVG_NS, "polygon");
    area.setAttribute("points", geo.area);
    area.setAttribute("class", "ov-spark-area");
    svg.append(area);
  }
  const line = doc.createElementNS(SVG_NS, "polyline");
  line.setAttribute("points", geo.line);
  line.setAttribute("class", "ov-spark-line");
  svg.append(line);
  if (geo.last) {
    const dot = doc.createElementNS(SVG_NS, "circle");
    dot.setAttribute("cx", String(geo.last.x));
    dot.setAttribute("cy", String(geo.last.y));
    dot.setAttribute("r", "2");
    dot.setAttribute("class", "ov-spark-dot");
    svg.append(dot);
  }
  return svg;
}

/**
 * @param {Document} doc
 * @param {string} label
 * @param {string} value
 * @param {string} subtext
 * @param {string} testId
 * @param {"accent" | "violet" | "gold" | "neutral"} tone
 * @param {SVGSVGElement} [spark]
 * @returns {HTMLElement}
 */
function buildKpiCard(doc, label, value, subtext, testId, tone, spark) {
  const card = el(doc, "div", "ov-kpi-card");
  card.setAttribute("data-testid", testId);
  card.setAttribute("data-tone", tone);

  const top = el(doc, "div", "ov-kpi-top");
  const labelEl = el(doc, "p", "ov-kpi-label", label);
  top.append(labelEl);
  if (spark) top.append(spark);
  const valueEl = el(doc, "p", "ov-kpi-value", value);
  const subEl = el(doc, "p", "ov-kpi-sub", subtext);

  card.append(top, valueEl, subEl);
  return card;
}

/**
 * @param {Document} doc
 * @param {OverviewResponse} data
 * @returns {HTMLElement}
 */
function buildKpiGrid(doc, data) {
  const { kpis } = data;
  const grid = el(doc, "div", "ov-kpi-grid");
  grid.setAttribute("data-testid", "overview-kpis");
  grid.setAttribute("data-ed-panel", "kpis");

  const offersSub = kpis.offers === 1 ? "1 offer" : `${kpis.offers} offers`;
  const recentSub = kpis.recent7d === 1 ? "role updated or applied" : "roles updated or applied";
  const scoreSub =
    kpis.topScore !== null
      ? `Top ${formatKpiScore(kpis.topScore)} across ${kpis.scoredCount} scored`
      : "No scored roles yet";

  const sparks = data.pulse.sparks;
  const windowText = "in the last 14 days";
  grid.append(
    buildKpiCard(
      doc,
      "Active Roles",
      String(kpis.active),
      `of ${kpis.total} total`,
      "kpi-active",
      "accent",
      buildSparkline(
        doc,
        sparks.active,
        "Currently active roles by their date",
        windowText,
        "kpi-active-spark",
      ),
    ),
    buildKpiCard(
      doc,
      "Interviews",
      String(kpis.interviewing),
      offersSub,
      "kpi-interviews",
      "violet",
      buildSparkline(
        doc,
        sparks.interviews,
        "Interviews by interview date",
        windowText,
        "kpi-interviews-spark",
      ),
    ),
    buildKpiCard(
      doc,
      "Last 7 Days",
      String(kpis.recent7d),
      recentSub,
      "kpi-recent",
      "neutral",
      buildSparkline(doc, sparks.recent, "Roles by their date", windowText, "kpi-recent-spark"),
    ),
    buildKpiCard(
      doc,
      "Average Score",
      formatKpiScore(kpis.averageScore),
      scoreSub,
      "kpi-score",
      "gold",
      buildSparkline(
        doc,
        sparks.scored,
        "Average Score, scored roles by their date",
        windowText,
        "kpi-score-spark",
      ),
    ),
  );
  return grid;
}

/**
 * @param {Document} doc
 * @param {OverviewAttentionItem[]} items
 * @returns {HTMLElement}
 */
function buildAttentionSection(doc, items) {
  const card = el(doc, "section", "ov-panel");
  card.setAttribute("aria-labelledby", "ov-attention-heading");
  card.setAttribute("data-testid", "overview-attention");
  card.setAttribute("data-ed-panel", "attention");

  const head = el(doc, "div", "ov-panel-head");
  const title = el(doc, "h2", "ov-panel-title", "Needs Attention");
  title.setAttribute("data-ed-title-for", "attention");
  title.id = "ov-attention-heading";
  const countBadge = el(doc, "span", "ov-panel-count", String(items.length));
  countBadge.setAttribute("aria-label", items.length === 1 ? "1 item" : `${items.length} items`);
  head.append(title, countBadge);
  card.append(head);

  if (items.length === 0) {
    const empty = el(
      doc,
      "p",
      "ov-panel-empty",
      "All caught up. No open roles need action right now.",
    );
    card.append(empty);
    return card;
  }

  const list = el(doc, "ul", "ov-attention-list");
  for (const item of items) {
    const li = el(doc, "li", "ov-attention-item");
    const link = doc.createElement("a");
    link.className = "ov-attention-link";
    link.href = hashForApplication(item.id);
    link.setAttribute("data-ov-link", `attention-${item.id}`);
    link.setAttribute("data-testid", `overview-attention-${item.id}`);

    const mainRow = el(doc, "div", "ov-attention-main");
    const titleWrap = el(doc, "div", "ov-attention-titles");
    const company = el(doc, "span", "ov-attention-company", item.company || "Unknown company");
    const role = el(doc, "span", "ov-attention-role", item.role || "Untitled role");
    titleWrap.append(company, role);

    const reason = el(doc, "span", "ov-reason-badge", item.reasonLabel);
    reason.setAttribute("data-reason-tone", attentionReasonTone(item.reasonCode));
    mainRow.append(titleWrap, reason);

    const metaRow = el(doc, "div", "ov-attention-meta");
    const numEl = el(doc, "span", "ov-meta-num", `#${item.num}`);

    const statusPill = el(doc, "span", "apps-status-pill", item.statusLabel);
    statusPill.setAttribute("data-tone", statusTone(item.statusId, item.terminal));

    const grade = scoreGrade(item.score, item.scoreText);
    const scoreBadge = el(doc, "span", "apps-score-badge", grade.label);
    scoreBadge.setAttribute("data-tier", grade.tier);

    const dateText = item.appliedDate ?? item.date;
    const dateEl = el(doc, "span", "ov-meta-date", dateText || "No date");

    metaRow.append(numEl, statusPill, scoreBadge, dateEl);
    link.append(mainRow, metaRow);
    li.append(link);
    list.append(li);
  }
  card.append(list);
  return card;
}

/**
 * @param {Document} doc
 * @param {OverviewStatusBucket[]} breakdown
 * @param {number} total
 * @returns {HTMLElement}
 */
function buildBreakdownSection(doc, breakdown, total) {
  const card = el(doc, "section", "ov-panel");
  card.setAttribute("aria-labelledby", "ov-breakdown-heading");
  card.setAttribute("data-testid", "overview-breakdown");
  card.setAttribute("data-ed-panel", "breakdown");

  const head = el(doc, "div", "ov-panel-head");
  const title = el(doc, "h2", "ov-panel-title", "Pipeline Breakdown");
  title.setAttribute("data-ed-title-for", "breakdown");
  title.id = "ov-breakdown-heading";
  const totalBadge = el(doc, "span", "ov-panel-count", `${total} total`);
  totalBadge.setAttribute("aria-label", `${total} total applications`);
  head.append(title, totalBadge);
  card.append(head);

  if (breakdown.length === 0) {
    card.append(el(doc, "p", "ov-panel-empty", "No statuses indexed yet."));
    return card;
  }

  const list = el(doc, "ul", "ov-breakdown-list");
  for (const bucket of breakdown) {
    const li = el(doc, "li", "ov-breakdown-row");
    li.setAttribute("data-testid", `overview-bucket-${bucket.id}`);

    const top = el(doc, "div", "ov-breakdown-top");
    const tone = statusTone(bucket.id === "other" ? null : bucket.id, bucket.terminal);
    const pill = el(doc, "span", "apps-status-pill", bucket.label);
    pill.setAttribute("data-tone", tone);

    const stats = el(doc, "span", "ov-breakdown-stats", `${bucket.count} (${bucket.share}%)`);
    top.append(pill, stats);

    const bar = doc.createElement("progress");
    bar.className = "ov-bar";
    bar.max = 100;
    bar.value = bucket.share;
    bar.setAttribute("data-tone", tone);
    bar.setAttribute(
      "aria-label",
      `${bucket.label}: ${bucket.count} applications, ${bucket.share}%`,
    );

    li.append(top, bar);
    list.append(li);
  }
  card.append(list);

  const footer = el(doc, "div", "ov-panel-footer");
  const allLink = doc.createElement("a");
  allLink.className = "ov-inline-link";
  allLink.href = hashFor("applications");
  allLink.setAttribute("data-ov-link", "breakdown-all");
  allLink.textContent = "Browse All Applications";
  footer.append(allLink);
  card.append(footer);

  return card;
}

/**
 * @param {Document} doc
 * @param {OverviewActivityItem[]} activity
 * @returns {HTMLElement}
 */
function buildActivitySection(doc, activity) {
  const card = el(doc, "section", "ov-panel");
  card.setAttribute("aria-labelledby", "ov-activity-heading");
  card.setAttribute("data-testid", "overview-activity");
  card.setAttribute("data-ed-panel", "activity");

  const head = el(doc, "div", "ov-panel-head");
  const title = el(doc, "h2", "ov-panel-title", "Recent Activity");
  title.setAttribute("data-ed-title-for", "activity");
  title.id = "ov-activity-heading";
  const countBadge = el(doc, "span", "ov-panel-count", String(activity.length));
  countBadge.setAttribute(
    "aria-label",
    activity.length === 1 ? "1 event" : `${activity.length} events`,
  );
  head.append(title, countBadge);
  card.append(head);

  if (activity.length === 0) {
    card.append(el(doc, "p", "ov-panel-empty", "No recent activity logged yet."));
    return card;
  }

  const list = el(doc, "ol", "ov-activity-list");
  for (let i = 0; i < activity.length; i += 1) {
    const item = activity[i];
    if (!item) continue;
    const li = el(doc, "li", "ov-activity-item");
    li.setAttribute("data-testid", `overview-activity-${i}`);

    const top = el(doc, "div", "ov-activity-top");
    const dateEl = el(doc, "span", "ov-activity-date", item.date || "No date");
    const transitionEl = el(doc, "span", "apps-status-pill", formatActivityTransition(item));
    transitionEl.setAttribute("data-tone", statusTone(item.statusId, item.terminal));
    top.append(dateEl, transitionEl);

    const subjectWrap = el(doc, "div", "ov-activity-subject");
    if (item.applicationId !== null) {
      const link = doc.createElement("a");
      link.className = "ov-activity-link";
      link.href = hashForApplication(item.applicationId);
      link.setAttribute("data-ov-link", `activity-${item.key}`);
      const label = item.company
        ? `#${item.num} ${item.company}${item.role ? ` - ${item.role}` : ""}`
        : `Application #${item.num}`;
      link.textContent = label;
      subjectWrap.append(link);
    } else if (item.ambiguous) {
      subjectWrap.append(
        el(doc, "span", "ov-activity-muted", `#${item.num} (shared tracker number)`),
      );
    } else {
      subjectWrap.append(el(doc, "span", "ov-activity-muted", `Application #${item.num}`));
    }

    li.append(top, subjectWrap);

    if (item.note.trim() !== "") {
      li.append(el(doc, "p", "ov-activity-note", item.note));
    }

    list.append(li);
  }
  card.append(list);
  return card;
}

/**
 * OV5: Pipeline flow (score tier -> current outcome for sent applications).
 * Pure SVG geometry + accessible summary list. Zero inline styles.
 *
 * @param {Document} doc
 * @param {OverviewFlow} flow
 * @returns {HTMLElement}
 */
function buildFlowSection(doc, flow) {
  const card = el(doc, "section", "ov-panel ov-flow-panel");
  card.setAttribute("aria-labelledby", "ov-flow-heading");
  card.setAttribute("data-testid", "overview-flow");

  const head = el(doc, "div", "ov-panel-head");
  const titleWrap = el(doc, "div", "ov-panel-title-wrap");
  const title = el(doc, "h2", "ov-panel-title", "Pipeline Flow");
  title.id = "ov-flow-heading";
  const sub = el(
    doc,
    "p",
    "ov-panel-sub",
    "Sent applications grouped by score tier and where they stand today.",
  );
  titleWrap.append(title, sub);
  const countBadge = el(doc, "span", "ov-panel-count", String(flow.total));
  countBadge.setAttribute(
    "aria-label",
    flow.total === 1 ? "1 sent application" : `${flow.total} sent applications`,
  );
  head.append(titleWrap, countBadge);
  card.append(head);

  if (flow.total === 0 || flow.tiers.length === 0 || flow.outcomes.length === 0) {
    card.append(
      el(
        doc,
        "p",
        "ov-panel-empty",
        "No sent applications yet. Pipeline flow fills in after your first submission.",
      ),
    );
    return card;
  }

  const FLOW_H = 220;
  const layout = computeFlowLayout(flow, FLOW_H, 10, 32);
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ov-flow-svg");
  svg.setAttribute("viewBox", `0 0 600 ${FLOW_H}`);
  svg.setAttribute("role", "img");
  const tierSummary = flow.tiers.map((t) => `${t.label}: ${t.count}`).join(", ");
  const outSummary = flow.outcomes.map((o) => `${o.label}: ${o.count}`).join(", ");
  svg.setAttribute("aria-label", `Pipeline flow. By fit: ${tierSummary}. Outcomes: ${outSummary}.`);

  // Ribbons
  for (const r of layout.ribbons) {
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("class", `ov-flow-ribbon ov-flow-tier-${r.from}`);
    path.setAttribute("d", r.d);
    const titleNode = doc.createElementNS(SVG_NS, "title");
    titleNode.textContent = `${r.fromLabel} to ${r.toLabel}: ${r.count}`;
    path.append(titleNode);
    svg.append(path);
  }

  // Left tier nodes
  for (const node of layout.leftNodes) {
    const g = doc.createElementNS(SVG_NS, "g");
    g.setAttribute("class", `ov-flow-node ov-flow-node-left ov-flow-tier-${node.id}`);
    const rect = doc.createElementNS(SVG_NS, "rect");
    rect.setAttribute("class", "ov-flow-box");
    rect.setAttribute("x", "0");
    rect.setAttribute("y", node.y.toFixed(1));
    rect.setAttribute("width", "150");
    rect.setAttribute("height", node.h.toFixed(1));
    rect.setAttribute("rx", "8");

    const bar = doc.createElementNS(SVG_NS, "rect");
    bar.setAttribute("class", "ov-flow-bar");
    bar.setAttribute("x", "146");
    bar.setAttribute("y", node.y.toFixed(1));
    bar.setAttribute("width", "4");
    bar.setAttribute("height", node.h.toFixed(1));
    bar.setAttribute("rx", "2");

    const pct = doc.createElementNS(SVG_NS, "text");
    pct.setAttribute("class", "ov-flow-val");
    pct.setAttribute("x", "12");
    pct.setAttribute("y", (node.y + Math.min(20, node.h * 0.52)).toFixed(1));
    pct.textContent = `${node.share}%`;

    const lbl = doc.createElementNS(SVG_NS, "text");
    lbl.setAttribute("class", "ov-flow-lbl");
    lbl.setAttribute("x", node.h < 42 ? "50" : "12");
    lbl.setAttribute("y", (node.y + (node.h < 42 ? Math.min(20, node.h * 0.52) : 36)).toFixed(1));
    lbl.textContent = node.label;

    g.append(rect, bar, pct, lbl);
    svg.append(g);
  }

  // Right outcome nodes
  for (const node of layout.rightNodes) {
    const g = doc.createElementNS(SVG_NS, "g");
    g.setAttribute("class", `ov-flow-node ov-flow-node-right ov-flow-out-${node.id}`);
    const rect = doc.createElementNS(SVG_NS, "rect");
    rect.setAttribute("class", "ov-flow-box");
    rect.setAttribute("x", "450");
    rect.setAttribute("y", node.y.toFixed(1));
    rect.setAttribute("width", "150");
    rect.setAttribute("height", node.h.toFixed(1));
    rect.setAttribute("rx", "8");

    const bar = doc.createElementNS(SVG_NS, "rect");
    bar.setAttribute("class", "ov-flow-bar");
    bar.setAttribute("x", "450");
    bar.setAttribute("y", node.y.toFixed(1));
    bar.setAttribute("width", "4");
    bar.setAttribute("height", node.h.toFixed(1));
    bar.setAttribute("rx", "2");

    const val = doc.createElementNS(SVG_NS, "text");
    val.setAttribute("class", "ov-flow-val");
    val.setAttribute("x", "464");
    val.setAttribute("y", (node.y + Math.min(20, node.h * 0.52)).toFixed(1));
    val.textContent = String(node.count);

    const lbl = doc.createElementNS(SVG_NS, "text");
    lbl.setAttribute("class", "ov-flow-lbl");
    lbl.setAttribute("x", node.h < 42 ? "498" : "464");
    lbl.setAttribute("y", (node.y + (node.h < 42 ? Math.min(20, node.h * 0.52) : 36)).toFixed(1));
    lbl.textContent = node.label;

    g.append(rect, bar, val, lbl);
    svg.append(g);
  }

  const wrap = el(doc, "div", "ov-flow-wrap");
  wrap.append(svg);
  card.append(wrap);

  // Readable summary pills (real list) for score tiers and outcomes. They stay legible on
  // phones and grow with the 200% text setting, unlike the fixed-size SVG labels.
  const legend = el(doc, "ul", "ov-flow-summary");
  legend.setAttribute("aria-label", "Pipeline Flow Summary");
  for (const tier of flow.tiers) {
    const li = el(doc, "li", "ov-flow-pill ov-flow-pill-tier");
    li.setAttribute("data-tier", tier.id);
    const dot = el(doc, "span", "ov-flow-pill-dot");
    dot.setAttribute("aria-hidden", "true");
    li.append(
      dot,
      el(doc, "span", "ov-flow-pill-label", tier.label),
      el(doc, "span", "ov-flow-pill-count", `${tier.count} (${tier.share}%)`),
    );
    legend.append(li);
  }
  for (const out of flow.outcomes) {
    const li = el(doc, "li", "ov-flow-pill");
    li.setAttribute("data-outcome", out.id);
    li.append(
      el(doc, "span", "ov-flow-pill-label", out.label),
      el(doc, "span", "ov-flow-pill-count", `${out.count} (${out.share}%)`),
    );
    legend.append(li);
  }
  card.append(legend);
  // Tier-to-outcome counts as readable text, so the ribbon details are not tooltip-only.
  if (flow.links.length > 0) {
    const tierLabels = new Map(flow.tiers.map((tier) => [tier.id, tier.label]));
    const outcomeLabels = new Map(flow.outcomes.map((out) => [out.id, out.label]));
    const paths = el(doc, "ul", "ov-flow-paths");
    paths.setAttribute("aria-label", "Pipeline Flow Paths");
    paths.setAttribute("data-testid", "overview-flow-paths");
    for (const link of flow.links) {
      const li = el(doc, "li", "ov-flow-path");
      li.append(
        el(
          doc,
          "span",
          "ov-flow-path-label",
          `${tierLabels.get(link.from) ?? link.from} to ${outcomeLabels.get(link.to) ?? link.to}`,
        ),
        el(doc, "span", "ov-flow-path-count", String(link.count)),
      );
      paths.append(li);
    }
    card.append(paths);
  }
  return card;
}

/**
 * OV6: Applications per week (8 Monday-to-Sunday weeks with interactive readout).
 * Pure SVG bars + keyboard-accessible week selector buttons. Zero inline styles.
 *
 * @param {Document} doc
 * @param {OverviewWeekly} weekly
 * @param {string | null} selectedWeekFrom
 * @param {(from: string) => void} onSelectWeek
 * @returns {HTMLElement}
 */
function buildWeeklySection(doc, weekly, selectedWeekFrom, onSelectWeek) {
  const card = el(doc, "section", "ov-panel ov-weekly-panel");
  card.setAttribute("aria-labelledby", "ov-weekly-heading");
  card.setAttribute("data-testid", "overview-weekly");

  const head = el(doc, "div", "ov-panel-head");
  const titleWrap = el(doc, "div", "ov-panel-title-wrap");
  const title = el(doc, "h2", "ov-panel-title", "Applications per Week");
  title.id = "ov-weekly-heading";
  const legend = el(doc, "div", "ov-weekly-legend");
  const sentChip = el(doc, "span", "ov-weekly-legend-item");
  sentChip.append(el(doc, "span", "ov-legend-dot ov-legend-sent"), doc.createTextNode("Sent"));
  const replyChip = el(doc, "span", "ov-weekly-legend-item");
  replyChip.append(
    el(doc, "span", "ov-legend-dot ov-legend-reply"),
    doc.createTextNode("First Replies"),
  );
  legend.append(sentChip, replyChip);
  titleWrap.append(title, legend);
  head.append(titleWrap);
  card.append(head);

  if (weekly.hotIndex === null && weekly.maxSeries === 0) {
    card.append(el(doc, "p", "ov-panel-empty", "No applications sent in the last eight weeks."));
    return card;
  }

  const matchedIdx =
    selectedWeekFrom !== null ? weekly.weeks.findIndex((w) => w.from === selectedWeekFrom) : -1;
  const activeIdx = matchedIdx >= 0 ? matchedIdx : (weekly.hotIndex ?? weekly.weeks.length - 1);
  const activeWeek = weekly.weeks[activeIdx];
  const isCurrentWeek = activeIdx === weekly.weeks.length - 1;

  const readout = el(doc, "div", "ov-weekly-readout");
  readout.setAttribute("data-testid", "overview-weekly-readout");
  if (activeWeek) {
    const rangeLabel = `${formatWeekRange(activeWeek.from, activeWeek.to)}${isCurrentWeek ? " (This week)" : ""}`;
    const repliesText = activeWeek.replies === 1 ? "1 reply" : `${activeWeek.replies} replies`;
    const ivText =
      activeWeek.interviews === 1 ? "1 interview" : `${activeWeek.interviews} interviews`;
    readout.append(
      el(doc, "span", "ov-weekly-range", rangeLabel),
      el(doc, "strong", "ov-weekly-total", `${activeWeek.applied} sent`),
      el(doc, "span", "ov-weekly-sub", `${repliesText}, ${ivText}`),
    );
  }
  card.append(readout);

  const step = weeklyScaleStep(weekly.maxSeries);
  const top = step * 4;
  const chartW = 520;
  const chartH = 148;
  const padL = 32;
  const padR = 8;
  const padT = 10;
  const padB = 22;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padT - padB;
  const colW = plotW / weekly.weeks.length;

  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ov-weekly-svg");
  svg.setAttribute("viewBox", `0 0 ${chartW} ${chartH}`);
  svg.setAttribute("aria-hidden", "true");

  // Horizontal gridlines and y-axis labels
  for (let k = 0; k <= 4; k += 1) {
    const y = padT + plotH - (plotH * k) / 4;
    const line = doc.createElementNS(SVG_NS, "line");
    line.setAttribute("class", "ov-weekly-gridline");
    line.setAttribute("x1", String(padL));
    line.setAttribute("x2", String(chartW - padR));
    line.setAttribute("y1", y.toFixed(1));
    line.setAttribute("y2", y.toFixed(1));
    svg.append(line);

    const tick = doc.createElementNS(SVG_NS, "text");
    tick.setAttribute("class", "ov-weekly-tick");
    tick.setAttribute("x", String(padL - 6));
    tick.setAttribute("y", (y + 3.5).toFixed(1));
    tick.textContent = String(step * k);
    svg.append(tick);
  }

  for (let i = 0; i < weekly.weeks.length; i += 1) {
    const w = weekly.weeks[i];
    if (!w) continue;
    const cx = padL + colW * i + colW / 2;
    const barW = Math.min(28, colW * 0.48);
    const barH = w.applied > 0 ? Math.max(4, (plotH * w.applied) / top) : 2;
    const barY = padT + plotH - barH;

    const rect = doc.createElementNS(SVG_NS, "rect");
    rect.setAttribute(
      "class",
      `ov-weekly-bar${i === activeIdx ? " is-active" : ""}${w.applied === 0 ? " is-zero" : ""}`,
    );
    rect.setAttribute("x", (cx - barW / 2).toFixed(1));
    rect.setAttribute("y", barY.toFixed(1));
    rect.setAttribute("width", barW.toFixed(1));
    rect.setAttribute("height", barH.toFixed(1));
    rect.setAttribute("rx", "4");
    svg.append(rect);

    if (w.replies > 0) {
      const ry = padT + plotH - Math.max(4, (plotH * w.replies) / top);
      const dot = doc.createElementNS(SVG_NS, "circle");
      dot.setAttribute("class", "ov-weekly-reply-dot");
      dot.setAttribute("cx", cx.toFixed(1));
      dot.setAttribute("cy", ry.toFixed(1));
      dot.setAttribute("r", "4");
      svg.append(dot);
    }

    const lbl = doc.createElementNS(SVG_NS, "text");
    lbl.setAttribute("class", `ov-weekly-xlabel${i === activeIdx ? " is-active" : ""}`);
    lbl.setAttribute("x", cx.toFixed(1));
    lbl.setAttribute("y", String(chartH - 5));
    lbl.textContent = formatShortDay(w.from);
    svg.append(lbl);
  }

  const chartWrap = el(doc, "div", "ov-weekly-chart");
  chartWrap.append(svg);
  card.append(chartWrap);

  // Interactive week selector buttons for mouse and keyboard access
  const selector = el(doc, "div", "ov-weekly-tabs");
  selector.setAttribute("role", "group");
  selector.setAttribute("aria-label", "Select week");
  for (let i = 0; i < weekly.weeks.length; i += 1) {
    const w = weekly.weeks[i];
    if (!w) continue;
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "ov-weekly-tab";
    btn.setAttribute("aria-pressed", i === activeIdx ? "true" : "false");
    btn.setAttribute("data-testid", `overview-week-${i}`);
    // Key by week start date so focus stays on the same week after a Monday rollover.
    btn.setAttribute("data-ov-link", `week-${w.from}`);
    const label = formatShortDay(w.from) || w.from;
    btn.setAttribute(
      "aria-label",
      `Week of ${label}: ${w.applied} sent, ${w.replies} replies, ${w.interviews} interviews`,
    );
    btn.textContent = label;
    btn.addEventListener("click", () => onSelectWeek(w.from));
    selector.append(btn);
  }
  card.append(selector);
  return card;
}

/**
 * OV7: Insights (up to 3 plain-language, data-backed cards).
 *
 * @param {Document} doc
 * @param {OverviewInsight[]} insights
 * @returns {HTMLElement}
 */
function buildInsightsSection(doc, insights) {
  const card = el(doc, "section", "ov-panel ov-insights-panel");
  card.setAttribute("aria-labelledby", "ov-insights-heading");
  card.setAttribute("data-testid", "overview-insights");

  const head = el(doc, "div", "ov-panel-head");
  const titleWrap = el(doc, "div", "ov-panel-title-wrap");
  const title = el(doc, "h2", "ov-panel-title", "Insights");
  title.id = "ov-insights-heading";
  const sub = el(
    doc,
    "p",
    "ov-panel-sub",
    "Counted from your tracker, status log, and workspace activity.",
  );
  titleWrap.append(title, sub);
  if (insights.length > 0) {
    const badge = el(doc, "span", "ov-panel-count", String(insights.length));
    badge.setAttribute(
      "aria-label",
      insights.length === 1 ? "1 insight" : `${insights.length} insights`,
    );
    head.append(titleWrap, badge);
  } else {
    head.append(titleWrap);
  }
  card.append(head);

  if (insights.length === 0) {
    card.append(
      el(
        doc,
        "p",
        "ov-panel-empty",
        "Nothing stands out right now. Insights appear here as your pipeline moves.",
      ),
    );
    return card;
  }

  const grid = el(doc, "div", "ov-insights-grid");
  for (const ins of insights) {
    const art = el(doc, "article", "ov-insight-card");
    art.setAttribute("data-tone", ins.tone);
    art.setAttribute("data-testid", `overview-insight-${ins.id}`);

    const tag = el(doc, "span", "ov-insight-tag", ins.tag);
    const h3 = el(doc, "h3", "ov-insight-title", ins.title);
    const body = el(doc, "p", "ov-insight-body", ins.body);
    const cta = doc.createElement("a");
    cta.className = "ov-inline-link ov-insight-cta";
    cta.href = ins.href;
    cta.setAttribute("data-ov-link", `insight-${ins.id}`);
    cta.textContent = ins.cta;

    art.append(tag, h3, body, cta);
    grid.append(art);
  }
  card.append(grid);
  return card;
}

/**
 * OV11: Pipeline board (5 active progression columns + closed count footer).
 *
 * @param {Document} doc
 * @param {OverviewBoard} board
 * @returns {HTMLElement}
 */
function buildPipelineBoardSection(doc, board) {
  const card = el(doc, "section", "ov-panel ov-board-panel");
  card.setAttribute("aria-labelledby", "ov-board-heading");
  card.setAttribute("data-testid", "overview-board");

  const head = el(doc, "div", "ov-panel-head");
  const titleWrap = el(doc, "div", "ov-panel-title-wrap");
  const title = el(doc, "h2", "ov-panel-title", "Pipeline Board");
  title.id = "ov-board-heading";
  const sub = el(
    doc,
    "p",
    "ov-panel-sub",
    "Active roles across each stage from evaluation to offer.",
  );
  titleWrap.append(title, sub);
  const metaBadge = el(doc, "span", "ov-panel-count", `${board.activeCount} active`);
  head.append(titleWrap, metaBadge);
  card.append(head);

  const columnsWrap = el(doc, "div", "ov-board-columns");
  for (const col of board.columns) {
    const colEl = el(doc, "div", "ov-board-col");
    colEl.setAttribute("data-stage", col.id);
    colEl.setAttribute("data-testid", `overview-board-col-${col.id}`);

    const colHead = el(doc, "div", "ov-board-col-head");
    colHead.append(
      el(doc, "h3", "ov-board-col-title", col.label),
      el(doc, "span", "ov-board-col-count", String(col.count)),
    );
    colEl.append(colHead);

    if (col.items.length === 0) {
      colEl.append(el(doc, "p", "ov-board-empty", "None"));
    } else {
      const list = el(doc, "ul", "ov-board-list");
      for (const item of col.items) {
        const li = el(doc, "li", "ov-board-item");
        const link = doc.createElement("a");
        link.className = "ov-board-card";
        link.href = hashForApplication(item.id);
        link.setAttribute("data-ov-link", `board-${item.id}`);

        const top = el(doc, "div", "ov-board-card-top");
        top.append(el(doc, "span", "ov-board-company", item.company || `Role #${item.num}`));
        if (item.score !== null) {
          const scoreEl = el(doc, "span", "ov-board-score", item.score.toFixed(1));
          scoreEl.setAttribute("data-grade", scoreGrade(item.score, item.scoreText).tier);
          top.append(scoreEl);
        }
        const roleEl = el(doc, "span", "ov-board-role", item.role || "Role details");
        link.append(top, roleEl);
        li.append(link);
        list.append(li);
      }
      colEl.append(list);
      if (col.overflowCount > 0) {
        const more = doc.createElement("a");
        more.className = "ov-board-more";
        more.href = hashFor("applications");
        more.textContent = `+${col.overflowCount} more`;
        more.setAttribute("data-focus-key", `board-more-${col.id}`);
        more.setAttribute("data-ov-link", `board-more-${col.id}`);
        colEl.append(more);
      }
    }
    columnsWrap.append(colEl);
  }
  card.append(columnsWrap);

  const footer = el(doc, "div", "ov-panel-footer ov-board-footer");
  footer.append(
    el(
      doc,
      "span",
      "ov-board-closed-note",
      board.closedCount === 1
        ? "1 closed role archived"
        : `${board.closedCount} closed roles archived`,
    ),
  );
  const browseLink = doc.createElement("a");
  browseLink.className = "ov-inline-link";
  browseLink.href = hashFor("applications");
  browseLink.setAttribute("data-ov-link", "board-all");
  browseLink.textContent = "Open Applications";
  footer.append(browseLink);
  card.append(footer);
  return card;
}

/**
 * OV12: Next actions (open Action Queue items merged with pipeline next steps).
 *
 * @param {Document} doc
 * @param {OverviewNextAction[]} actions
 * @param {string | null} [queueError]
 * @returns {HTMLElement}
 */
function buildNextActionsSection(doc, actions, queueError = null) {
  const card = el(doc, "section", "ov-panel ov-next-panel");
  card.setAttribute("aria-labelledby", "ov-next-heading");
  card.setAttribute("data-testid", "overview-next-actions");

  const head = el(doc, "div", "ov-panel-head");
  const title = el(doc, "h2", "ov-panel-title", "Next Actions");
  title.id = "ov-next-heading";
  const countBadge = el(doc, "span", "ov-panel-count", String(actions.length));
  countBadge.setAttribute(
    "aria-label",
    actions.length === 1 ? "1 next action" : `${actions.length} next actions`,
  );
  head.append(title, countBadge);
  card.append(head);

  if (queueError) {
    const note = el(doc, "p", "ov-next-error", queueError);
    note.setAttribute("role", "status");
    note.setAttribute("data-testid", "overview-next-queue-error");
    card.append(note);
  }

  if (actions.length === 0) {
    card.append(
      el(
        doc,
        "p",
        "ov-panel-empty",
        queueError
          ? "Pipeline next steps will show here once they apply."
          : "All caught up. No immediate next actions waiting on you.",
      ),
    );
    return card;
  }

  const list = el(doc, "ul", "ov-next-list");
  for (const item of actions) {
    const li = el(doc, "li", "ov-next-item");
    li.setAttribute("data-testid", `overview-next-${item.id}`);

    /** @type {HTMLAnchorElement | HTMLButtonElement} */
    let link;
    if (item.href) {
      const anchor = doc.createElement("a");
      anchor.href = item.href;
      if (/^https:\/\//i.test(item.href)) {
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
      }
      link = anchor;
    } else {
      // No usable destination: jump to the Action Queue panel on this page.
      const button = doc.createElement("button");
      button.type = "button";
      button.addEventListener("click", () => {
        const queue = doc.getElementById("action-queue");
        if (!(queue instanceof HTMLElement) || queue.hidden) return;
        queue.scrollIntoView({ block: "start" });
        const queueHeading = queue.querySelector("h2");
        if (queueHeading instanceof HTMLElement) {
          queueHeading.tabIndex = -1;
          queueHeading.focus({ preventScroll: true });
        }
      });
      link = button;
    }
    link.className = "ov-next-link";
    link.setAttribute("data-ov-link", `next-${item.id}`);

    const main = el(doc, "div", "ov-next-main");
    main.append(el(doc, "span", "ov-next-title", item.title));
    if (item.detail) {
      main.append(el(doc, "span", "ov-next-detail", item.detail));
    }

    const badge = el(doc, "span", "ov-next-badge", item.badge);
    badge.setAttribute("data-tone", item.tone);

    link.append(main, badge);
    li.append(link);
    list.append(li);
  }
  card.append(list);
  return card;
}

/**
 * OV8: Monthly costs card (reuses GET /api/ready careerCosts).
 *
 * @param {Document} doc
 * @param {OverviewCostsSummary} costs
 * @param {string | null} costsError
 * @returns {HTMLElement}
 */
function buildCostsSection(doc, costs, costsError) {
  const card = el(doc, "section", "ov-panel ov-costs-panel");
  card.setAttribute("aria-labelledby", "ov-costs-heading");
  card.setAttribute("data-testid", "overview-costs");

  const head = el(doc, "div", "ov-panel-head");
  const titleWrap = el(doc, "div", "ov-panel-title-wrap");
  const title = el(doc, "h2", "ov-panel-title", "Monthly Costs");
  title.id = "ov-costs-heading";
  const sub = el(doc, "p", "ov-panel-sub", costs.subtitle);
  titleWrap.append(title, sub);
  const manageLink = doc.createElement("a");
  manageLink.className = "ov-btn-link";
  manageLink.href = hashFor("ready");
  manageLink.setAttribute("data-ov-link", "costs-manage");
  manageLink.textContent = "Ready to Send";
  head.append(titleWrap, manageLink);
  card.append(head);

  if (costsError) {
    card.append(el(doc, "p", "ov-tools-error", costsError));
    return card;
  }
  if (!costs.available || costs.items.length === 0) {
    card.append(
      el(
        doc,
        "p",
        "ov-panel-empty",
        "No recurring costs listed yet. Add job search tools in Ready to Send to track monthly spend.",
      ),
    );
    return card;
  }

  const totalRow = el(doc, "div", "ov-costs-total");
  totalRow.append(
    el(doc, "strong", "ov-costs-amount", formatUsd(costs.monthlyEquivalent)),
    el(doc, "span", "ov-costs-unit", "per month equivalent"),
  );
  card.append(totalRow);

  const list = el(doc, "ul", "ov-costs-list");
  for (const item of costs.items.slice(0, 6)) {
    const li = el(doc, "li", "ov-costs-item");
    if (item.soonest) li.setAttribute("data-soonest", "true");

    const left = el(doc, "div", "ov-costs-name");
    left.append(el(doc, "span", "ov-costs-service", item.service));
    if (item.plan) {
      left.append(el(doc, "span", "ov-costs-plan", item.plan));
    }

    const right = el(doc, "div", "ov-costs-meta");
    const cycleSuffix = item.cycle === "annual" ? "/yr" : "/mo";
    right.append(el(doc, "span", "ov-costs-price", `${formatUsd(item.amount)}${cycleSuffix}`));
    const chargeLabel = item.nextCharge
      ? `Next ${formatShortDay(item.nextCharge) || item.nextCharge}`
      : "No set date";
    right.append(el(doc, "span", "ov-costs-next", chargeLabel));

    li.append(left, right);
    list.append(li);
  }
  card.append(list);

  if (costs.updated) {
    card.append(
      el(
        doc,
        "p",
        "ov-panel-footnote",
        `Updated ${formatShortDay(costs.updated) || costs.updated}.`,
      ),
    );
  }
  return card;
}

/**
 * OV9: Master resume card (reuses GET /api/profile cv) with accessible reader modal.
 *
 * @param {Document} doc
 * @param {OverviewResumeSummary} resume
 * @param {string | null} resumeError
 * @param {() => void} onOpenReader
 * @returns {HTMLElement}
 */
function buildMasterResumeSection(doc, resume, resumeError, onOpenReader) {
  const card = el(doc, "section", "ov-panel ov-resume-panel");
  card.setAttribute("aria-labelledby", "ov-resume-heading");
  card.setAttribute("data-testid", "overview-resume");

  const head = el(doc, "div", "ov-panel-head");
  const titleWrap = el(doc, "div", "ov-panel-title-wrap");
  const title = el(doc, "h2", "ov-panel-title", "Master Resume");
  title.id = "ov-resume-heading";
  title.tabIndex = -1;
  title.setAttribute("data-ov-link", "resume-heading");
  const sub = el(
    doc,
    "p",
    "ov-panel-sub",
    "Base resume used to build tailored applications and cover letters.",
  );
  titleWrap.append(title, sub);
  head.append(titleWrap);
  card.append(head);

  if (resumeError) {
    card.append(el(doc, "p", "ov-tools-error", resumeError));
    return card;
  }
  if (resume.available && resume.present && !resume.readable) {
    card.append(
      el(doc, "p", "ov-tools-error", resume.readError || "Could not read master resume (cv.md)."),
    );
    return card;
  }
  if (!resume.available || !resume.present) {
    card.append(
      el(doc, "p", "ov-panel-empty", "No master resume (cv.md) found in this workspace yet."),
    );
    const foot = el(doc, "div", "ov-resume-actions");
    const openProfile = doc.createElement("a");
    openProfile.className = "ov-btn-link";
    openProfile.href = hashFor("profile");
    openProfile.setAttribute("data-ov-link", "resume-profile");
    openProfile.textContent = "Open Profile";
    foot.append(openProfile);
    card.append(foot);
    return card;
  }

  const stats = el(doc, "div", "ov-resume-stats");
  /** @param {string} val @param {string} label */
  const statItem = (val, label) => {
    const box = el(doc, "div", "ov-resume-stat");
    box.append(
      el(doc, "strong", "ov-resume-stat-val", val),
      el(doc, "span", "ov-resume-stat-lbl", label),
    );
    return box;
  };
  stats.append(
    statItem(String(resume.sectionCount), resume.sectionCount === 1 ? "Section" : "Sections"),
    statItem(String(resume.wordCount), "Words"),
  );
  if (resume.certCount > 0) {
    stats.append(
      statItem(
        String(resume.certCount),
        resume.certCount === 1 ? "Certification" : "Certifications",
      ),
    );
  }
  card.append(stats);

  if (resume.updatedAt) {
    card.append(
      el(
        doc,
        "p",
        "ov-panel-footnote",
        `Last updated ${formatShortDay(resume.updatedAt) || resume.updatedAt}.`,
      ),
    );
  }

  const actions = el(doc, "div", "ov-resume-actions");
  const readBtn = doc.createElement("button");
  readBtn.type = "button";
  readBtn.className = "ov-btn-primary";
  readBtn.setAttribute("data-testid", "overview-resume-read");
  readBtn.setAttribute("data-ov-link", "resume-read");
  readBtn.textContent = "Read Resume";
  readBtn.addEventListener("click", onOpenReader);

  const profileLink = doc.createElement("a");
  profileLink.className = "ov-btn-link";
  profileLink.href = hashFor("profile");
  profileLink.setAttribute("data-ov-link", "resume-profile");
  profileLink.textContent = "Open Profile";

  actions.append(readBtn, profileLink);
  card.append(actions);
  return card;
}

/**
 * Renders an accessible Master Resume modal dialog using pure DOM nodes.
 *
 * @param {Document} doc
 * @param {OverviewResumeSummary} resume
 * @param {() => void} onClose
 * @returns {HTMLDialogElement}
 */
function buildResumeReaderModal(doc, resume, onClose) {
  const modal = doc.createElement("dialog");
  modal.className = "ov-modal-dialog";
  modal.setAttribute("aria-labelledby", "ov-resume-modal-title");
  modal.setAttribute("data-testid", "overview-resume-modal");

  modal.addEventListener("click", (ev) => {
    if (ev.target === modal) onClose();
  });
  modal.addEventListener("cancel", (ev) => {
    ev.preventDefault();
    onClose();
  });
  // Some browsers close a dialog on a repeated Escape without firing cancel.
  modal.addEventListener("close", () => onClose());

  const dialog = el(doc, "div", "ov-modal-card");
  const head = el(doc, "div", "ov-modal-head");
  const title = el(doc, "h2", "ov-modal-title", "Master Resume");
  title.id = "ov-resume-modal-title";
  const closeBtn = doc.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "ov-btn-link";
  closeBtn.setAttribute("data-testid", "overview-resume-close");
  closeBtn.textContent = "Close";
  closeBtn.addEventListener("click", onClose);
  head.append(title, closeBtn);

  const body = el(doc, "div", "ov-modal-body");
  for (const block of resume.blocks) {
    if (block.type === "heading") {
      const level = Math.min(5, Math.max(2, (block.level ?? 2) + 1));
      body.append(el(doc, `h${level}`, "ov-rv-heading", block.text ?? ""));
    } else if (block.type === "paragraph") {
      body.append(el(doc, "p", "ov-rv-para", block.text ?? ""));
    } else if (block.type === "list" && Array.isArray(block.items)) {
      const list = el(doc, block.ordered ? "ol" : "ul", "ov-rv-list");
      for (const it of block.items) {
        list.append(el(doc, "li", "ov-rv-li", it));
      }
      body.append(list);
    } else if (block.type === "quote") {
      body.append(el(doc, "blockquote", "ov-rv-quote", block.text ?? ""));
    } else if (block.type === "code") {
      const pre = el(doc, "pre", "ov-rv-code");
      pre.tabIndex = 0;
      pre.setAttribute("role", "region");
      pre.setAttribute("aria-label", "Resume code block");
      pre.append(el(doc, "code", "", block.text ?? ""));
      body.append(pre);
    } else if (block.type === "table" && Array.isArray(block.headers)) {
      const tableWrap = el(doc, "div", "ov-rv-table-wrap");
      tableWrap.tabIndex = 0;
      tableWrap.setAttribute("role", "region");
      tableWrap.setAttribute("aria-label", "Resume table");
      const table = el(doc, "table", "ov-rv-table");
      const thead = el(doc, "thead");
      const headRow = el(doc, "tr");
      for (const cell of block.headers) {
        const th = el(doc, "th", "", typeof cell === "string" ? cell : "");
        th.setAttribute("scope", "col");
        headRow.append(th);
      }
      thead.append(headRow);
      table.append(thead);
      if (Array.isArray(block.rows) && block.rows.length > 0) {
        const tbody = el(doc, "tbody");
        for (const row of block.rows) {
          if (!Array.isArray(row)) continue;
          const tr = el(doc, "tr");
          for (const cell of row) {
            tr.append(el(doc, "td", "", typeof cell === "string" ? cell : ""));
          }
          tbody.append(tr);
        }
        table.append(tbody);
      }
      tableWrap.append(table);
      body.append(tableWrap);
    } else if (block.type === "rule") {
      body.append(doc.createElement("hr"));
    }
  }
  if (body.childNodes.length === 0) {
    body.append(el(doc, "p", "ov-panel-empty", "Resume document is empty."));
  }

  dialog.append(head, body);
  modal.append(dialog);
  return modal;
}

/**
 * OV10: Tools summary rows with working "Recheck All" action (reuses GET /api/tools
 * and POST /api/tools/recheck).
 *
 * @param {Document} doc
 * @param {OverviewToolsSummary} tools
 * @param {boolean} rechecking
 * @param {string | null} toolsError
 * @param {() => void} onRecheckAll
 * @returns {HTMLElement}
 */
function buildToolsSection(doc, tools, rechecking, toolsError, onRecheckAll) {
  const card = el(doc, "section", "ov-panel ov-tools-panel");
  card.setAttribute("aria-labelledby", "ov-tools-heading");
  card.setAttribute("data-testid", "overview-tools");

  const head = el(doc, "div", "ov-panel-head");
  const titleWrap = el(doc, "div", "ov-panel-title-wrap");
  const title = el(doc, "h2", "ov-panel-title", "Tools and Connectors");
  title.id = "ov-tools-heading";
  titleWrap.append(title);

  if (tools.available) {
    const summaryRow = el(doc, "div", "ov-tools-summary");
    /** @type {Array<["red" | "yellow" | "gray" | "green", string]>} */
    const specs = [
      ["red", "broken"],
      ["yellow", "need a look"],
      ["gray", "not checked"],
      ["green", "working"],
    ];
    for (const [key, word] of specs) {
      const n = tools.counts[key];
      if (n <= 0) continue;
      const chip = el(doc, "span", "ov-tools-count");
      chip.setAttribute("data-status", key);
      const dot = el(doc, "span", "ov-tools-dot");
      dot.setAttribute("aria-hidden", "true");
      chip.append(dot, doc.createTextNode(`${n} ${word}`));
      summaryRow.append(chip);
    }
    const when = el(
      doc,
      "span",
      "ov-tools-when",
      tools.updated ? `Checked ${formatRelativeChecked(tools.updated)}.` : "Not checked yet.",
    );
    summaryRow.append(when);
    if (tools.hiddenCount > 0) {
      summaryRow.append(
        el(
          doc,
          "span",
          "ov-tools-when",
          tools.hiddenCount === 1
            ? "Counts include 1 hidden tool."
            : `Counts include ${tools.hiddenCount} hidden tools.`,
        ),
      );
    }
    titleWrap.append(summaryRow);
  }

  const headActions = el(doc, "div", "ov-tools-actions");
  const fullLink = doc.createElement("a");
  fullLink.className = "ov-btn-link";
  fullLink.href = hashFor("tools");
  fullLink.setAttribute("data-ov-link", "tools-full");
  fullLink.textContent = "Full List";

  const recheckBtn = doc.createElement("button");
  recheckBtn.type = "button";
  recheckBtn.className = "ov-btn-primary";
  recheckBtn.setAttribute("data-testid", "overview-tools-recheck");
  recheckBtn.setAttribute("data-ov-link", "tools-recheck");
  const busy = rechecking || tools.running;
  if (busy || !tools.available) {
    recheckBtn.setAttribute("aria-disabled", "true");
  }
  recheckBtn.textContent = busy ? "Checking..." : "Recheck All";
  recheckBtn.addEventListener("click", () => {
    if (busy || !tools.available) return;
    onRecheckAll();
  });

  headActions.append(fullLink, recheckBtn);
  head.append(titleWrap, headActions);
  card.append(head);

  if (toolsError) {
    card.append(el(doc, "p", "ov-tools-error", toolsError));
  }

  if (!tools.available || tools.visibleTools.length === 0) {
    card.append(el(doc, "p", "ov-panel-empty", "Tool status is not available yet."));
    return card;
  }

  const list = el(doc, "ul", "ov-tools-grid");
  for (const t of tools.visibleTools) {
    const li = el(doc, "li", "ov-tool-row");
    li.setAttribute("data-status", t.status);
    li.setAttribute("data-testid", `overview-tool-${t.id}`);

    const dot = el(doc, "span", "ov-tools-dot ov-tool-row-dot");
    dot.setAttribute("aria-hidden", "true");

    const main = el(doc, "div", "ov-tool-main");
    const nameRow = el(doc, "div", "ov-tool-name-row");
    nameRow.append(el(doc, "strong", "ov-tool-name", t.name));
    if (t.purpose) {
      nameRow.append(el(doc, "span", "ov-tool-purpose", t.purpose));
    }
    main.append(nameRow);
    if (t.reason) {
      main.append(el(doc, "p", "ov-tool-reason", t.reason));
    }
    if (t.note) {
      main.append(el(doc, "p", "ov-tool-note", `Note: ${t.note}`));
    }

    const statusWords = {
      green: "Working",
      yellow: "Needs a Look",
      red: "Broken",
      gray: "Not Checked",
    };
    const side = el(doc, "div", "ov-tool-side");
    const statusLabel = el(doc, "span", "ov-tool-status", statusWords[t.status] ?? "Not Checked");
    statusLabel.setAttribute("data-status", t.status);
    side.append(statusLabel, el(doc, "span", "ov-tool-checked", formatRelativeChecked(t.checked)));
    li.append(dot, main, side);
    list.append(li);
  }
  card.append(list);
  return card;
}

/**
 * Mounts the War Room Overview page and loads live index data from
 * GET /api/overview. Supports SSE-driven refresh with AbortController and
 * request-sequence race safety.
 *
 * @param {Document} doc
 * @param {MountOverviewOptions} [options]
 * @returns {OverviewController}
 */
export function mountOverview(doc, options = {}) {
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const guard = createRequestGuard();

  const section = el(doc, "section", "page page-overview");
  section.setAttribute("aria-labelledby", "overview-heading");

  const header = el(doc, "div", "ov-header");
  header.setAttribute("data-ed-panel", "hero");
  const titleGroup = el(doc, "div", "ov-title-group");
  const heading = el(doc, "h1", "page-heading ov-heading ov-welcome");
  heading.id = "overview-heading";
  heading.tabIndex = -1;
  heading.append(
    el(doc, "span", "ov-welcome-lead", "Welcome back to the"),
    el(doc, "span", "ov-welcome-main", "War Room"),
  );
  const reminder = el(doc, "p", "ov-reminder");
  reminder.setAttribute("data-testid", "overview-reminder");
  titleGroup.append(heading, reminder);

  const headerMeta = el(doc, "div", "ov-header-meta");
  const syncMeta = el(doc, "p", "ov-sync-meta");
  syncMeta.setAttribute("data-testid", "overview-sync-meta");
  const appsCta = doc.createElement("a");
  appsCta.className = "ov-cta-link";
  appsCta.href = hashFor("applications");
  appsCta.setAttribute("data-ov-link", "header-applications");
  appsCta.textContent = "All Applications";
  headerMeta.append(syncMeta, appsCta);

  header.append(titleGroup, headerMeta);

  const liveRegion = el(doc, "p", "ov-sr-only");
  liveRegion.setAttribute("role", "status");
  liveRegion.setAttribute("aria-live", "polite");
  liveRegion.setAttribute("aria-atomic", "true");
  liveRegion.setAttribute("data-testid", "overview-live-status");
  const bannerSlot = el(doc, "div", "ov-banner-slot");
  const bodySlot = el(doc, "div", "ov-body");

  // Persistent polite live region for the Applications per Week readout. The
  // readout itself is rebuilt on every render, so announcements live here.
  const weeklyLive = el(doc, "p", "ov-sr-only");
  weeklyLive.setAttribute("aria-live", "polite");
  weeklyLive.setAttribute("aria-atomic", "true");
  weeklyLive.setAttribute("data-testid", "overview-weekly-live");

  section.append(header, liveRegion, weeklyLive, bannerSlot, bodySlot);

  /** @type {OverviewResponse | null} */
  let currentData = null;
  /** @type {unknown} */
  let currentLayout = getCurrentWarroomLayout();
  /** @type {unknown} */
  let readyPayload = null;
  /** @type {string | null} */
  let readyError = null;
  /** @type {unknown} */
  let profilePayload = null;
  /** @type {string | null} */
  let profileError = null;
  /** @type {unknown} */
  let toolsPayload = null;
  /** @type {unknown} */
  let actionQueuePayload = null;
  /** @type {string | null} */
  let actionQueueError = null;
  /** @type {string | null} */
  let selectedWeekFrom = null;
  let weeklyAnnouncePending = false;
  let toolsRechecking = false;
  // Bumped on every Recheck All so a page load that started earlier cannot
  // overwrite the fresh tool status with stale results.
  let toolsRecheckSeq = 0;
  /** @type {string | null} */
  let toolsError = null;
  /** @type {HTMLDialogElement | null} */
  let resumeModal = null;
  let loading = true;
  /** @type {string | null} */
  let errorMessage = null;
  let destroyed = false;
  /** @type {Set<string>} */
  let enabledModules = new Set();

  const closeResumeModal = () => {
    if (resumeModal !== null) {
      const modal = resumeModal;
      // Clear the reference first so the dialog close event cannot re-enter this cleanup.
      resumeModal = null;
      if (modal.open) modal.close();
      modal.remove();
      const trigger = section.querySelector('[data-testid="overview-resume-read"]');
      if (trigger instanceof HTMLElement) {
        trigger.focus({ preventScroll: true });
      } else if (!destroyed) {
        // A refresh removed the Read Resume trigger while the modal was open.
        // Land on the Master Resume heading, or the page heading, not body.
        const resumeHeading = section.querySelector("#ov-resume-heading");
        const target =
          resumeHeading instanceof HTMLElement && resumeHeading.getClientRects().length > 0
            ? resumeHeading
            : heading;
        if (
          target instanceof HTMLElement &&
          target.isConnected &&
          target.getClientRects().length > 0
        ) {
          target.tabIndex = -1;
          target.focus({ preventScroll: true });
        } else if (section.isConnected) {
          // Last resort, for example when the Overview header is hidden in Edit mode.
          section.tabIndex = -1;
          section.focus({ preventScroll: true });
        }
      }
    }
  };

  const openResumeModal = () => {
    closeResumeModal();
    const summary = summarizeMasterResume(profilePayload);
    if (!summary.readable) return;
    const modal = buildResumeReaderModal(doc, summary, closeResumeModal);
    resumeModal = modal;
    doc.body.append(modal);
    if (typeof modal.showModal === "function") {
      modal.showModal();
    }
    const closeBtn = modal.querySelector('[data-testid="overview-resume-close"]');
    if (closeBtn instanceof HTMLElement) closeBtn.focus();
  };
  /** @type {ReturnType<typeof setTimeout> | null} */
  let loadingAnnounceTimer = null;

  const renderBanner = () => {
    bannerSlot.replaceChildren();
    if (errorMessage !== null && currentData !== null) {
      const banner = el(doc, "div", "ov-notice ov-notice-error");
      banner.setAttribute("role", "alert");
      banner.setAttribute("data-testid", "overview-refresh-error");
      const text = el(doc, "p", "ov-notice-text", errorMessage);
      const retry = doc.createElement("button");
      retry.type = "button";
      retry.className = "ov-retry-button";
      retry.setAttribute("data-testid", "overview-refresh-retry");
      retry.textContent = "Retry";
      retry.addEventListener("click", () => {
        void loadOverview();
      });
      banner.append(text, retry);
      bannerSlot.append(banner);
      return;
    }
    if (currentData !== null && currentData.issues > 0) {
      const banner = el(doc, "div", "ov-notice");
      banner.setAttribute("role", "status");
      banner.setAttribute("data-testid", "overview-issues");
      const label =
        currentData.issues === 1
          ? "1 sync issue was logged during the latest workspace scan."
          : `${currentData.issues} sync issues were logged during the latest workspace scan.`;
      banner.append(el(doc, "p", "ov-notice-text", label));
      bannerSlot.append(banner);
    }
  };

  /**
   * @param {DocumentFragment} target
   */
  const appendWorkspacePanels = (target) => {
    // OV8 Monthly Costs + OV9 Master Resume (hidden when their module is not mounted)
    const showCosts = enabledModules.has("ready");
    const showResume = enabledModules.has("profile");
    if (showCosts || showResume) {
      const workspacePair = el(doc, "div", "ov-workspace-pair");
      if (showCosts) {
        workspacePair.append(
          buildCostsSection(doc, summarizeCareerCosts(readyPayload), readyError),
        );
      }
      if (showResume) {
        workspacePair.append(
          buildMasterResumeSection(
            doc,
            summarizeMasterResume(profilePayload),
            profileError,
            openResumeModal,
          ),
        );
      }
      if (!(showCosts && showResume)) workspacePair.classList.add("ov-workspace-pair-single");
      target.append(workspacePair);
    }

    // OV10 Tools and Connectors (hidden when the tools module is not mounted)
    if (enabledModules.has("tools")) {
      target.append(
        buildToolsSection(
          doc,
          summarizeToolsForOverview(toolsPayload),
          toolsRechecking,
          toolsError,
          () => {
            void recheckAllTools();
          },
        ),
      );
    }
  };

  const render = () => {
    if (destroyed) return;
    const focusKey = captureFocusKey(doc, section);

    if (currentData !== null) {
      syncMeta.textContent = formatSyncTimestamp(currentData.syncedAt);
      reminder.textContent = buildWelcomeLine(currentData.pulse);
    } else if (loading) {
      reminder.textContent = "";
      syncMeta.textContent = "Loading index...";
    } else {
      syncMeta.textContent = "Index unavailable";
      reminder.textContent = "";
    }

    renderBanner();
    // Keep the saved header visibility even while the body shows loading or an error.
    if (currentLayout !== null) applyWarroomLayoutToDom(section, currentLayout);

    if (loading && currentData === null) {
      const card = el(doc, "div", "apps-state-card");
      card.setAttribute("data-testid", "overview-loading");
      card.append(
        el(doc, "h2", "apps-state-title", "Loading overview..."),
        el(doc, "p", "apps-state-text", "Reading your local pipeline summary."),
      );
      bodySlot.replaceChildren(card);
      restoreFocusKey(section, focusKey, heading);
      return;
    }

    if (errorMessage !== null && currentData === null) {
      const card = el(doc, "div", "apps-state-card");
      card.setAttribute("role", "alert");
      card.setAttribute("data-testid", "overview-error");
      const title = el(doc, "h2", "apps-state-title", "Could not load overview");
      const text = el(doc, "p", "apps-state-text", errorMessage);
      const retry = doc.createElement("button");
      retry.type = "button";
      retry.className = "ov-retry-button";
      retry.setAttribute("data-testid", "overview-retry");
      retry.textContent = "Retry";
      retry.addEventListener("click", () => {
        void loadOverview();
      });
      card.append(title, text, retry);
      bodySlot.replaceChildren(card);
      restoreFocusKey(section, focusKey, heading);
      return;
    }

    if (currentData === null) return;

    if (currentData.total === 0) {
      const card = el(doc, "div", "empty-state");
      card.setAttribute("data-testid", "overview-empty");
      const titleText = currentData.trackerFound ? "No applications yet" : "No tracker file found";
      const bodyText = currentData.trackerFound
        ? "Rows added to data/applications.md in your workspace will show up here automatically."
        : "Add data/applications.md in your workspace folder, or start with the demo workspace to preview the War Room.";
      const hint = el(doc, "p", "empty-state-hint", "Runs on this computer only.");
      card.append(
        el(doc, "h2", "empty-state-title", titleText),
        el(doc, "p", "empty-state-text", bodyText),
        hint,
      );
      const emptyWrap = doc.createDocumentFragment();
      emptyWrap.append(
        buildStatusLightRow(doc, currentData.pulse),
        buildNeedsYou(doc, currentData.pulse),
        card,
      );
      // Optional modules can hold data even when the tracker has no rows.
      if (enabledModules.has("action-queue") || currentData.nextActions.length > 0) {
        emptyWrap.append(
          buildNextActionsSection(
            doc,
            mergeNextActions(actionQueuePayload, currentData.nextActions),
            actionQueueError,
          ),
        );
      }
      appendWorkspacePanels(emptyWrap);
      bodySlot.replaceChildren(emptyWrap);
      restoreFocusKey(section, focusKey, heading);
      return;
    }

    const fragment = doc.createDocumentFragment();
    fragment.append(buildStatusLightRow(doc, currentData.pulse));
    fragment.append(buildNeedsYou(doc, currentData.pulse));
    fragment.append(buildKpiGrid(doc, currentData));

    // OV5 Pipeline Flow + OV6 Applications per Week
    const analyticsRow = el(doc, "div", "ov-analytics-grid");
    analyticsRow.append(
      buildFlowSection(doc, currentData.flow),
      buildWeeklySection(doc, currentData.weekly, selectedWeekFrom, (from) => {
        selectedWeekFrom = from;
        weeklyAnnouncePending = true;
        render();
      }),
    );
    fragment.append(analyticsRow);

    // OV7 Insights
    fragment.append(buildInsightsSection(doc, currentData.insights));

    // OV11 Pipeline Board
    fragment.append(buildPipelineBoardSection(doc, currentData.board));

    // Operations 2-column grid (OV12 Next Actions + Part 1 Attention / Breakdown / Activity)
    const columns = el(doc, "div", "ov-columns");
    const primaryCol = el(doc, "div", "ov-col-primary");
    const mergedNext = mergeNextActions(actionQueuePayload, currentData.nextActions);
    primaryCol.append(
      buildNextActionsSection(doc, mergedNext, actionQueueError),
      buildAttentionSection(doc, currentData.attention),
    );

    const secondaryCol = el(doc, "div", "ov-col-secondary");
    secondaryCol.append(
      buildBreakdownSection(doc, currentData.breakdown, currentData.total),
      buildActivitySection(doc, currentData.activity),
    );

    columns.append(primaryCol, secondaryCol);
    fragment.append(columns);

    appendWorkspacePanels(fragment);

    bodySlot.replaceChildren(fragment);
    if (currentLayout !== null) applyWarroomLayoutToDom(section, currentLayout);
    restoreFocusKey(section, focusKey, heading);
    syncWeeklyLive();
  };

  const syncWeeklyLive = () => {
    const readout = section.querySelector('[data-testid="overview-weekly-readout"]');
    const text = readout
      ? Array.from(readout.children)
          .map((part) => (part.textContent ?? "").trim())
          .filter((part) => part !== "")
          .join(". ")
      : "";
    if (weeklyAnnouncePending && text !== "") {
      weeklyLive.textContent = text;
    } else if (weeklyLive.textContent !== "" && weeklyLive.textContent !== text) {
      // A passive redraw changed the readout, so drop the old announcement
      // instead of leaving stale week figures in the accessibility tree.
      weeklyLive.textContent = "";
    }
    weeklyAnnouncePending = false;
  };

  const loadOverview = async () => {
    if (destroyed) return;
    const { seq, signal } = guard.next();
    const recheckSeqAtStart = toolsRecheckSeq;
    const recheckBusyAtStart = toolsRechecking;

    const wasLoaded = currentData !== null;
    if (!wasLoaded) {
      loading = true;
      errorMessage = null;
      render();
      if (loadingAnnounceTimer !== null) clearTimeout(loadingAnnounceTimer);
      loadingAnnounceTimer = setTimeout(() => {
        loadingAnnounceTimer = null;
        if (!destroyed && loading && currentData === null && liveRegion.isConnected) {
          liveRegion.textContent = "Loading overview.";
        }
      }, 0);
    }

    try {
      /**
       * @param {string} url
       * @param {string} fallbackError
       * @returns {Promise<{ data: unknown, error: string | null }>}
       */
      const fetchModuleJson = async (url, fallbackError) => {
        try {
          const r = await fetchFn(url, {
            headers: { Accept: "application/json" },
            cache: "no-store",
            signal,
          });
          if (!r.ok) {
            return { data: null, error: fallbackError };
          }
          return { data: await r.json(), error: null };
        } catch (err) {
          if (isAbortError(err)) return { data: null, error: null };
          return { data: null, error: fallbackError };
        }
      };

      const response = await fetchFn("/api/overview", {
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal,
      });
      if (!guard.isCurrent(seq) || destroyed) return;
      if (!response.ok) {
        throw new Error(`Server returned ${response.status}.`);
      }
      const modHeader = response.headers?.get("x-arsenal-modules") ?? "";
      enabledModules = new Set(
        modHeader
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      const payload = await response.json();
      if (!guard.isCurrent(seq) || destroyed) return;
      if (!isValidOverviewResponse(payload)) {
        throw new Error("Received an unexpected overview payload.");
      }
      if (loadingAnnounceTimer !== null) {
        clearTimeout(loadingAnnounceTimer);
        loadingAnnounceTimer = null;
      }
      // Render the core Overview as soon as it arrives. Optional modules fill in
      // their own cards afterwards, so one slow module cannot hold the page.
      currentData = payload;
      loading = false;
      errorMessage = null;
      liveRegion.textContent = wasLoaded
        ? `Overview updated. ${payload.kpis.active} active of ${payload.total} total.`
        : `Overview loaded. ${payload.kpis.active} active of ${payload.total} total.`;
      render();

      const emptyMod = Promise.resolve({ data: null, error: null });
      const [readyRes, profileRes, toolsRes, aqRes] = await Promise.all([
        enabledModules.has("ready")
          ? fetchModuleJson("/api/ready", "Could not load monthly costs right now.")
          : emptyMod,
        enabledModules.has("profile")
          ? fetchModuleJson("/api/profile", "Could not load master resume right now.")
          : emptyMod,
        enabledModules.has("tools")
          ? fetchModuleJson("/api/tools", "Could not load tool status right now.")
          : emptyMod,
        enabledModules.has("action-queue")
          ? fetchModuleJson("/api/action-queue", "Could not load Action Queue.")
          : emptyMod,
      ]);
      if (!guard.isCurrent(seq) || destroyed) return;
      readyPayload = readyRes.data;
      readyError = readyRes.error;
      profilePayload = profileRes.data;
      profileError = profileRes.error;
      if (!toolsRechecking && !recheckBusyAtStart && recheckSeqAtStart === toolsRecheckSeq) {
        toolsPayload = toolsRes.data;
        toolsError = toolsRes.error;
      }
      if (!enabledModules.has("action-queue")) {
        actionQueuePayload = null;
        actionQueueError = null;
      } else if (aqRes.error) {
        // Keep the last successful queue so a failed refresh does not read as caught up.
        actionQueueError = "Could not load Action Queue. Showing the last loaded items.";
        if (actionQueuePayload === null) {
          actionQueueError = "Could not load Action Queue right now.";
        }
      } else {
        actionQueuePayload = aqRes.data;
        actionQueueError = null;
      }
      render();
    } catch (error) {
      if (isAbortError(error) || !guard.isCurrent(seq) || destroyed) return;
      loading = false;
      errorMessage =
        currentData !== null
          ? "Could not refresh overview. Showing the last synced view."
          : "The local server could not load the overview right now.";
      render();
    }
  };

  const recheckAllTools = async () => {
    if (destroyed || toolsRechecking) return;
    toolsRechecking = true;
    toolsRecheckSeq += 1;
    toolsError = null;
    render();
    try {
      const res = await fetchFn("/api/tools/recheck", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({ id: "all" }),
      });
      if (destroyed) return;
      if (!res.ok) {
        throw new Error(`Recheck failed (${res.status}).`);
      }
      /** @type {unknown} */
      const body = await res.json();
      if (destroyed) return;
      if (
        typeof body === "object" &&
        body !== null &&
        "data" in body &&
        typeof (/** @type {Record<string, unknown>} */ (body).data) === "object"
      ) {
        toolsPayload = /** @type {Record<string, unknown>} */ (body).data;
      }
      liveRegion.textContent = "Tool status checks refreshed.";
    } catch {
      if (destroyed) return;
      toolsError = "Could not recheck tools right now. Try again or open the full Tools page.";
    } finally {
      if (!destroyed) {
        toolsRechecking = false;
        render();
      }
    }
  };

  /** @param {Event} ev */
  const onLayoutEvent = (ev) => {
    const custom = /** @type {CustomEvent<{ layout?: unknown }>} */ (ev);
    if (custom.detail && custom.detail.layout !== undefined) {
      currentLayout = custom.detail.layout;
      applyWarroomLayoutToDom(section, currentLayout);
    }
  };
  window.addEventListener(EDIT_LAYOUT_EVENT, onLayoutEvent);

  // Ages and due dates move while a tab stays open, so reload when the tab
  // becomes visible again and every 5 minutes while it is visible.
  const onVisibility = () => {
    if (doc.visibilityState === "visible") void loadOverview();
  };
  doc.addEventListener("visibilitychange", onVisibility);
  const ageTimer = setInterval(
    () => {
      if (!destroyed && doc.visibilityState === "visible") void loadOverview();
    },
    5 * 60 * 1000,
  );

  void loadOverview();

  return {
    element: section,
    onRefresh: () => {
      void loadOverview();
    },
    destroy: () => {
      destroyed = true;
      closeResumeModal();
      window.removeEventListener(EDIT_LAYOUT_EVENT, onLayoutEvent);
      doc.removeEventListener("visibilitychange", onVisibility);
      clearInterval(ageTimer);
      if (loadingAnnounceTimer !== null) {
        clearTimeout(loadingAnnounceTimer);
        loadingAnnounceTimer = null;
      }
      guard.cancel();
    },
  };
}
