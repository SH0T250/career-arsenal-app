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
  formatActivityTransition,
  formatKpiScore,
  isValidOverviewResponse,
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
  for (const attr of ["data-ov-link", "data-testid"]) {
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
 * @param {Document} doc
 * @param {string} label
 * @param {string} value
 * @param {string} subtext
 * @param {string} testId
 * @param {"accent" | "violet" | "gold" | "neutral"} tone
 * @returns {HTMLElement}
 */
function buildKpiCard(doc, label, value, subtext, testId, tone) {
  const card = el(doc, "div", "ov-kpi-card");
  card.setAttribute("data-testid", testId);
  card.setAttribute("data-tone", tone);

  const labelEl = el(doc, "p", "ov-kpi-label", label);
  const valueEl = el(doc, "p", "ov-kpi-value", value);
  const subEl = el(doc, "p", "ov-kpi-sub", subtext);

  card.append(labelEl, valueEl, subEl);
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

  grid.append(
    buildKpiCard(
      doc,
      "Active roles",
      String(kpis.active),
      `of ${kpis.total} total`,
      "kpi-active",
      "accent",
    ),
    buildKpiCard(
      doc,
      "Interviews",
      String(kpis.interviewing),
      offersSub,
      "kpi-interviews",
      "violet",
    ),
    buildKpiCard(doc, "Last 7 days", String(kpis.recent7d), recentSub, "kpi-recent", "neutral"),
    buildKpiCard(
      doc,
      "Average score",
      formatKpiScore(kpis.averageScore),
      scoreSub,
      "kpi-score",
      "gold",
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
  const title = el(doc, "h2", "ov-panel-title", "Needs attention");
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
  const title = el(doc, "h2", "ov-panel-title", "Pipeline breakdown");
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
  allLink.textContent = "Browse all applications";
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
  const title = el(doc, "h2", "ov-panel-title", "Recent activity");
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
  const eyebrow = el(doc, "p", "page-eyebrow", "Command center");
  const heading = el(doc, "h1", "page-heading ov-heading", "Overview");
  heading.id = "overview-heading";
  heading.tabIndex = -1;
  titleGroup.append(eyebrow, heading);

  const headerMeta = el(doc, "div", "ov-header-meta");
  const syncMeta = el(doc, "p", "ov-sync-meta");
  syncMeta.setAttribute("data-testid", "overview-sync-meta");
  const appsCta = doc.createElement("a");
  appsCta.className = "ov-cta-link";
  appsCta.href = hashFor("applications");
  appsCta.setAttribute("data-ov-link", "header-applications");
  appsCta.textContent = "All applications";
  headerMeta.append(syncMeta, appsCta);

  header.append(titleGroup, headerMeta);

  const liveRegion = el(doc, "p", "ov-sr-only");
  liveRegion.setAttribute("role", "status");
  liveRegion.setAttribute("aria-live", "polite");
  liveRegion.setAttribute("aria-atomic", "true");
  liveRegion.setAttribute("data-testid", "overview-live-status");
  const bannerSlot = el(doc, "div", "ov-banner-slot");
  const bodySlot = el(doc, "div", "ov-body");

  section.append(header, liveRegion, bannerSlot, bodySlot);

  /** @type {OverviewResponse | null} */
  let currentData = null;
  /** @type {unknown} */
  let currentLayout = getCurrentWarroomLayout();
  let loading = true;
  /** @type {string | null} */
  let errorMessage = null;
  let destroyed = false;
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

  const render = () => {
    if (destroyed) return;
    const focusKey = captureFocusKey(doc, section);

    if (currentData !== null) {
      syncMeta.textContent = formatSyncTimestamp(currentData.syncedAt);
    } else if (loading) {
      syncMeta.textContent = "Loading index...";
    } else {
      syncMeta.textContent = "Index unavailable";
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
      bodySlot.replaceChildren(card);
      restoreFocusKey(section, focusKey, heading);
      return;
    }

    const fragment = doc.createDocumentFragment();
    fragment.append(buildKpiGrid(doc, currentData));

    const columns = el(doc, "div", "ov-columns");
    const primaryCol = el(doc, "div", "ov-col-primary");
    primaryCol.append(buildAttentionSection(doc, currentData.attention));

    const secondaryCol = el(doc, "div", "ov-col-secondary");
    secondaryCol.append(
      buildBreakdownSection(doc, currentData.breakdown, currentData.total),
      buildActivitySection(doc, currentData.activity),
    );

    columns.append(primaryCol, secondaryCol);
    fragment.append(columns);

    bodySlot.replaceChildren(fragment);
    if (currentLayout !== null) applyWarroomLayoutToDom(section, currentLayout);
    restoreFocusKey(section, focusKey, heading);
  };

  const loadOverview = async () => {
    if (destroyed) return;
    const { seq, signal } = guard.next();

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
      const response = await fetchFn("/api/overview", {
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal,
      });
      if (!guard.isCurrent(seq) || destroyed) return;
      if (!response.ok) {
        throw new Error(`Server returned ${response.status}.`);
      }
      /** @type {unknown} */
      const payload = await response.json();
      if (!guard.isCurrent(seq) || destroyed) return;
      if (!isValidOverviewResponse(payload)) {
        throw new Error("Received an unexpected overview payload.");
      }
      if (loadingAnnounceTimer !== null) {
        clearTimeout(loadingAnnounceTimer);
        loadingAnnounceTimer = null;
      }
      currentData = payload;
      loading = false;
      errorMessage = null;
      liveRegion.textContent = wasLoaded
        ? `Overview updated. ${payload.kpis.active} active of ${payload.total} total.`
        : `Overview loaded. ${payload.kpis.active} active of ${payload.total} total.`;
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

  /** @param {Event} ev */
  const onLayoutEvent = (ev) => {
    const custom = /** @type {CustomEvent<{ layout?: unknown }>} */ (ev);
    if (custom.detail && custom.detail.layout !== undefined) {
      currentLayout = custom.detail.layout;
      applyWarroomLayoutToDom(section, currentLayout);
    }
  };
  window.addEventListener(EDIT_LAYOUT_EVENT, onLayoutEvent);

  void loadOverview();

  return {
    element: section,
    onRefresh: () => {
      void loadOverview();
    },
    destroy: () => {
      destroyed = true;
      window.removeEventListener(EDIT_LAYOUT_EVENT, onLayoutEvent);
      if (loadingAnnounceTimer !== null) {
        clearTimeout(loadingAnnounceTimer);
        loadingAnnounceTimer = null;
      }
      guard.cancel();
    },
  };
}
