// @ts-check

/**
 * The War Room Applications page and selected role detail panel.
 * Every element is built with the DOM API and textContent: zero HTML strings,
 * zero inline styles, strict CSP safe.
 */

import {
  AGE_OPTIONS,
  DEFAULT_LIMIT,
  MAX_NOTES_LENGTH,
  MAX_PAGE_LIMIT,
  SORT_OPTIONS,
  buildApplicationsQueryString,
  createDefaultFilters,
  createRequestGuard,
  formatSyncTimestamp,
  hasActiveFilters,
  isReportTruncated,
  isValidDetailResponse,
  isValidListResponse,
  isValidStatesResponse,
  parseReportBlocks,
  safeDisplaySegment,
  safeExternalUrl,
  scoreGrade,
  statusTone,
} from "../applications-model.js";
import {
  formatChecklistProgress,
  formatPrepTimestamp,
  parsePrepSummaryMap,
  prepDownloadUrl,
  prepReaderUrl,
} from "../prep-model.js";
import { hashFor, hashForApplication } from "../router.js";

/** @typedef {import("../applications-model.js").AgeFilter} AgeFilter */
/** @typedef {import("../applications-model.js").ApplicationDetailItem} ApplicationDetailItem */
/** @typedef {import("../applications-model.js").ApplicationDetailResponse} ApplicationDetailResponse */
/** @typedef {import("../applications-model.js").ApplicationListItem} ApplicationListItem */
/** @typedef {import("../applications-model.js").ApplicationsFilterState} ApplicationsFilterState */
/** @typedef {import("../applications-model.js").ApplicationsListResponse} ApplicationsListResponse */
/** @typedef {import("../applications-model.js").ApplicationsStatesResponse} ApplicationsStatesResponse */
/** @typedef {import("../applications-model.js").ApplicationsSummary} ApplicationsSummary */
/** @typedef {import("../applications-model.js").SortDir} SortDir */
/** @typedef {import("../applications-model.js").SortField} SortField */
/** @typedef {import("../applications-model.js").StateSummary} StateSummary */

/**
 * @typedef {object} ApplicationsRouteUpdate
 * @property {string | null} detailId
 * @property {boolean} invalidDetail
 */

/**
 * @typedef {object} MountApplicationsOptions
 * @property {string | null} [initialDetailId]
 * @property {boolean} [initialInvalidDetail]
 * @property {(hash: string) => void} [onNavigateHash]
 * @property {typeof fetch} [fetchImpl]
 * @property {number} [searchDebounceMs]
 */

/**
 * @typedef {object} ApplicationsController
 * @property {HTMLElement} element
 * @property {(update: ApplicationsRouteUpdate, approved?: boolean) => boolean} onRoute
 * @property {() => void} onRefresh
 * @property {() => void} destroy
 * @property {() => boolean} [canLeave]
 */

/**
 * @typedef {{ attr: string, value: string }} FocusKey
 */

const SEARCH_DEBOUNCE_DEFAULT_MS = 180;

/** @type {readonly { key: SortField, label: string, defaultDir: SortDir, numeric?: boolean }[]} */
const TABLE_COLUMNS = Object.freeze([
  Object.freeze({ key: "num", label: "#", defaultDir: "desc", numeric: true }),
  Object.freeze({ key: "company", label: "Company", defaultDir: "asc" }),
  Object.freeze({ key: "status", label: "Status", defaultDir: "asc" }),
  Object.freeze({ key: "date", label: "Applied", defaultDir: "desc" }),
  Object.freeze({ key: "score", label: "Score", defaultDir: "desc", numeric: true }),
]);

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
 * Captures a stable selector key for the currently focused element if it lives
 * inside container, so DOM updates can restore focus without dropping it.
 *
 * @param {Document} doc
 * @param {HTMLElement} container
 * @returns {FocusKey | null}
 */
function captureFocusKey(doc, container) {
  const active = doc.activeElement;
  if (!(active instanceof HTMLElement) || !container.contains(active)) return null;
  for (const attr of ["data-status-chip", "data-sort-col", "data-app-link", "data-testid"]) {
    const val = active.getAttribute(attr);
    if (val !== null) return { attr, value: val };
  }
  return null;
}

/**
 * Restores focus to the element matching key inside container, if present.
 *
 * @param {HTMLElement} container
 * @param {FocusKey | null} key
 */
function restoreFocusKey(container, key) {
  if (key === null) return;
  const escaped = escapeAttr(key.value);
  const target = container.querySelector(`[${key.attr}="${escaped}"]`);
  if (target instanceof HTMLElement) {
    target.focus({ preventScroll: true });
  }
}

/**
 * Renders parsed report blocks into safe DOM nodes using textContent only.
 * Headings start at h4 so they nest cleanly under the h3 "Evaluation report" heading.
 *
 * @param {Document} doc
 * @param {string} rawText
 * @returns {DocumentFragment}
 */
export function renderReportNodes(doc, rawText) {
  const fragment = doc.createDocumentFragment();
  const blocks = parseReportBlocks(rawText);
  for (const block of blocks) {
    if (block.kind === "heading") {
      const heading = el(doc, block.level === 4 ? "h4" : "h5", "apps-report-heading", block.text);
      fragment.append(heading);
    } else if (block.kind === "paragraph") {
      fragment.append(el(doc, "p", "apps-report-paragraph", block.text));
    } else if (block.kind === "list") {
      const listEl = el(doc, block.ordered ? "ol" : "ul", "apps-report-list");
      for (const item of block.items) {
        listEl.append(el(doc, "li", "apps-report-list-item", item));
      }
      fragment.append(listEl);
    } else if (block.kind === "code") {
      const pre = el(doc, "pre", "apps-report-code");
      pre.append(el(doc, "code", "", block.text));
      fragment.append(pre);
    }
  }
  return fragment;
}

/**
 * Mounts the Applications page and returns a lifecycle controller that supports
 * in-place live refresh and detail panel routing without tearing down inputs.
 *
 * @param {Document} doc
 * @param {MountApplicationsOptions} [options]
 * @returns {ApplicationsController}
 */
export function mountApplications(doc, options = {}) {
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const debounceMs = options.searchDebounceMs ?? SEARCH_DEBOUNCE_DEFAULT_MS;
  const navigateHash =
    options.onNavigateHash ??
    ((/** @type {string} */ hash) => {
      if (doc.defaultView) doc.defaultView.location.hash = hash;
    });

  /** @type {ApplicationsFilterState} */
  let filters = createDefaultFilters();
  /** @type {StateSummary[]} */
  let states = [];
  let statesRetriedForEditor = false;
  /** @type {Record<string, import("../prep-model.js").PrepPackSummary>} */
  let prepByAppId = {};
  /** @type {string | null} */
  let buildingPrepAppId = null;
  /** @type {string | null} */
  let prepStatusMessage = null;
  /** @type {string | null} */
  let prepErrorMessage = null;
  /** @type {string | null} */
  let prepFeedbackAppId = null;
  /** @type {boolean | null} */
  let prepEnabled = null;
  let prepLoadSeq = 0;
  /** @type {ApplicationsSummary} */
  let summary = { total: 0, byStatus: {}, active: 0, interviewing: 0, offers: 0 };
  /** @type {ApplicationListItem[]} */
  let items = [];
  let total = 0;
  let matched = 0;
  let trackerFound = true;
  /** @type {string | null} */
  let syncedAt = null;
  let issues = 0;
  let listLoading = true;
  let listReloading = false;
  let loadingMore = false;
  /** @type {string | null} */
  let listError = null;
  let loadedQueryKey = buildApplicationsQueryString(filters, 0, DEFAULT_LIMIT);
  /** @type {string | null} */
  let lastListSnapshot = null;
  /** Filters that produced the rows currently shown. Show more pages with these. */
  let appliedFilters = { ...filters };
  /** @type {string | null} */
  let moreError = null;
  let savedTableScrollLeft = 0;
  /** @type {string | null} */
  let loadedSyncedAt = null;

  let foregroundListInFlight = false;
  let backgroundListInFlight = false;
  /** Query key of the background list refresh currently in flight, if any. */
  /** @type {string | null} */
  let backgroundRequestKey = null;
  /** Query key of the foreground list request currently in flight, if any. */
  /** @type {string | null} */
  let foregroundRequestKey = null;
  let pendingBackgroundListRefresh = false;

  /** @type {string | null} */
  let selectedId = options.initialDetailId ?? null;
  /** @type {string | null} */
  let canonicalSelectedId = null;
  let selectedInvalid = options.initialInvalidDetail ?? false;
  /** @type {string | null} */
  let lastClosedId = null;
  /** @type {ApplicationDetailItem | null} */
  let detailItem = null;
  let detailLoading = false;
  let detailNotFound = false;
  /** @type {string | null} */
  let detailError = null;
  /** @type {string | null} */
  let lastDetailSnapshot = null;
  /** @type {string | null} */
  let renderedDetailSnapshot = null;
  let pendingDetailFocus = selectedId !== null;

  let foregroundDetailInFlight = false;
  let pendingBackgroundDetailRefresh = false;

  /** @type {string | null} */
  let editRowKey = null;
  /** @type {string | null} */
  let editBaselineRevision = null;
  let editBaselineStatusRaw = "";
  let editBaselineStatusId = "";
  let editBaselineNotes = "";
  /** @type {ApplicationDetailItem | null} */
  let pendingDiskDetail = null;
  let reloadingLatest = false;
  let draftStatus = "";
  let draftNotes = "";
  let editSaving = false;
  /** @type {string | null} */
  let editError = null;
  /** @type {string | null} */
  let editFeedback = null;
  let editExternalConflict = false;
  let editIdentityLost = false;
  // Set when a save or Reload confirmed on disk that the row is gone. The index
  // behind background GETs can lag, so those responses never clear this.
  let editIdentityLostConfirmed = false;
  let editConflictMessage = "Updated on disk while you were editing. Your draft is preserved.";
  let editSaveSeq = 0;
  /**
   * Values this editor committed to disk when the save reported sync_failed,
   * kept until a refresh returns the new revision. Null otherwise.
   * @type {{ statusId: string; notes: string; prevNotes: string; prevStatusRaw: string; statusChanged: boolean; notesChanged: boolean; canEditNotes: boolean } | null}
   */
  let committedUnsyncedEdit = null;

  /**
   * Notes the writer stores for notesText: line breaks and tabs become spaces,
   * pipes become " / ", and the result is trimmed.
   * @param {string} notesText
   */
  function sanitizeNotesLikeWriter(notesText) {
    return (
      notesText
        .replace(/[\r\n\t]+/g, " ")
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
        .replace(/\s*\|\s*/g, " / ")
        .trim()
    );
  }

  /**
   * Legacy annotation after a date in a Status cell, as engine statusTextAfterDate reads it.
   * @param {string} statusRaw
   */
  function statusAnnotationLikeEngine(statusRaw) {
    const text = statusRaw
      .replace(/\*\*/g, "")
      .trim()
      .replace(/^\d{4}-\d{2}-\d{2}\b[\s,:\u2013\u2014-]*/, "");
    const match = text.match(
      /\s*(?:[-\u2013\u2014,:/(]\s*)?(?:\bon\s+)?\d{4}-\d{2}-\d{2}\)?(.*)$/i,
    );
    return match ? (match[1] ?? "").trim() : "";
  }

  /**
   * Exact Notes value the writer stores for the committed edit, including a
   * legacy status annotation moved in front during a status change.
   * @param {{ notes: string; prevNotes: string; prevStatusRaw: string; statusChanged: boolean; notesChanged: boolean; canEditNotes: boolean }} committed
   */
  function expectedCommittedNotes(committed) {
    if (!committed.canEditNotes) return committed.prevNotes;
    let desired = committed.notesChanged
      ? sanitizeNotesLikeWriter(committed.notes)
      : committed.prevNotes;
    if (committed.statusChanged) {
      const annotation = sanitizeNotesLikeWriter(committed.prevStatusRaw);
      if (statusAnnotationLikeEngine(committed.prevStatusRaw) !== "") {
        const kept = desired.trim();
        const escaped = annotation.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const present =
          annotation === "" || new RegExp(`(?:^|;\\s*)${escaped}(?:\\s*;|$)`).test(kept);
        if (!present) {
          desired =
            kept && kept !== "\u2014" && kept !== "-" ? `${annotation}; ${kept}` : annotation;
        }
      }
    }
    return desired;
  }

  /** @type {{ select: HTMLSelectElement; textarea: HTMLTextAreaElement; count: HTMLElement; saveBtn: HTMLButtonElement; resetBtn: HTMLButtonElement; errorBox: HTMLElement; statusBox: HTMLElement; conflictBox: HTMLElement; conflictText: HTMLElement; reloadDraftBtn: HTMLButtonElement } | null} */
  let activeEditRefs = null;

  let destroyed = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let searchTimer = null;

  const listGuard = createRequestGuard();
  const moreGuard = createRequestGuard();
  const detailGuard = createRequestGuard();
  const statesGuard = createRequestGuard();

  // --- Root layout ---
  const section = el(doc, "section", "page page-applications");
  section.setAttribute("aria-labelledby", "applications-heading");
  section.setAttribute("data-testid", "applications-page");
  section.setAttribute("data-detail-open", selectedId !== null ? "true" : "false");

  const editLiveRegion = el(doc, "div", "sr-only", "");
  editLiveRegion.setAttribute("role", "status");
  editLiveRegion.setAttribute("aria-live", "polite");
  editLiveRegion.setAttribute("aria-atomic", "true");
  editLiveRegion.setAttribute("data-testid", "apps-edit-live");
  section.append(editLiveRegion);

  function announceEditStatus(/** @type {string} */ text) {
    // Clear then set so repeated identical announcements are still spoken by assistive tech.
    editLiveRegion.textContent = "";
    editLiveRegion.textContent = text;
  }

  const header = el(doc, "header", "apps-header");
  const headerTitles = el(doc, "div", "apps-header-titles");
  headerTitles.append(el(doc, "p", "page-eyebrow", "Tracker"));
  const heading = el(doc, "h1", "page-heading apps-heading", "Applications");
  heading.id = "applications-heading";
  heading.tabIndex = -1;
  headerTitles.append(heading);

  const syncMeta = el(doc, "p", "apps-sync-meta", "Loading tracker...");
  syncMeta.setAttribute("data-testid", "apps-sync-meta");
  header.append(headerTitles, syncMeta);

  // --- Summary & status filter chips ---
  const chipsNav = el(doc, "div", "apps-chips");
  chipsNav.setAttribute("role", "group");
  chipsNav.setAttribute("aria-label", "Filter by status");
  chipsNav.setAttribute("data-testid", "apps-status-chips");

  // --- Controls toolbar ---
  const toolbar = el(doc, "div", "apps-toolbar");

  const searchField = el(doc, "div", "apps-field apps-field-search");
  const searchLabel = doc.createElement("label");
  searchLabel.className = "apps-label";
  searchLabel.htmlFor = "apps-search";
  searchLabel.textContent = "Search applications";
  const searchInput = doc.createElement("input");
  searchInput.className = "apps-input";
  searchInput.id = "apps-search";
  searchInput.type = "search";
  searchInput.placeholder = "Company, role, location, notes...";
  searchInput.autocomplete = "off";
  searchInput.setAttribute("data-testid", "apps-search");
  searchField.append(searchLabel, searchInput);

  const ageField = el(doc, "div", "apps-field");
  const ageLabel = doc.createElement("label");
  ageLabel.className = "apps-label";
  ageLabel.htmlFor = "apps-age";
  ageLabel.textContent = "Applied";
  const ageSelect = doc.createElement("select");
  ageSelect.className = "apps-select";
  ageSelect.id = "apps-age";
  ageSelect.setAttribute("data-testid", "apps-age");
  for (const opt of AGE_OPTIONS) {
    const option = doc.createElement("option");
    option.value = opt.id;
    option.textContent = opt.label;
    ageSelect.append(option);
  }
  ageField.append(ageLabel, ageSelect);

  const sortField = el(doc, "div", "apps-field");
  const sortLabel = doc.createElement("label");
  sortLabel.className = "apps-label";
  sortLabel.htmlFor = "apps-sort";
  sortLabel.textContent = "Sort by";
  const sortControls = el(doc, "div", "apps-sort-group");
  const sortSelect = doc.createElement("select");
  sortSelect.className = "apps-select";
  sortSelect.id = "apps-sort";
  sortSelect.setAttribute("data-testid", "apps-sort");
  for (const opt of SORT_OPTIONS) {
    const option = doc.createElement("option");
    option.value = opt.id;
    option.textContent = opt.label;
    sortSelect.append(option);
  }
  const dirButton = doc.createElement("button");
  dirButton.type = "button";
  dirButton.className = "apps-dir-button";
  dirButton.setAttribute("data-testid", "apps-sort-dir");
  sortControls.append(sortSelect, dirButton);
  sortField.append(sortLabel, sortControls);

  const clearButton = doc.createElement("button");
  clearButton.type = "button";
  clearButton.className = "apps-clear-button";
  clearButton.textContent = "Clear filters";
  clearButton.setAttribute("data-testid", "apps-clear-filters");

  toolbar.append(searchField, ageField, sortField, clearButton);

  // --- Result count live region ---
  const countBar = el(doc, "div", "apps-count-bar");
  const countText = el(doc, "p", "apps-count", "");
  countText.setAttribute("role", "status");
  countText.setAttribute("aria-live", "polite");
  countText.setAttribute("data-testid", "apps-count");
  countBar.append(countText);
  // Persistent polite live region so Show more errors are announced once.
  const moreErrorStatus = el(doc, "p", "apps-more-error");
  moreErrorStatus.setAttribute("role", "status");
  moreErrorStatus.setAttribute("aria-live", "polite");
  moreErrorStatus.setAttribute("data-testid", "apps-show-more-error");
  moreErrorStatus.hidden = true;
  countBar.append(moreErrorStatus);

  // --- Split workspace: list + detail panel ---
  const workspace = el(doc, "div", "apps-workspace");
  workspace.setAttribute("data-detail-open", selectedId !== null ? "true" : "false");

  const listPane = el(doc, "div", "apps-list-pane");
  listPane.setAttribute("data-testid", "apps-list-pane");
  listPane.setAttribute("aria-busy", "true");

  const detailPane = doc.createElement("aside");
  detailPane.className = "apps-detail-pane";
  detailPane.setAttribute("role", "region");
  detailPane.setAttribute("aria-label", "Application details");
  detailPane.setAttribute("data-testid", "apps-detail-panel");
  detailPane.tabIndex = 0;
  detailPane.hidden = selectedId === null;

  workspace.append(listPane, detailPane);
  section.append(header, chipsNav, toolbar, countBar, workspace);

  // --- Helpers ---
  /** @param {string | null} statusId */
  function isTerminalState(statusId) {
    if (!statusId) return false;
    return states.find((s) => s.id === statusId)?.terminal ?? false;
  }

  /** @param {string} rowId */
  function isRowSelected(rowId) {
    if (selectedId === null) return false;
    if (rowId === selectedId) return true;
    return canonicalSelectedId !== null && rowId === canonicalSelectedId;
  }

  function syncRowSelection() {
    for (const row of listPane.querySelectorAll("tr[data-app-id]")) {
      const rowId = row.getAttribute("data-app-id");
      const isSelected = rowId !== null && isRowSelected(rowId);
      row.setAttribute("data-selected", isSelected ? "true" : "false");
      const link = row.querySelector("a[data-app-link]");
      if (link) {
        if (isSelected) link.setAttribute("aria-current", "true");
        else link.removeAttribute("aria-current");
      }
    }
  }

  function syncBusyState() {
    const busy = listLoading || listReloading;
    listPane.setAttribute("aria-busy", busy ? "true" : "false");
    const moreBtn = listPane.querySelector('[data-testid="apps-show-more"]');
    if (moreBtn instanceof HTMLButtonElement) {
      setShowMoreState(moreBtn);
      moreBtn.textContent = loadingMore
        ? "Loading more..."
        : `Show more (${items.length} of ${matched})`;
    }
  }

  /** @param {HTMLButtonElement} moreBtn */
  function setShowMoreState(moreBtn) {
    // aria-disabled keeps the button focusable while a page is loading.
    const busy = loadingMore || listReloading || listLoading;
    moreBtn.setAttribute("aria-disabled", busy ? "true" : "false");
    moreBtn.textContent = loadingMore
      ? "Loading more..."
      : `Show more (${items.length} of ${matched})`;
  }

  function rememberTableScroll() {
    const wrap = listPane.querySelector(".apps-table-wrap");
    // A hidden wrapper (list pane hidden behind the detail panel under 960 px) reports 0.
    if (wrap instanceof HTMLElement && wrap.clientWidth > 0) {
      savedTableScrollLeft = wrap.scrollLeft;
    }
  }

  function restoreTableScroll() {
    const wrap = listPane.querySelector(".apps-table-wrap");
    // Assigning scrollLeft while the wrapper is hidden is ignored, so restore
    // only once it is visible. Closing the detail panel restores it again.
    if (wrap instanceof HTMLElement && wrap.clientWidth > 0 && savedTableScrollLeft > 0) {
      wrap.scrollLeft = savedTableScrollLeft;
    }
  }

  /** Keeps keyboard focus from dropping to <body> after a re-render removed the focused control. */
  function keepListFocus(/** @type {FocusKey | null} */ focusKey) {
    if (focusKey === null) return;
    const active = doc.activeElement;
    if (active === null || active === doc.body || active === doc.documentElement) {
      heading.focus({ preventScroll: true });
    }
  }

  /**
   * Restores list focus after a state card replaced the previous content.
   * If the previously focused control is gone, focus the card itself.
   *
   * @param {FocusKey | null} focusKey
   * @param {HTMLElement} card
   */
  function settleListFocus(focusKey, card) {
    restoreFocusKey(listPane, focusKey);
    if (focusKey === null || !focusWasLost()) return;
    if (card.contains(doc.activeElement)) return;
    card.tabIndex = -1;
    card.focus({ preventScroll: true });
  }

  function focusWasLost() {
    const active = doc.activeElement;
    return active === null || active === doc.body || active === doc.documentElement;
  }

  /**
   * Keeps header sort buttons out of the Tab order while the table renders as
   * stacked cards and the header is visually hidden (below 720 px).
   */
  function syncHeaderTabOrder() {
    const view = doc.defaultView;
    const cards =
      view !== null && typeof view.matchMedia === "function"
        ? view.matchMedia("(max-width: 719px)").matches
        : false;
    for (const btn of listPane.querySelectorAll(".apps-sort-header")) {
      if (cards) {
        if (doc.activeElement === btn) heading.focus({ preventScroll: true });
        btn.setAttribute("tabindex", "-1");
      } else {
        btn.removeAttribute("tabindex");
      }
    }
  }

  /** @param {FocusKey | null} focusKey */
  function settleDetailFocus(focusKey) {
    if (pendingDetailFocus) {
      focusDetailPanelEntry();
      return;
    }
    restoreFocusKey(detailPane, focusKey);
    // If a refresh removed the focused control (for example the job link or Retry),
    // keep keyboard focus inside the panel instead of dropping it to <body>.
    if (focusKey !== null && focusWasLost()) {
      const titleEl = detailPane.querySelector('[data-testid="apps-detail-title"]');
      if (titleEl instanceof HTMLElement) titleEl.focus({ preventScroll: true });
      else {
        const closeBtn = detailPane.querySelector('[data-testid="apps-detail-close"]');
        if (closeBtn instanceof HTMLElement) closeBtn.focus({ preventScroll: true });
      }
    }
  }

  function updateToolbarControls() {
    ageSelect.value = filters.age;
    sortSelect.value = filters.sort;
    const isDesc = filters.dir === "desc";
    dirButton.textContent = isDesc ? "Desc" : "Asc";
    dirButton.setAttribute(
      "aria-label",
      isDesc
        ? "Desc, sort direction descending, switch to ascending"
        : "Asc, sort direction ascending, switch to descending",
    );
    clearButton.disabled = !hasActiveFilters(filters);
  }

  function renderHeaderMeta() {
    if (listLoading && syncedAt === null) {
      syncMeta.textContent = "Loading tracker...";
      return;
    }
    const parts = [formatSyncTimestamp(syncedAt)];
    if (issues > 0) {
      parts.push(`${issues} tracker ${issues === 1 ? "issue" : "issues"}`);
    }
    syncMeta.textContent = parts.join(" | ");
  }

  function renderStatusChips() {
    const focusKey = captureFocusKey(doc, chipsNav);
    const fragment = doc.createDocumentFragment();

    const makeChip = (
      /** @type {string} */ id,
      /** @type {string} */ label,
      /** @type {number} */ count,
    ) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "apps-chip";
      const active = filters.status === id;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
      btn.setAttribute("data-status-chip", id || "all");
      btn.append(
        el(doc, "span", "apps-chip-label", label),
        el(doc, "span", "apps-chip-count", String(count)),
      );
      btn.addEventListener("click", () => {
        const nextStatus = id === "" ? "" : filters.status === id ? "" : id;
        if (nextStatus === filters.status) return;
        applyPendingSearch();
        filters = { ...filters, status: nextStatus };
        updateToolbarControls();
        renderStatusChips();
        void loadList({ background: false });
      });
      return btn;
    };

    fragment.append(makeChip("", "All", summary.total));

    for (const state of states) {
      const count = summary.byStatus[state.id] ?? 0;
      fragment.append(makeChip(state.id, state.label, count));
    }

    const otherCount = summary.byStatus.other ?? 0;
    if (otherCount > 0 || filters.status === "other") {
      fragment.append(makeChip("other", "Other", otherCount));
    }

    chipsNav.replaceChildren(fragment);
    restoreFocusKey(chipsNav, focusKey);
    // A focused status chip can disappear after a refresh; fall back to All.
    if (focusKey !== null && focusWasLost()) {
      const all = chipsNav.querySelector('[data-status-chip="all"]');
      if (all instanceof HTMLElement) all.focus({ preventScroll: true });
    }
  }

  function syncMoreError() {
    const text = moreError ?? "";
    if (moreErrorStatus.textContent !== text) moreErrorStatus.textContent = text;
    moreErrorStatus.hidden = moreError === null;
  }

  function renderCount() {
    syncMoreError();
    let nextText;
    if (listLoading && items.length === 0) {
      nextText = "Loading applications...";
    } else if (listError !== null) {
      nextText = "Could not load applications.";
    } else if (!trackerFound) {
      nextText = "No tracker file found.";
    } else if (total === 0) {
      nextText = "0 applications";
    } else if (matched === total) {
      nextText = `${total} ${total === 1 ? "application" : "applications"}`;
    } else {
      nextText = `${matched} of ${total} applications`;
    }
    // Announce how many rows are loaded once the list is paged.
    if (
      !listLoading &&
      listError === null &&
      trackerFound &&
      items.length > 0 &&
      items.length < matched
    ) {
      nextText += `. Showing ${items.length} of ${matched}`;
    }
    if (countText.textContent !== nextText) {
      countText.textContent = nextText;
    }
  }

  /** @type {string | null} */
  let approvedDetailSwitch = null;

  /** @param {string | null} nextId */
  function canSwitchDetail(nextId) {
    if (selectedId === null || nextId === selectedId) return true;
    if (editSaving) {
      announceEditStatus("A save is still in progress. Wait a moment before leaving.");
      return false;
    }
    if (isEditDirty() && doc.defaultView !== null) {
      return doc.defaultView.confirm(
        "You have unsaved changes. Discard them and leave this application?",
      );
    }
    return true;
  }

  /** @param {string} key */
  function markApprovedDetailSwitch(key) {
    approvedDetailSwitch = key;
    const targetHash = key === "__close__" ? hashFor("applications") : hashForApplication(key);
    // Clear only when the address did not change, so the approval survives until
    // the route update reads it, but never stays stale.
    doc.defaultView?.setTimeout(() => {
      if (approvedDetailSwitch === key && doc.defaultView?.location.hash !== targetHash) {
        approvedDetailSwitch = null;
      }
    }, 0);
  }

  /** @param {string} id */
  function openDetail(id) {
    if (!canSwitchDetail(id)) return;
    markApprovedDetailSwitch(id);
    const targetHash = hashForApplication(id);
    if (doc.defaultView?.location.hash === targetHash) {
      applyRouteUpdate({ detailId: id, invalidDetail: false });
    } else {
      navigateHash(targetHash);
    }
  }

  function closeDetail() {
    if (!canSwitchDetail(null)) return;
    markApprovedDetailSwitch("__close__");
    lastClosedId = canonicalSelectedId ?? selectedId;
    const targetHash = hashFor("applications");
    if (doc.defaultView?.location.hash === targetHash) {
      applyRouteUpdate({ detailId: null, invalidDetail: false });
    } else {
      navigateHash(targetHash);
    }
  }

  function resetFilters() {
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    const clearHadFocus = doc.activeElement === clearButton;
    filters = createDefaultFilters();
    searchInput.value = "";
    updateToolbarControls();
    renderStatusChips();
    // Clearing disables this button, which drops focus to <body>.
    if (clearHadFocus && clearButton.disabled) searchInput.focus({ preventScroll: true });
    void loadList({ background: false });
  }

  /**
   * @param {SortField} key
   * @param {SortDir} defaultDir
   */
  function toggleColumnSort(key, defaultDir) {
    applyPendingSearch();
    if (filters.sort === key) {
      filters = { ...filters, dir: filters.dir === "desc" ? "asc" : "desc" };
    } else {
      filters = { ...filters, sort: key, dir: defaultDir };
    }
    updateToolbarControls();
    void loadList({ background: false });
  }

  function renderList() {
    const focusKey = captureFocusKey(doc, listPane);
    rememberTableScroll();

    renderHeaderMeta();
    renderCount();
    renderStatusChips();
    updateToolbarControls();
    syncBusyState();

    if (listLoading && items.length === 0) {
      const loading = el(doc, "div", "apps-state-card");
      loading.setAttribute("data-testid", "apps-loading");
      loading.append(
        el(doc, "h2", "apps-state-title", "Loading applications"),
        el(doc, "p", "apps-state-text", "Reading the local index..."),
      );
      listPane.replaceChildren(loading);
      settleListFocus(focusKey, loading);
      return;
    }

    if (listError !== null) {
      const errorCard = el(doc, "div", "apps-state-card apps-state-error");
      errorCard.setAttribute("data-testid", "apps-error");
      errorCard.append(
        el(doc, "h2", "apps-state-title", "Unable to load applications"),
        el(doc, "p", "apps-state-text", listError),
      );
      const retry = doc.createElement("button");
      retry.type = "button";
      retry.className = "apps-action-button";
      retry.textContent = "Retry";
      retry.setAttribute("data-testid", "apps-retry");
      retry.addEventListener("click", () => {
        void loadList({ background: false });
      });
      errorCard.append(retry);
      listPane.replaceChildren(errorCard);
      restoreFocusKey(listPane, focusKey);
      keepListFocus(focusKey);
      return;
    }

    if (!trackerFound) {
      const empty = el(doc, "div", "apps-state-card");
      empty.setAttribute("data-testid", "apps-no-tracker");
      empty.append(
        el(doc, "h2", "apps-state-title", "No applications file found in your data folder"),
        el(
          doc,
          "p",
          "apps-state-text",
          "Add data/applications.md in your workspace and the War Room will index it automatically.",
        ),
      );
      listPane.replaceChildren(empty);
      settleListFocus(focusKey, empty);
      return;
    }

    if (total === 0) {
      const empty = el(doc, "div", "apps-state-card");
      empty.setAttribute("data-testid", "apps-empty");
      empty.append(
        el(doc, "h2", "apps-state-title", "No applications recorded yet"),
        el(
          doc,
          "p",
          "apps-state-text",
          "Your tracker file is present but has no application rows yet.",
        ),
      );
      listPane.replaceChildren(empty);
      settleListFocus(focusKey, empty);
      return;
    }

    if (items.length === 0) {
      const empty = el(doc, "div", "apps-state-card");
      empty.setAttribute("data-testid", "apps-no-matches");
      empty.append(
        el(doc, "h2", "apps-state-title", "No applications match the current filters"),
        el(
          doc,
          "p",
          "apps-state-text",
          "Try clearing your search or choosing a different status or date window.",
        ),
      );
      const clear = doc.createElement("button");
      clear.type = "button";
      clear.className = "apps-action-button";
      clear.textContent = "Clear filters";
      clear.setAttribute("data-testid", "apps-no-matches-clear");
      clear.addEventListener("click", resetFilters);
      empty.append(clear);
      listPane.replaceChildren(empty);
      restoreFocusKey(listPane, focusKey);
      keepListFocus(focusKey);
      return;
    }

    const tableWrap = el(doc, "div", "apps-table-wrap");
    const table = el(doc, "table", "apps-table");
    table.setAttribute("data-testid", "apps-table");

    const thead = doc.createElement("thead");
    const headRow = doc.createElement("tr");

    for (const col of TABLE_COLUMNS) {
      const th = doc.createElement("th");
      th.scope = "col";
      th.className = col.numeric ? "apps-col-num" : "";
      const isSorted = filters.sort === col.key;
      th.setAttribute(
        "aria-sort",
        isSorted ? (filters.dir === "asc" ? "ascending" : "descending") : "none",
      );
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "apps-sort-header";
      btn.setAttribute("data-sort-col", col.key);
      btn.textContent = col.key === "company" ? "Company & Role" : col.label;
      if (isSorted) {
        const indicator = el(doc, "span", "apps-sort-arrow", filters.dir === "asc" ? " ^" : " v");
        indicator.setAttribute("aria-hidden", "true");
        btn.append(indicator);
      }
      btn.addEventListener("click", () => toggleColumnSort(col.key, col.defaultDir));
      th.append(btn);
      headRow.append(th);
    }

    const reportTh = doc.createElement("th");
    reportTh.scope = "col";
    reportTh.className = "apps-col-report";
    reportTh.textContent = "Report";
    headRow.append(reportTh);

    thead.append(headRow);
    table.append(thead);

    const tbody = doc.createElement("tbody");

    for (const item of items) {
      const tr = doc.createElement("tr");
      tr.className = "apps-row";
      const isSelected = isRowSelected(item.id);
      tr.setAttribute("data-app-id", item.id);
      tr.setAttribute("data-selected", isSelected ? "true" : "false");

      tr.addEventListener("click", (event) => {
        const target = event.target;
        if (target instanceof Element && target.closest("a, button")) return;
        const selection = doc.defaultView?.getSelection();
        if (
          selection &&
          selection.toString().length > 0 &&
          selection.anchorNode instanceof Node &&
          tr.contains(selection.anchorNode)
        ) {
          return;
        }
        openDetail(item.id);
      });

      const numTd = el(doc, "td", "apps-cell apps-cell-num");
      numTd.setAttribute("data-label", "#");
      numTd.textContent = String(item.num);

      const mainTd = el(doc, "td", "apps-cell apps-cell-main");
      mainTd.setAttribute("data-label", "Role");
      const link = doc.createElement("a");
      link.className = "apps-row-link";
      link.href = hashForApplication(item.id);
      link.setAttribute("data-app-link", item.id);
      if (isSelected) link.setAttribute("aria-current", "true");
      link.addEventListener("click", (event) => {
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return;
        }
        if (!canSwitchDetail(item.id)) {
          event.preventDefault();
          return;
        }
        markApprovedDetailSwitch(item.id);
      });
      link.append(
        el(doc, "span", "apps-company", item.company || "Unknown company"),
        el(doc, "span", "apps-role", item.role || "Untitled role"),
      );
      mainTd.append(link);
      if (item.location) {
        mainTd.append(el(doc, "span", "apps-location", item.location));
      }

      const statusTd = el(doc, "td", "apps-cell apps-cell-status");
      statusTd.setAttribute("data-label", "Status");
      const pill = el(doc, "span", "apps-status-pill", item.statusLabel);
      pill.setAttribute("data-tone", statusTone(item.statusId, isTerminalState(item.statusId)));
      statusTd.append(pill);

      const dateTd = el(doc, "td", "apps-cell apps-cell-date");
      dateTd.setAttribute("data-label", "Applied");
      const dateStr = item.appliedDate ?? item.date ?? "";
      dateTd.append(el(doc, "span", "apps-date-text", dateStr || "Not set"));
      if (item.appliedDateApprox && dateStr) {
        dateTd.append(el(doc, "span", "apps-approx-badge", "approx."));
      }

      const scoreTd = el(doc, "td", "apps-cell apps-cell-score");
      scoreTd.setAttribute("data-label", "Score");
      const grade = scoreGrade(item.score, item.scoreText);
      const badge = el(doc, "span", "apps-score-badge", grade.label);
      badge.setAttribute("data-tier", grade.tier);
      scoreTd.append(badge);

      const reportTd = el(doc, "td", "apps-cell apps-cell-report");
      reportTd.setAttribute("data-label", "Report");
      const marker = el(
        doc,
        "span",
        item.hasReport ? "apps-report-pill apps-report-yes" : "apps-report-pill",
        item.hasReport ? "Report" : "None",
      );
      reportTd.append(marker);

      tr.append(numTd, mainTd, statusTd, dateTd, scoreTd, reportTd);
      tbody.append(tr);
    }

    table.append(tbody);
    tableWrap.append(table);

    const nodes = [tableWrap];
    if (items.length < matched) {
      const moreWrap = el(doc, "div", "apps-more-wrap");
      const moreBtn = doc.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "apps-action-button";
      setShowMoreState(moreBtn);
      moreBtn.setAttribute("data-testid", "apps-show-more");
      moreBtn.addEventListener("click", () => {
        void loadMore();
      });
      moreWrap.append(moreBtn);
      nodes.push(moreWrap);
    }

    listPane.replaceChildren(...nodes);
    syncHeaderTabOrder();
    restoreTableScroll();
    restoreFocusKey(listPane, focusKey);
    keepListFocus(focusKey);
  }

  function focusDetailPanelEntry() {
    if (!pendingDetailFocus) return;
    if (!detailPane.isConnected) {
      // Initial deep links render before the page is attached. Focusing a
      // detached node does nothing, so wait until it is in the document.
      queueMicrotask(() => {
        if (!destroyed && detailPane.isConnected) focusDetailPanelEntry();
      });
      return;
    }
    pendingDetailFocus = false;
    // Focus is in the global search, for example because the user started a new
    // search while this detail was loading. Taking focus now would blur the
    // search box and cancel the pending search, so leave focus where it is.
    const active = doc.activeElement;
    if (
      active instanceof HTMLElement &&
      active.id === "global-search-input" &&
      (active.hasAttribute("data-search-pending") ||
        active.getAttribute("aria-expanded") === "true")
    ) {
      return;
    }
    const titleEl = detailPane.querySelector('[data-testid="apps-detail-title"]');
    if (titleEl instanceof HTMLElement) {
      titleEl.focus({ preventScroll: true });
      return;
    }
    const closeBtn = detailPane.querySelector('[data-testid="apps-detail-close"]');
    if (closeBtn instanceof HTMLElement) {
      closeBtn.focus({ preventScroll: true });
    }
  }

  /** Stable row identity (survives duplicate->unique id transitions). */
  function stableRowKey(/** @type {ApplicationDetailItem} */ item) {
    return typeof item.rowKey === "string" && item.rowKey.length > 0 ? item.rowKey : item.id;
  }

  function isEditDirty() {
    if (detailItem === null || editRowKey !== stableRowKey(detailItem)) return false;
    const statusDirty = draftStatus !== "" && draftStatus !== editBaselineStatusId;
    const notesDirty = draftNotes !== editBaselineNotes;
    return statusDirty || notesDirty;
  }

  function clearEditState() {
    mountedStatesKey = "";
    editRowKey = null;
    editBaselineRevision = null;
    editBaselineStatusRaw = "";
    editBaselineStatusId = "";
    editBaselineNotes = "";
    pendingDiskDetail = null;
    reloadingLatest = false;
    draftStatus = "";
    draftNotes = "";
    editSaving = false;
    editError = null;
    editFeedback = null;
    prepStatusMessage = null;
    prepErrorMessage = null;
    editExternalConflict = false;
    editIdentityLost = false;
    editIdentityLostConfirmed = false;
    editConflictMessage = "Updated on disk while you were editing. Your draft is preserved.";
    committedUnsyncedEdit = null;
    editLiveRegion.textContent = "";
    editSaveSeq += 1;
    activeEditRefs = null;
  }

  /**
   * Synchronizes the editor draft with the latest server detail item.
   * When force is false and the user has unsaved edits for the same item,
   * the user's draft is preserved and an external-change notice is surfaced
   * if the underlying status or notes changed on disk.
   *
   * @param {ApplicationDetailItem} item
   * @param {boolean} [force]
   */
  function syncDraftFromDetail(item, force = false) {
    const key = stableRowKey(item);
    const rev = typeof item.revision === "string" ? item.revision : null;
    if (!force && editRowKey !== null && editRowKey !== key && isEditDirty()) {
      editConflictMessage =
        "A different application now uses this tracker number on disk. Your draft is preserved.";
      editExternalConflict = true;
      editIdentityLost = true;
      return;
    }
    if (!force && editIdentityLostConfirmed && editRowKey !== null && editRowKey !== key) {
      // A stale background response for a replacement row must not clear a
      // confirmed identity loss, even while the draft is clean.
      return;
    }
    if (editRowKey !== key || force) {
      committedUnsyncedEdit = null;
      editRowKey = key;
      editBaselineRevision = rev;
      editBaselineStatusRaw = item.statusRaw;
      editBaselineStatusId = item.statusId ?? "";
      editBaselineNotes = item.notes;
      draftStatus = item.statusId ?? "";
      draftNotes = item.notes;
      pendingDiskDetail = null;
      editError = null;
      editExternalConflict = false;
      editIdentityLost = false;
      editIdentityLostConfirmed = false;
      if (!force) editFeedback = null;
      return;
    }
    // Same logical row (even if id changed from num~hash to num).
    if (!isEditDirty()) {
      if (
        !force &&
        committedUnsyncedEdit !== null &&
        ((item.statusId ?? "") !== committedUnsyncedEdit.statusId ||
          item.notes !== expectedCommittedNotes(committedUnsyncedEdit))
      ) {
        // A save reached disk but its index sync failed, and the draft is
        // clean again. A stale response that does not hold the committed edit
        // must not replace the committed values or restore an old revision.
        return;
      }
      if (editIdentityLostConfirmed) {
        // A save or Reload confirmed on disk that the row is gone. A stale
        // background response must not clear that, even with a clean draft.
        return;
      }
      committedUnsyncedEdit = null;
      editBaselineRevision = rev;
      editBaselineStatusRaw = item.statusRaw;
      editBaselineStatusId = item.statusId ?? "";
      editBaselineNotes = item.notes;
      draftStatus = item.statusId ?? "";
      draftNotes = item.notes;
      pendingDiskDetail = null;
      editExternalConflict = false;
      // The same row is recognized again and no draft is pending, so saving is safe.
      editIdentityLost = false;
      editIdentityLostConfirmed = false;
      return;
    }
    const statusDirty = draftStatus !== "" && draftStatus !== editBaselineStatusId;
    const notesDirty = draftNotes !== editBaselineNotes;
    const capabilityConflict =
      (statusDirty && item.canEditStatus === false) || (notesDirty && item.canEditNotes === false);
    if (
      committedUnsyncedEdit !== null &&
      editBaselineRevision === null &&
      rev !== null &&
      (item.statusId ?? "") === committedUnsyncedEdit.statusId &&
      item.notes === expectedCommittedNotes(committedUnsyncedEdit)
    ) {
      // A save committed to disk but its index sync failed, and a newer draft
      // started before the refresh. The disk row holds exactly that committed
      // edit, so adopt its revision and stored values as the baseline and keep
      // the newer draft instead of reporting an external change.
      const notesTouched = draftNotes !== committedUnsyncedEdit.notes;
      const committedNotesChanged =
        item.notes !== committedUnsyncedEdit.notes &&
        item.notes !== sanitizeNotesLikeWriter(committedUnsyncedEdit.notes);
      if (notesTouched && committedNotesChanged) {
        // The writer changed Notes beyond the typed text (for example it moved
        // a legacy status annotation into Notes), and the newer draft edited
        // Notes without that text. Adopting silently could erase it, so ask.
        pendingDiskDetail = item;
        editExternalConflict = true;
        editConflictMessage =
          "Saving the status also moved text into Notes on disk. Reload to see the saved Notes before editing them. Your draft is preserved.";
        announceEditStatus(editConflictMessage);
        committedUnsyncedEdit = null;
        return;
      }
      // Fields the newer draft left untouched follow the committed disk values,
      // so the next save does not write back stale notes or status.
      if (!notesTouched && draftNotes !== item.notes) {
        draftNotes = item.notes;
        if (activeEditRefs !== null) activeEditRefs.textarea.value = item.notes;
      }
      if (draftStatus === "" || draftStatus === committedUnsyncedEdit.statusId) {
        draftStatus = item.statusId ?? draftStatus;
      }
      editBaselineRevision = rev;
      editBaselineStatusRaw = item.statusRaw;
      editBaselineStatusId = item.statusId ?? "";
      editBaselineNotes = item.notes;
      committedUnsyncedEdit = null;
    }
    const changed =
      capabilityConflict ||
      (rev !== null && editBaselineRevision !== null && rev !== editBaselineRevision) ||
      item.statusRaw !== editBaselineStatusRaw ||
      item.notes !== editBaselineNotes;
    if (
      !changed &&
      committedUnsyncedEdit === null &&
      editBaselineRevision === null &&
      rev !== null &&
      item.statusRaw === editBaselineStatusRaw &&
      item.notes === editBaselineNotes
    ) {
      // A save whose index sync failed cleared the revision. The unchanged
      // disk row still carries the latest revision, so later saves send it.
      editBaselineRevision = rev;
    }
    if (changed) {
      const wasConflict = editExternalConflict;
      pendingDiskDetail = item;
      editExternalConflict = true;
      editIdentityLost = capabilityConflict || editIdentityLostConfirmed;
      editConflictMessage = capabilityConflict
        ? "This field can no longer be edited because the tracker layout changed on disk. Your draft is preserved."
        : "Updated on disk while you were editing. Your draft is preserved.";
      if (!wasConflict) announceEditStatus(editConflictMessage);
    } else {
      pendingDiskDetail = null;
      if (!editIdentityLostConfirmed) {
        editExternalConflict = false;
        editIdentityLost = false;
      }
    }
  }

  let mountedStatesKey = "";
  function refreshMountedStatusSelect() {
    if (activeEditRefs === null || detailItem === null || states.length === 0) return;
    const key = JSON.stringify(states);
    // Rebuilding identical options would close a dropdown the user has open.
    if (key === mountedStatesKey && activeEditRefs.select.options.length >= states.length) return;
    mountedStatesKey = key;
    populateStatusSelectOptions(activeEditRefs.select, detailItem);
  }

  /** Populates the status <select> options from canonical states without losing selection. */
  function populateStatusSelectOptions(
    /** @type {HTMLSelectElement} */ selectEl,
    /** @type {ApplicationDetailItem} */ item,
  ) {
    const currentValue = draftStatus;
    mountedStatesKey = states.length > 0 ? JSON.stringify(states) : "";
    selectEl.replaceChildren();
    if (item.statusId === null) {
      const placeholder = doc.createElement("option");
      placeholder.value = "";
      placeholder.textContent = `Current: ${item.statusRaw || "Unrecognized"}`;
      placeholder.disabled = true;
      selectEl.append(placeholder);
    }
    if (states.length > 0) {
      for (const state of states) {
        const opt = doc.createElement("option");
        opt.value = state.id;
        opt.textContent = state.label;
        selectEl.append(opt);
      }
    } else if (item.statusId !== null) {
      const fallback = doc.createElement("option");
      fallback.value = item.statusId;
      fallback.textContent = item.statusLabel;
      selectEl.append(fallback);
    }
    selectEl.value = currentValue;
  }

  function syncEditControls() {
    if (activeEditRefs === null) return;
    const refs = activeEditRefs;
    const canEditStatus = detailItem === null || detailItem.canEditStatus !== false;
    const canEditNotes = detailItem === null || detailItem.canEditNotes !== false;
    const busy = editSaving || reloadingLatest;
    const dirty = isEditDirty();
    const notesDirty = draftNotes !== editBaselineNotes;
    const overLimit = notesDirty && draftNotes.length > MAX_NOTES_LENGTH;
    refs.count.textContent = `${draftNotes.length} / ${MAX_NOTES_LENGTH}`;
    refs.count.setAttribute("data-over-limit", overLimit ? "true" : "false");
    refs.select.disabled = busy || !canEditStatus;
    refs.textarea.disabled = busy;
    refs.textarea.readOnly = !canEditNotes;
    refs.reloadDraftBtn.disabled = busy;
    refs.saveBtn.disabled = !dirty || busy || overLimit || editIdentityLost;
    refs.saveBtn.textContent = editSaving ? "Saving..." : "Save changes";
    refs.resetBtn.disabled = !dirty || busy || editIdentityLost;

    if (editError !== null) {
      refs.errorBox.textContent = editError;
      refs.errorBox.hidden = false;
    } else {
      refs.errorBox.textContent = "";
      refs.errorBox.hidden = true;
    }

    if (editSaving) {
      refs.statusBox.textContent = "Saving changes to workspace...";
    } else if (reloadingLatest) {
      refs.statusBox.textContent = "Loading latest values...";
    } else if (editFeedback !== null) {
      refs.statusBox.textContent = editFeedback;
    } else if (dirty) {
      refs.statusBox.textContent = "Unsaved changes";
    } else if (!canEditStatus && !canEditNotes) {
      refs.statusBox.textContent =
        "Editing is unavailable for this application in the current workspace.";
    } else if (!canEditStatus || !canEditNotes) {
      refs.statusBox.textContent = !canEditStatus
        ? "Status editing disabled for this row."
        : "This tracker table has no Notes column.";
    } else {
      refs.statusBox.textContent = "";
    }

    refs.conflictText.textContent = editConflictMessage;
    refs.conflictBox.hidden = !editExternalConflict;
  }

  /** Restores keyboard focus to the first enabled editor control if focus was displaced. */
  function focusEditorFallback(
    /** @type {{ onlyIfDisabled?: boolean, focusedBefore?: Element | null }} */ options = {},
  ) {
    const active = doc.activeElement;
    const before = options.focusedBefore ?? null;
    const beforeWasEditorControl =
      before !== null &&
      activeEditRefs !== null &&
      (before === activeEditRefs.textarea ||
        before === activeEditRefs.select ||
        before === activeEditRefs.saveBtn ||
        before === activeEditRefs.resetBtn ||
        before === activeEditRefs.reloadDraftBtn);
    if (
      options.onlyIfDisabled === true &&
      beforeWasEditorControl &&
      (active === null || active === doc.body) &&
      before instanceof HTMLElement &&
      before.isConnected
    ) {
      // The browser already moved focus to the body when the control was disabled.
      if (activeEditRefs !== null) {
        const candidates = [
          activeEditRefs.textarea,
          activeEditRefs.select,
          activeEditRefs.resetBtn,
          activeEditRefs.reloadDraftBtn,
        ];
        for (const node of candidates) {
          if (!node.disabled && node.isConnected) {
            node.focus({ preventScroll: true });
            return;
          }
        }
      }
      return;
    }
    // After a background refresh, only recover focus that a disabled control
    // lost. Focus resting on the document body is left alone.
    if (options.onlyIfDisabled === true && (active === null || active === doc.body)) return;
    const displaced =
      active === null ||
      active === doc.body ||
      (active instanceof HTMLButtonElement && active.disabled) ||
      (active instanceof HTMLInputElement && active.disabled) ||
      (active instanceof HTMLTextAreaElement && active.disabled) ||
      (active instanceof HTMLSelectElement && active.disabled);
    if (!displaced) return;
    if (activeEditRefs !== null) {
      const candidates = [
        activeEditRefs.textarea,
        activeEditRefs.select,
        activeEditRefs.resetBtn,
        activeEditRefs.reloadDraftBtn,
      ];
      for (const node of candidates) {
        if (!node.disabled && node.isConnected) {
          node.focus({ preventScroll: true });
          return;
        }
      }
    }
    const titleEl = detailPane.querySelector('[data-testid="apps-detail-title"]');
    if (titleEl instanceof HTMLElement) {
      titleEl.focus({ preventScroll: true });
    }
  }

  async function saveDetailEdits() {
    if (
      editSaving ||
      reloadingLatest ||
      editIdentityLost ||
      detailItem === null ||
      editRowKey !== stableRowKey(detailItem)
    )
      return;
    if (!isEditDirty()) return;
    const targetId = detailItem.id;
    const statusChanged =
      detailItem.canEditStatus !== false &&
      draftStatus !== "" &&
      draftStatus !== editBaselineStatusId;
    const notesChanged = detailItem.canEditNotes !== false && draftNotes !== editBaselineNotes;
    if (!statusChanged && !notesChanged) return;
    if (notesChanged && draftNotes.length > MAX_NOTES_LENGTH) {
      editError = `Notes must be at most ${MAX_NOTES_LENGTH} characters.`;
      syncEditControls();
      return;
    }
    if (editBaselineRevision === null) {
      editError = "Missing row revision token. Reload the application before saving.";
      syncEditControls();
      return;
    }
    /** @type {Record<string, string>} */
    const body = { id: targetId, expectedRevision: editBaselineRevision };
    if (statusChanged) body.status = draftStatus;
    if (notesChanged) body.notes = draftNotes;

    // Cancel any in-flight detail GET so an older response cannot overwrite this save.
    detailGuard.cancel();
    foregroundDetailInFlight = false;
    pendingBackgroundDetailRefresh = false;

    const seq = (editSaveSeq += 1);
    editSaving = true;
    editError = null;
    editFeedback = null;
    syncEditControls();

    try {
      const response = await fetchFn("/api/applications/detail", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify(body),
      });
      if (destroyed || seq !== editSaveSeq) return;

      /** @type {unknown} */
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (destroyed || seq !== editSaveSeq) return;

      if (!response.ok) {
        let message = "Could not save changes to the local workspace.";
        let errorCode = "";
        if (
          payload !== null &&
          typeof payload === "object" &&
          "error" in payload &&
          payload.error !== null &&
          typeof payload.error === "object"
        ) {
          if ("message" in payload.error && typeof payload.error.message === "string") {
            message = payload.error.message;
          }
          if ("code" in payload.error && typeof payload.error.code === "string") {
            errorCode = payload.error.code;
          }
        }
        editSaving = false;
        if (errorCode === "sync_failed") {
          // The files were saved even though the index refresh failed. Treat the
          // draft as the saved baseline so the next refresh of those same values
          // is not reported as an external change.
          committedUnsyncedEdit = {
            statusId: draftStatus !== "" ? draftStatus : editBaselineStatusId,
            notes: draftNotes,
            prevNotes: editBaselineNotes,
            prevStatusRaw: editBaselineStatusRaw,
            statusChanged: draftStatus !== "" && draftStatus !== editBaselineStatusId,
            notesChanged: draftNotes !== editBaselineNotes,
            canEditNotes: detailItem.canEditNotes !== false,
          };
          editBaselineStatusId = draftStatus;
          editBaselineNotes = draftNotes;
          editBaselineRevision = null;
          editExternalConflict = false;
          pendingDiskDetail = null;
          editFeedback = message;
          syncEditControls();
          return;
        }
        editError = message;
        if (response.status === 404 || errorCode === "not_found") {
          // The server confirmed the row is gone, so Reset must not reopen it.
          editConflictMessage =
            "This application was removed or renumbered on disk. Your draft is preserved.";
          editExternalConflict = true;
          editIdentityLost = true;
          editIdentityLostConfirmed = true;
        }
        if (response.status === 409 && errorCode === "conflict") {
          editConflictMessage = "Updated on disk while you were editing. Your draft is preserved.";
          editExternalConflict = true;
        }
        syncEditControls();
        return;
      }

      if (!isValidDetailResponse(payload)) {
        editSaving = false;
        editError = "The local server returned unexpected application data.";
        syncEditControls();
        return;
      }

      detailGuard.cancel();
      foregroundDetailInFlight = false;
      detailItem = payload.item;
      canonicalSelectedId = payload.item.id;
      lastDetailSnapshot = JSON.stringify(payload.item);
      renderedDetailSnapshot = lastDetailSnapshot;
      editSaving = false;
      editFeedback = "Saved to applications.md.";
      syncDraftFromDetail(payload.item, true);
      syncRowSelection();
      renderDetail();
      focusEditorFallback();
      announceEditStatus("Saved changes to applications.md.");
      void loadList({ background: true });
      void loadPrepSummaries();
    } catch {
      if (destroyed || seq !== editSaveSeq) return;
      editError = "Could not reach the local War Room server.";
    } finally {
      if (!destroyed && seq === editSaveSeq) {
        editSaving = false;
        syncEditControls();
        focusEditorFallback();
        if (
          pendingBackgroundDetailRefresh &&
          selectedId !== null &&
          !selectedInvalid &&
          !foregroundDetailInFlight &&
          !reloadingLatest
        ) {
          pendingBackgroundDetailRefresh = false;
          void loadDetail(backgroundDetailId() ?? selectedId, { background: true });
        }
      }
    }
  }

  /**
   * Id used to re-fetch the open application in the background. A bare tracker
   * number becomes ambiguous if a distinct duplicate appears, so use the stable
   * row key captured when the editor loaded. An alias deep link keeps its own id
   * so a stale alias still reports not found.
   */
  function backgroundDetailId() {
    if (selectedId !== null && selectedId.includes("~")) return selectedId;
    return editRowKey ?? selectedId;
  }

  /** Fetches fresh detail without discarding the user's draft until the GET succeeds. */
  async function reloadLatestDetail() {
    if (reloadingLatest || selectedId === null) return;
    reloadingLatest = true;
    editError = null;
    syncEditControls();
    const routeIdAtReload = selectedId;
    let id = backgroundDetailId() ?? selectedId;
    const { seq, signal } = detailGuard.next();
    try {
      let response = await fetchFn(
        `/api/applications/detail?${new URLSearchParams({ id }).toString()}`,
        {
          signal,
          headers: { Accept: "application/json" },
        },
      );
      if (destroyed || !detailGuard.isCurrent(seq)) return;
      if (
        (response.status === 404 || response.status === 400) &&
        id !== selectedId &&
        selectedId !== null &&
        !selectedId.includes("~")
      ) {
        id = selectedId;
        response = await fetchFn(
          `/api/applications/detail?${new URLSearchParams({ id }).toString()}`,
          {
            signal,
            headers: { Accept: "application/json" },
          },
        );
        if (destroyed || !detailGuard.isCurrent(seq)) return;
      }
      if (response.status === 404) {
        editError = "This application no longer exists on disk. Your draft is still shown above.";
        // Confirmed gone, so Reset must not reopen editing on the stale detail.
        editConflictMessage =
          "This application was removed or renumbered on disk. Your draft is preserved.";
        editExternalConflict = true;
        editIdentityLost = true;
        editIdentityLostConfirmed = true;
        announceEditStatus(editConflictMessage);
        reloadingLatest = false;
        syncEditControls();
        return;
      }
      if (response.status === 400) {
        editError = "This application no longer exists on disk. Your draft is still shown above.";
        reloadingLatest = false;
        syncEditControls();
        return;
      }
      if (!response.ok) {
        editError = "Could not load the latest values from disk. Your draft is preserved.";
        reloadingLatest = false;
        syncEditControls();
        return;
      }
      const payload = await response.json();
      if (destroyed || !detailGuard.isCurrent(seq)) return;
      if (!isValidDetailResponse(payload)) {
        editError =
          "The local server returned unexpected application data. Your draft is preserved.";
        reloadingLatest = false;
        syncEditControls();
        return;
      }
      detailItem = payload.item;
      canonicalSelectedId = payload.item.id;
      lastDetailSnapshot = JSON.stringify(payload.item);
      renderedDetailSnapshot = lastDetailSnapshot;
      reloadingLatest = false;
      editFeedback = null;
      syncDraftFromDetail(payload.item, true);
      syncRowSelection();
      renderDetail();
      focusEditorFallback();
    } catch (error) {
      if (destroyed || isAbortError(error) || !detailGuard.isCurrent(seq)) return;
      editError = "Could not reach the local War Room server. Your draft is preserved.";
      syncEditControls();
    } finally {
      reloadingLatest = false;
      if (!destroyed && detailItem !== null) {
        syncEditControls();
        focusEditorFallback();
      }
      if (
        pendingBackgroundDetailRefresh &&
        !destroyed &&
        selectedId === routeIdAtReload &&
        !selectedInvalid &&
        !foregroundDetailInFlight
      ) {
        pendingBackgroundDetailRefresh = false;
        void loadDetail(backgroundDetailId() ?? selectedId, { background: true });
      }
    }
  }

  async function loadPrepSummaries() {
    const seq = ++prepLoadSeq;
    try {
      if (prepEnabled === null) {
        const stRes = await fetchFn("/api/status", { headers: { Accept: "application/json" } });
        if (destroyed || seq !== prepLoadSeq || !stRes.ok) return;
        const stData = await stRes.json().catch(() => null);
        if (destroyed || seq !== prepLoadSeq) return;
        prepEnabled = stData?.prepReady === true;
      }
      if (!prepEnabled) return;
      const response = await fetchFn("/api/prep", { headers: { Accept: "application/json" } });
      if (destroyed || seq !== prepLoadSeq || !response.ok) return;
      const raw = await response.json().catch(() => null);
      if (destroyed || seq !== prepLoadSeq) return;
      prepByAppId = parsePrepSummaryMap(raw);
      if (detailItem !== null) renderDetail();
    } catch {
      // Optional endpoint; ignore silently if unavailable.
    }
  }

  /** @param {string} applicationId @param {number} [expectedVersion] */
  async function buildPrepForRow(applicationId, expectedVersion) {
    if (destroyed || buildingPrepAppId !== null) return;
    buildingPrepAppId = applicationId;
    prepFeedbackAppId = applicationId;
    prepErrorMessage = null;
    prepStatusMessage = null;
    renderDetail();
    try {
      const response = await fetchFn("/api/prep/build", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({
          applicationId,
          preserveNotes: true,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        }),
      });
      if (destroyed) return;
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        prepErrorMessage = data?.error?.message || "Could not build the interview prep pack.";
        if (response.status === 409) await loadPrepSummaries();
        return;
      }
      prepStatusMessage = "Interview prep pack ready.";
      await loadPrepSummaries();
    } catch {
      if (!destroyed) prepErrorMessage = "Could not reach the local server.";
    } finally {
      buildingPrepAppId = null;
      if (!destroyed && detailItem !== null) renderDetail();
    }
  }

  function renderDetail() {
    const isOpen = selectedId !== null;
    // Capture the table's horizontal scroll before the list pane can be hidden.
    rememberTableScroll();
    section.setAttribute("data-detail-open", isOpen ? "true" : "false");
    workspace.setAttribute("data-detail-open", isOpen ? "true" : "false");
    detailPane.hidden = !isOpen;
    if (!isOpen) {
      activeEditRefs = null;
      detailPane.replaceChildren();
      // The list pane is visible again; reapply the saved horizontal scroll
      // in case a refresh rebuilt the table while the pane was hidden.
      restoreTableScroll();
      return;
    }

    const focusKey = captureFocusKey(doc, detailPane);
    const prevScrollTop = detailPane.scrollTop;
    const prevCodeScrolls = [...detailPane.querySelectorAll(".apps-report-code")].map((node) =>
      node instanceof HTMLElement ? node.scrollLeft : 0,
    );

    const panel = el(doc, "div", "apps-detail-card");

    const topBar = el(doc, "div", "apps-detail-topbar");
    const backBtn = doc.createElement("button");
    backBtn.type = "button";
    backBtn.className = "apps-detail-close";
    backBtn.textContent = "Back to list";
    backBtn.setAttribute("aria-label", "Back to list, close application details");
    backBtn.setAttribute("data-testid", "apps-detail-close");
    backBtn.addEventListener("click", closeDetail);
    topBar.append(backBtn);
    if (detailItem !== null) {
      const editRowBtn = doc.createElement("button");
      editRowBtn.type = "button";
      editRowBtn.className = "ed-btn edit-only";
      editRowBtn.textContent = "Edit notes and follow-up";
      editRowBtn.setAttribute("data-edit-row", detailItem.id);
      editRowBtn.setAttribute("data-testid", "apps-edit-row-btn");
      topBar.append(editRowBtn);
    }
    panel.append(topBar);

    if (detailNotFound || selectedInvalid) {
      const state = el(doc, "div", "apps-detail-state");
      state.setAttribute("data-testid", "apps-detail-not-found");
      const title = el(doc, "h2", "apps-detail-title", "Application not found");
      title.tabIndex = -1;
      title.setAttribute("data-testid", "apps-detail-title");
      const displayId = safeDisplaySegment(selectedId ?? "");
      state.append(
        title,
        el(
          doc,
          "p",
          "apps-state-text",
          `No application matches "${displayId}". It may have been removed or renumbered.`,
        ),
      );
      panel.append(state);
      detailPane.replaceChildren(panel);
      settleDetailFocus(focusKey);
      return;
    }

    if (detailLoading && detailItem === null) {
      const state = el(doc, "div", "apps-detail-state");
      state.setAttribute("data-testid", "apps-detail-loading");
      const title = el(doc, "h2", "apps-detail-title", "Loading application");
      title.tabIndex = -1;
      title.setAttribute("data-testid", "apps-detail-title");
      state.append(title, el(doc, "p", "apps-state-text", "Fetching role details..."));
      panel.append(state);
      detailPane.replaceChildren(panel);
      // On narrow screens the focused row is hidden while loading, so move focus
      // into the panel now instead of leaving it on a hidden link.
      settleDetailFocus(focusKey);
      return;
    }

    if (detailError !== null) {
      const state = el(doc, "div", "apps-detail-state");
      state.setAttribute("data-testid", "apps-detail-error");
      const title = el(doc, "h2", "apps-detail-title", "Unable to load details");
      title.tabIndex = -1;
      title.setAttribute("data-testid", "apps-detail-title");
      state.append(title, el(doc, "p", "apps-state-text", detailError));
      const retry = doc.createElement("button");
      retry.type = "button";
      retry.className = "apps-action-button";
      retry.textContent = "Retry";
      retry.setAttribute("data-testid", "apps-detail-retry");
      retry.addEventListener("click", () => {
        if (selectedId !== null) void loadDetail(selectedId, { background: false });
      });
      state.append(retry);
      panel.append(state);
      detailPane.replaceChildren(panel);
      settleDetailFocus(focusKey);
      return;
    }

    if (detailItem === null) {
      detailPane.replaceChildren(panel);
      return;
    }

    const item = detailItem;

    const head = el(doc, "div", "apps-detail-header");
    const idRow = el(doc, "div", "apps-detail-badges");
    idRow.append(el(doc, "span", "apps-detail-num", `#${item.num}`));
    const pill = el(doc, "span", "apps-status-pill", item.statusLabel);
    pill.setAttribute("data-tone", statusTone(item.statusId, isTerminalState(item.statusId)));
    idRow.append(pill);
    const grade = scoreGrade(item.score, item.scoreText);
    const scoreBadge = el(doc, "span", "apps-score-badge", grade.label);
    scoreBadge.setAttribute("data-tier", grade.tier);
    idRow.append(scoreBadge);

    const title = el(doc, "h2", "apps-detail-title", item.company || "Unknown company");
    title.tabIndex = -1;
    title.setAttribute("data-testid", "apps-detail-title");

    head.append(idRow, title, el(doc, "p", "apps-detail-role", item.role || "Untitled role"));

    const safeUrl = safeExternalUrl(item.url);
    if (safeUrl !== null) {
      const link = doc.createElement("a");
      link.className = "apps-external-link";
      link.href = safeUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Open job posting";
      link.setAttribute("data-testid", "apps-detail-link");
      head.append(link);
    }

    panel.append(head);

    const dl = el(doc, "dl", "apps-meta-grid");
    const addMeta = (/** @type {string} */ label, /** @type {string} */ value) => {
      const wrap = el(doc, "div", "apps-meta-item");
      wrap.append(el(doc, "dt", "apps-meta-label", label), el(doc, "dd", "apps-meta-value", value));
      dl.append(wrap);
    };

    const appliedLabel = item.appliedDate
      ? item.appliedDateApprox
        ? `${item.appliedDate} (approx.)`
        : item.appliedDate
      : "Not recorded";
    addMeta("Applied", appliedLabel);
    addMeta("Tracker date", item.date || "Not recorded");
    addMeta("Via", item.via || "Not recorded");
    addMeta("Location", item.location || "Not recorded");
    addMeta("PDF", item.pdfReady ? "Ready" : "Not generated");
    panel.append(dl);

    if (editRowKey !== stableRowKey(item) && !(editIdentityLostConfirmed && editRowKey !== null)) {
      // A confirmed identity loss keeps the preserved draft and its disabled
      // Reset even when the panel re-renders with a replacement row.
      syncDraftFromDetail(item, true);
    }

    const editSection = el(doc, "section", "apps-detail-section apps-edit-section");
    editSection.append(el(doc, "h3", "apps-section-heading", "Status & notes"));

    const editForm = doc.createElement("form");
    editForm.className = "apps-edit-form";
    editForm.setAttribute("data-testid", "apps-edit-form");
    editForm.addEventListener("submit", (event) => {
      event.preventDefault();
      void saveDetailEdits();
    });

    const conflictBox = el(doc, "div", "apps-edit-notice");
    conflictBox.setAttribute("role", "status");
    conflictBox.setAttribute("data-testid", "apps-edit-conflict");
    conflictBox.hidden = !editExternalConflict;
    const conflictText = el(
      doc,
      "span",
      "apps-edit-notice-text",
      "Updated on disk while you were editing. Your draft is preserved.",
    );
    const reloadDraftBtn = doc.createElement("button");
    reloadDraftBtn.type = "button";
    reloadDraftBtn.className = "apps-edit-notice-btn";
    reloadDraftBtn.textContent = "Discard draft & reload";
    reloadDraftBtn.setAttribute("data-testid", "apps-edit-reload");
    reloadDraftBtn.addEventListener("click", () => {
      void reloadLatestDetail();
    });
    conflictBox.append(conflictText, reloadDraftBtn);
    editForm.append(conflictBox);

    const statusField = el(doc, "div", "apps-edit-field");
    const statusLabel = doc.createElement("label");
    statusLabel.className = "apps-label";
    statusLabel.htmlFor = "apps-edit-status";
    statusLabel.textContent = "Status";
    const statusSelect = doc.createElement("select");
    statusSelect.className = "apps-select apps-edit-select";
    statusSelect.id = "apps-edit-status";
    statusSelect.setAttribute("data-testid", "apps-edit-status");
    populateStatusSelectOptions(statusSelect, item);
    statusSelect.addEventListener("change", () => {
      draftStatus = statusSelect.value;
      editError = null;
      editFeedback = null;
      syncEditControls();
    });
    statusField.append(statusLabel, statusSelect);
    editForm.append(statusField);

    const notesField = el(doc, "div", "apps-edit-field");
    const notesLabelRow = el(doc, "div", "apps-edit-label-row");
    const notesLabel = doc.createElement("label");
    notesLabel.className = "apps-label";
    notesLabel.htmlFor = "apps-edit-notes";
    notesLabel.textContent = "Notes";
    const notesCount = el(
      doc,
      "span",
      "apps-edit-count",
      `${draftNotes.length} / ${MAX_NOTES_LENGTH}`,
    );
    notesCount.id = "apps-edit-count";
    notesCount.setAttribute("data-testid", "apps-edit-count");
    notesLabelRow.append(notesLabel, notesCount);

    const notesTextarea = doc.createElement("textarea");
    notesTextarea.className = "apps-textarea";
    notesTextarea.id = "apps-edit-notes";
    notesTextarea.setAttribute("aria-describedby", "apps-edit-count");
    notesTextarea.rows = 3;
    notesTextarea.maxLength = MAX_NOTES_LENGTH;
    notesTextarea.placeholder = "Add notes for this application...";
    notesTextarea.value = draftNotes;
    notesTextarea.setAttribute("data-testid", "apps-edit-notes");
    notesTextarea.addEventListener("input", () => {
      draftNotes = notesTextarea.value;
      editError = null;
      editFeedback = null;
      syncEditControls();
    });
    notesField.append(notesLabelRow, notesTextarea);
    editForm.append(notesField);

    const errorBox = el(doc, "p", "apps-edit-error", editError ?? "");
    errorBox.setAttribute("role", "alert");
    errorBox.setAttribute("data-testid", "apps-edit-error");
    errorBox.hidden = editError === null;
    editForm.append(errorBox);

    const actionsRow = el(doc, "div", "apps-edit-actions");
    const saveBtn = doc.createElement("button");
    saveBtn.type = "submit";
    saveBtn.className = "apps-action-button apps-save-button";
    saveBtn.textContent = "Save changes";
    saveBtn.setAttribute("data-testid", "apps-edit-save");

    const resetBtn = doc.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "apps-secondary-button";
    resetBtn.textContent = "Reset";
    resetBtn.setAttribute("data-testid", "apps-edit-reset");
    resetBtn.addEventListener("click", () => {
      if (detailItem === null) return;
      if (editIdentityLost) {
        // The row is known to be gone or replaced, so do not reopen editing on it.
        announceEditStatus(editConflictMessage);
        return;
      }
      editError = null;
      editFeedback = null;
      const latest = pendingDiskDetail ?? detailItem;
      detailItem = latest;
      renderedDetailSnapshot = JSON.stringify(latest);
      syncDraftFromDetail(latest, true);
      renderDetail();
      focusEditorFallback();
    });

    const statusBox = el(doc, "span", "apps-edit-status-msg", "");
    statusBox.setAttribute("role", "status");
    statusBox.setAttribute("aria-live", "polite");
    statusBox.setAttribute("data-testid", "apps-edit-status-msg");

    actionsRow.append(saveBtn, resetBtn, statusBox);
    editForm.append(actionsRow);

    if (states.length === 0 && !statesRetriedForEditor) {
      statesRetriedForEditor = true;
      // The earlier states request may have failed; try again so the selector
      // is not left with only the current value.
      void loadStates();
    }
    activeEditRefs = {
      select: statusSelect,
      textarea: notesTextarea,
      count: notesCount,
      saveBtn,
      resetBtn,
      errorBox,
      statusBox,
      conflictBox,
      conflictText,
      reloadDraftBtn,
    };
    syncEditControls();

    editSection.append(editForm);
    panel.append(editSection);

    if (prepEnabled === true) {
      const prepSection = el(doc, "section", "apps-detail-section apps-prep-section");
      prepSection.setAttribute("data-testid", "apps-prep-section");
      prepSection.append(el(doc, "h3", "apps-section-heading", "Interview prep pack"));
      const prepSummary = prepByAppId[item.id] ?? null;
      const isPrepBuilding = buildingPrepAppId === item.id;
      const isInterviewRow = item.statusId === "interview";

      if (prepSummary && prepSummary.ready) {
        const metaText = `Updated ${formatPrepTimestamp(prepSummary.updatedAt || prepSummary.builtAt)} | ${formatChecklistProgress(prepSummary.checklistDone, prepSummary.checklistTotal)}.`;
        prepSection.append(el(doc, "p", "apps-prep-note", metaText));
      } else {
        prepSection.append(
          el(
            doc,
            "p",
            "apps-prep-note",
            "Cheat sheet, interview plan, evaluation highlights, job description snapshot, story bank, likely questions, and prep checklist.",
          ),
        );
      }

      if (prepFeedbackAppId === item.id && prepErrorMessage) {
        const errP = el(doc, "p", "apps-edit-error", prepErrorMessage);
        errP.setAttribute("role", "alert");
        prepSection.append(errP);
      } else if (prepFeedbackAppId === item.id && prepStatusMessage) {
        const okP = el(doc, "p", "apps-prep-status", prepStatusMessage);
        okP.setAttribute("role", "status");
        prepSection.append(okP);
      }

      const prepActs = el(doc, "div", "apps-prep-actions");
      if (prepSummary && prepSummary.ready) {
        const openLink = doc.createElement("a");
        openLink.href = prepReaderUrl(item.id);
        openLink.target = "_blank";
        openLink.rel = "noopener noreferrer";
        openLink.className = "apps-action-button apps-prep-link";
        openLink.textContent = "Open prep pack";
        openLink.setAttribute("data-testid", "apps-open-prep-pack");
        prepActs.append(openLink);

        const rebuildBtn = doc.createElement("button");
        rebuildBtn.type = "button";
        rebuildBtn.className = "apps-secondary-button";
        rebuildBtn.textContent = isPrepBuilding ? "Rebuilding..." : "Rebuild";
        rebuildBtn.disabled = isPrepBuilding;
        rebuildBtn.setAttribute("data-testid", "apps-rebuild-prep-pack");
        rebuildBtn.addEventListener(
          "click",
          () => void buildPrepForRow(item.id, prepSummary.version),
        );
        prepActs.append(rebuildBtn);

        const dlLink = doc.createElement("a");
        dlLink.href = prepDownloadUrl(item.id);
        dlLink.className = "apps-secondary-button apps-prep-link";
        dlLink.textContent = "Download markdown";
        dlLink.setAttribute("data-testid", "apps-download-prep-pack");
        prepActs.append(dlLink);
      } else {
        const buildBtn = doc.createElement("button");
        buildBtn.type = "button";
        buildBtn.className = isInterviewRow ? "apps-action-button" : "apps-secondary-button";
        buildBtn.textContent = isPrepBuilding ? "Building..." : "Build prep pack";
        buildBtn.disabled = isPrepBuilding;
        buildBtn.setAttribute("data-testid", "apps-build-prep-pack");
        buildBtn.addEventListener(
          "click",
          () => void buildPrepForRow(item.id, prepSummary?.version ?? 0),
        );
        prepActs.append(buildBtn);
      }
      prepSection.append(prepActs);
      panel.append(prepSection);
    }

    const historySection = el(doc, "section", "apps-detail-section");
    historySection.append(el(doc, "h3", "apps-section-heading", "Status history"));
    if (item.historyAmbiguous) {
      historySection.append(
        el(
          doc,
          "p",
          "apps-detail-muted",
          `Multiple rows share tracker number #${item.num}, so ledger history cannot be matched to this single row.`,
        ),
      );
    } else if (item.history.length === 0) {
      historySection.append(
        el(doc, "p", "apps-detail-muted", "No status history recorded in the ledger."),
      );
    } else {
      const timeline = el(doc, "ol", "apps-history-list");
      timeline.setAttribute("data-testid", "apps-detail-history");
      for (const entry of item.history) {
        const li = el(doc, "li", "apps-history-item");
        const top = el(doc, "div", "apps-history-top");
        const transition = entry.from ? `${entry.from} -> ${entry.to}` : entry.to;
        top.append(
          el(doc, "span", "apps-history-transition", transition),
          el(doc, "span", "apps-history-date", entry.date),
        );
        li.append(top);
        const subParts = [];
        if (entry.source) subParts.push(entry.source);
        if (entry.note) subParts.push(entry.note);
        if (subParts.length > 0) {
          li.append(el(doc, "p", "apps-history-note", subParts.join(" | ")));
        }
        timeline.append(li);
      }
      historySection.append(timeline);
    }
    panel.append(historySection);

    const reportSection = el(doc, "section", "apps-detail-section");
    reportSection.append(el(doc, "h3", "apps-section-heading", "Evaluation report"));
    if (item.report && item.report.available && typeof item.report.text === "string") {
      if (item.report.text.length === 0) {
        const emptyReport = el(doc, "p", "apps-detail-muted", "Linked report file is empty.");
        emptyReport.setAttribute("data-testid", "apps-detail-report-empty");
        reportSection.append(emptyReport);
      } else {
        if (isReportTruncated(item)) {
          const notice = el(
            doc,
            "p",
            "apps-truncation-notice",
            "This report was truncated at the 200 KB display cap. Open the markdown file in your reports folder to read the full report.",
          );
          notice.setAttribute("role", "note");
          notice.setAttribute("data-testid", "apps-report-truncated");
          reportSection.append(notice);
        }
        const reportBody = el(doc, "div", "apps-report-body");
        reportBody.setAttribute("data-testid", "apps-detail-report");
        reportBody.append(renderReportNodes(doc, item.report.text));
        reportSection.append(reportBody);
      }
    } else if (item.report && !item.report.available) {
      reportSection.append(
        el(doc, "p", "apps-detail-muted", "Linked report file is not available on disk."),
      );
    } else {
      reportSection.append(
        el(doc, "p", "apps-detail-muted", "No report linked to this application."),
      );
    }
    panel.append(reportSection);

    detailPane.replaceChildren(panel);
    if (prevScrollTop > 0) detailPane.scrollTop = prevScrollTop;
    const newCodeNodes = detailPane.querySelectorAll(".apps-report-code");
    for (let i = 0; i < newCodeNodes.length && i < prevCodeScrolls.length; i += 1) {
      const node = newCodeNodes[i];
      const left = prevCodeScrolls[i] ?? 0;
      if (node instanceof HTMLElement && left > 0) node.scrollLeft = left;
    }

    settleDetailFocus(focusKey);
  }

  // --- Data fetching ---
  async function loadStates() {
    const { seq, signal } = statesGuard.next();
    try {
      const response = await fetchFn("/api/applications/states", {
        signal,
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return;
      /** @type {ApplicationsStatesResponse} */
      const payload = await response.json();
      if (destroyed || !statesGuard.isCurrent(seq)) return;
      if (isValidStatesResponse(payload)) {
        states = payload.states;
        renderStatusChips();
        if (activeEditRefs !== null && detailItem !== null) {
          refreshMountedStatusSelect();
        }
      }
    } catch (error) {
      if (isAbortError(error)) return;
    }
  }

  /**
   * Fetches up to targetCount rows across one or more 200-row API pages so
   * background refreshes never silently trim lists paged beyond 200 rows.
   *
   * @param {ApplicationsFilterState} activeFilters
   * @param {number} targetCount
   * @param {AbortSignal} signal
   * @returns {Promise<ApplicationsListResponse | null>}
   */
  async function fetchListRange(activeFilters, targetCount, signal) {
    // Pages are separate HTTP requests, so a sync between them can shift rows.
    // If a snapshot changes mid-fetch, reload from offset 0, at most 2 retries.
    // If every attempt drifted, return null so a mixed list is never committed.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await fetchListRangeOnce(activeFilters, targetCount, signal);
      if (result === null) return null;
      if (!result.drifted) return result.payload;
    }
    return null;
  }

  /**
   * @param {ApplicationsFilterState} activeFilters
   * @param {number} targetCount
   * @param {AbortSignal} signal
   * @returns {Promise<{ payload: ApplicationsListResponse, drifted: boolean } | null>}
   */
  async function fetchListRangeOnce(activeFilters, targetCount, signal) {
    /** @type {ApplicationsListResponse | null} */
    let firstPayload = null;
    /** @type {ApplicationListItem[]} */
    const collected = [];
    const seen = new Set();
    let offset = 0;
    let drifted = false;

    while (offset < targetCount) {
      const pageSize = Math.min(MAX_PAGE_LIMIT, targetCount - offset);
      const qs = buildApplicationsQueryString(activeFilters, offset, pageSize);
      const response = await fetchFn(`/api/applications?${qs}`, {
        signal,
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return null;
      const raw = await response.json();
      if (!isValidListResponse(raw)) return null;
      if (firstPayload === null) firstPayload = raw;
      else if (
        raw.syncedAt !== firstPayload.syncedAt ||
        raw.total !== firstPayload.total ||
        raw.matched !== firstPayload.matched
      ) {
        drifted = true;
      }
      let added = 0;
      for (const item of raw.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          collected.push(item);
          added += 1;
        }
      }
      if (raw.items.length > 0 && added === 0 && collected.length < raw.matched) drifted = true;
      if (raw.items.length < pageSize || collected.length >= raw.matched) break;
      offset += raw.items.length;
    }

    if (firstPayload === null) return null;
    return { payload: { ...firstPayload, items: collected }, drifted };
  }

  /** @param {{ background: boolean }} opts */
  async function loadList(opts) {
    // Never let a background refresh abort an active foreground load.
    if (opts.background && foregroundListInFlight) {
      pendingBackgroundListRefresh = true;
      return;
    }

    if (opts.background && loadingMore) {
      // Let Show more finish first; it replays this refresh afterwards.
      pendingBackgroundListRefresh = true;
      return;
    }

    if (!opts.background) {
      // A foreground replacement supersedes any in-flight Show more pagination.
      moreGuard.cancel();
      loadingMore = false;
    }

    const { seq, signal } = listGuard.next();
    backgroundListInFlight = opts.background;
    // While a typed search is still waiting on its debounce, refresh the query
    // that produced the visible rows, not the not-yet-applied text.
    const requestFilters =
      opts.background && searchTimer !== null ? { ...appliedFilters } : { ...filters };
    const requestQueryKey = buildApplicationsQueryString(requestFilters, 0, DEFAULT_LIMIT);
    if (!opts.background) foregroundRequestKey = requestQueryKey;
    else backgroundRequestKey = requestQueryKey;
    const targetCount = opts.background ? Math.max(DEFAULT_LIMIT, items.length) : DEFAULT_LIMIT;

    if (!opts.background) {
      foregroundListInFlight = true;
      listError = null;
      if (items.length === 0) {
        listLoading = true;
        listReloading = false;
        renderList();
      } else {
        listReloading = true;
        syncBusyState();
      }
    }

    try {
      const payload = await fetchListRange(requestFilters, targetCount, signal);
      if (destroyed || !listGuard.isCurrent(seq)) return;
      if (
        opts.background &&
        requestQueryKey !==
          buildApplicationsQueryString(
            searchTimer !== null && listError === null ? appliedFilters : filters,
            0,
            DEFAULT_LIMIT,
          )
      ) {
        // The search changed while this refresh was in flight. Do not commit
        // results for a query the user has already left.
        syncBusyState();
        return;
      }
      if (payload === null) {
        if (!opts.background) {
          listLoading = false;
          listReloading = false;
          listError = "The local server could not return your applications.";
          lastListSnapshot = null;
          renderList();
        } else {
          syncBusyState();
        }
        return;
      }

      const nextSnapshot = JSON.stringify({
        queryKey: requestQueryKey,
        trackerFound: payload.trackerFound,
        syncedAt: payload.syncedAt,
        issues: payload.issues,
        total: payload.total,
        matched: payload.matched,
        summary: payload.summary,
        states: payload.states,
        items: payload.items,
      });

      trackerFound = payload.trackerFound;
      syncedAt = payload.syncedAt;
      issues = payload.issues;
      total = payload.total;
      matched = payload.matched;
      summary = payload.summary;
      if (Array.isArray(payload.states) && payload.states.length > 0) {
        states = payload.states;
        refreshMountedStatusSelect();
      }
      items = payload.items;
      loadedQueryKey = requestQueryKey;
      loadedSyncedAt = payload.syncedAt;
      appliedFilters = { ...requestFilters };
      moreError = null;
      listLoading = false;
      listReloading = false;
      listError = null;

      if (opts.background && nextSnapshot === lastListSnapshot) {
        syncBusyState();
        syncMoreError();
        return;
      }
      lastListSnapshot = nextSnapshot;
      renderList();
    } catch (error) {
      if (destroyed || isAbortError(error) || !listGuard.isCurrent(seq)) return;
      if (!opts.background) {
        listLoading = false;
        listReloading = false;
        listError = "Could not reach the local War Room server.";
        lastListSnapshot = null;
        renderList();
      } else {
        syncBusyState();
      }
    } finally {
      if (listGuard.isCurrent(seq)) {
        backgroundListInFlight = false;
        backgroundRequestKey = null;
      }
      if (!opts.background && listGuard.isCurrent(seq)) {
        foregroundListInFlight = false;
        foregroundRequestKey = null;
        listLoading = false;
        listReloading = false;
        syncBusyState();
        if (pendingBackgroundListRefresh && !destroyed) {
          pendingBackgroundListRefresh = false;
          void loadList({ background: true });
        }
      }
    }
  }

  function replayPendingBackgroundRefresh() {
    if (pendingBackgroundListRefresh && !destroyed && !foregroundListInFlight) {
      pendingBackgroundListRefresh = false;
      void loadList({ background: true });
    }
  }

  async function loadMore() {
    const moreBtnBefore = listPane.querySelector('[data-testid="apps-show-more"]');
    if (
      moreBtnBefore instanceof HTMLButtonElement &&
      moreBtnBefore.getAttribute("aria-disabled") === "true"
    ) {
      return;
    }
    if (loadingMore || listLoading || listReloading || items.length >= matched) return;
    if (backgroundListInFlight) {
      // An older background refresh must never land after this page and shrink the list.
      listGuard.cancel();
      backgroundListInFlight = false;
      pendingBackgroundListRefresh = true;
    }
    const hadFocus = moreBtnBefore !== null && doc.activeElement === moreBtnBefore;
    const previousIds = new Set(items.map((item) => item.id));
    // Page with the filters that produced the visible rows, never a newer
    // search that is still waiting on its debounce.
    const requestFilters = { ...appliedFilters };
    const expectedQueryKey = loadedQueryKey;
    const { seq, signal } = moreGuard.next();
    loadingMore = true;
    moreError = null;
    syncBusyState();
    const moreBtn = listPane.querySelector('[data-testid="apps-show-more"]');
    if (moreBtn instanceof HTMLButtonElement) {
      moreBtn.textContent = "Loading more...";
    }

    const qs = buildApplicationsQueryString(requestFilters, items.length, DEFAULT_LIMIT);
    let failed = false;
    try {
      const response = await fetchFn(`/api/applications?${qs}`, {
        signal,
        headers: { Accept: "application/json" },
      });
      if (destroyed || !moreGuard.isCurrent(seq) || loadedQueryKey !== expectedQueryKey) return;
      if (!response.ok) {
        failed = true;
        return;
      }
      const payload = await response.json();
      if (destroyed || !moreGuard.isCurrent(seq) || loadedQueryKey !== expectedQueryKey) return;
      if (!isValidListResponse(payload)) {
        failed = true;
        return;
      }
      const seen = new Set(items.map((item) => item.id));
      const added = payload.items.filter((next) => !seen.has(next.id)).length;
      const overlap = added < payload.items.length;
      // matched/total can shift without a new syncedAt, for example when the
      // Last 7 days cutoff crosses midnight UTC.
      const drifted =
        payload.syncedAt !== loadedSyncedAt ||
        payload.matched !== matched ||
        payload.total !== total;
      const stalled = added === 0 && items.length < payload.matched;
      if (drifted || stalled || (overlap && items.length + added < payload.matched)) {
        // The tracker changed between pages, so offsets no longer line up.
        // Rebuild the expanded window from offset 0 instead of appending.
        const rebuilt = await fetchListRange(requestFilters, items.length + DEFAULT_LIMIT, signal);
        if (destroyed || !moreGuard.isCurrent(seq) || loadedQueryKey !== expectedQueryKey) return;
        if (rebuilt === null) {
          failed = true;
          return;
        }
        items = rebuilt.items;
        matched = rebuilt.matched;
        total = rebuilt.total;
        summary = rebuilt.summary;
        trackerFound = rebuilt.trackerFound;
        issues = rebuilt.issues;
        if (Array.isArray(rebuilt.states) && rebuilt.states.length > 0) {
          states = rebuilt.states;
          refreshMountedStatusSelect();
        }
        loadedSyncedAt = rebuilt.syncedAt;
        syncedAt = rebuilt.syncedAt;
        lastListSnapshot = null;
      } else {
        for (const next of payload.items) {
          if (!seen.has(next.id)) items.push(next);
        }
        matched = payload.matched;
        total = payload.total;
        summary = payload.summary;
        loadedSyncedAt = payload.syncedAt;
        lastListSnapshot = null;
      }
    } catch (error) {
      if (isAbortError(error)) return;
      if (!moreGuard.isCurrent(seq)) return;
      failed = true;
    } finally {
      if (moreGuard.isCurrent(seq)) {
        loadingMore = false;
        if (failed) moreError = "Could not load more applications. Try again.";
        if (!destroyed && loadedQueryKey === expectedQueryKey) {
          // Check before the re-render, which may itself move focus to a fallback.
          const activeBeforeRender = doc.activeElement;
          const stillHere =
            hadFocus &&
            (activeBeforeRender === moreBtnBefore ||
              activeBeforeRender === null ||
              activeBeforeRender === doc.body ||
              activeBeforeRender === doc.documentElement);
          renderList();
          // Only move focus if the user has not moved it elsewhere meanwhile.
          if (stillHere) {
            const btn = listPane.querySelector('[data-testid="apps-show-more"]');
            if (btn instanceof HTMLElement) {
              btn.focus({ preventScroll: true });
            } else if (!failed) {
              // Last page removes the button, so move focus to the first newly added row.
              // Works for plain appends and for rebuilds after an insertion.
              const firstNew = items.find((item) => !previousIds.has(item.id));
              const link =
                firstNew === undefined
                  ? null
                  : listPane.querySelector(`a[data-app-link="${escapeAttr(firstNew.id)}"]`);
              if (link instanceof HTMLElement) link.focus({ preventScroll: true });
              else heading.focus({ preventScroll: true });
            }
          }
        } else {
          syncBusyState();
        }
        replayPendingBackgroundRefresh();
      }
    }
  }

  /**
   * @param {string} id
   * @param {{ background: boolean }} opts
   */
  async function loadDetail(id, opts) {
    if (opts.background && (foregroundDetailInFlight || reloadingLatest || editSaving)) {
      pendingBackgroundDetailRefresh = true;
      return;
    }

    const { seq, signal } = detailGuard.next();
    if (!opts.background) {
      clearEditState();
      foregroundDetailInFlight = true;
      detailLoading = true;
      detailNotFound = false;
      detailError = null;
      detailItem = null;
      lastDetailSnapshot = null;
      renderedDetailSnapshot = null;
      renderDetail();
    }

    const params = new URLSearchParams({ id });
    try {
      let response = await fetchFn(`/api/applications/detail?${params.toString()}`, {
        signal,
        headers: { Accept: "application/json" },
      });
      if (destroyed || !detailGuard.isCurrent(seq)) return;
      if (
        (response.status === 404 || response.status === 400) &&
        opts.background &&
        id !== selectedId &&
        selectedId !== null &&
        !selectedId.includes("~")
      ) {
        // The stable alias can change if an external edit alters identity fields
        // such as company or role. The bare number still finds a unique row.
        id = selectedId;
        response = await fetchFn(
          `/api/applications/detail?${new URLSearchParams({ id }).toString()}`,
          {
            signal,
            headers: { Accept: "application/json" },
          },
        );
        if (destroyed || !detailGuard.isCurrent(seq)) return;
      }
      if (response.status === 404 || response.status === 400) {
        if (opts.background && detailItem !== null && (isEditDirty() || editSaving)) {
          if (!editSaving) {
            editConflictMessage =
              "This application was removed or renumbered on disk. Your draft is preserved.";
            editExternalConflict = true;
            editIdentityLost = true;
            announceEditStatus(editConflictMessage);
            const focusedBeforeRefresh = doc.activeElement;
            syncEditControls();
            focusEditorFallback({ onlyIfDisabled: true, focusedBefore: focusedBeforeRefresh });
          }
          return;
        }
        detailLoading = false;
        detailNotFound = true;
        detailError = null;
        detailItem = null;
        canonicalSelectedId = null;
        syncRowSelection();
        lastDetailSnapshot = null;
        renderDetail();
        return;
      }
      if (!response.ok) {
        if (!opts.background) {
          detailLoading = false;
          detailError = "The local server could not load this application.";
          renderDetail();
        }
        return;
      }
      const payload = await response.json();
      if (destroyed || !detailGuard.isCurrent(seq)) return;
      if (!isValidDetailResponse(payload)) {
        if (!opts.background) {
          detailLoading = false;
          detailError = "The local server returned unexpected application data.";
          renderDetail();
        }
        return;
      }

      const incomingKey = stableRowKey(payload.item);
      if (
        opts.background &&
        detailItem !== null &&
        editRowKey !== null &&
        incomingKey !== editRowKey &&
        (isEditDirty() || editSaving || editIdentityLostConfirmed)
      ) {
        if (!editSaving) {
          editConflictMessage =
            "A different application now uses this tracker number on disk. Your draft is preserved.";
          editExternalConflict = true;
          editIdentityLost = true;
          announceEditStatus(editConflictMessage);
          const focusedBeforeRefresh = doc.activeElement;
          syncEditControls();
          focusEditorFallback({ onlyIfDisabled: true, focusedBefore: focusedBeforeRefresh });
        }
        return;
      }

      const nextSnapshot = JSON.stringify(payload.item);
      canonicalSelectedId = payload.item.id;
      syncRowSelection();

      const editingCurrent =
        opts.background &&
        detailItem !== null &&
        editRowKey !== null &&
        incomingKey === editRowKey &&
        isEditDirty();
      detailItem = payload.item;
      detailLoading = false;
      detailNotFound = false;
      detailError = null;

      if (
        opts.background &&
        nextSnapshot === lastDetailSnapshot &&
        nextSnapshot === renderedDetailSnapshot
      ) {
        if (
          editIdentityLost &&
          !editIdentityLostConfirmed &&
          editRowKey !== null &&
          incomingKey === editRowKey
        ) {
          editIdentityLost = false;
          syncDraftFromDetail(payload.item, false);
          syncEditControls();
        }
        return;
      }
      lastDetailSnapshot = nextSnapshot;
      syncDraftFromDetail(payload.item, !opts.background);
      if (editingCurrent) {
        // Keep the user's unsaved form inputs and cursor intact; surface conflict notice if disk changed.
        const focusedBeforeRefresh = doc.activeElement;
        syncEditControls();
        // A capability change can disable the focused Status or Save control.
        focusEditorFallback({ onlyIfDisabled: true, focusedBefore: focusedBeforeRefresh });
        return;
      }
      renderedDetailSnapshot = nextSnapshot;
      renderDetail();
    } catch (error) {
      if (destroyed || isAbortError(error) || !detailGuard.isCurrent(seq)) return;
      if (!opts.background) {
        detailLoading = false;
        detailError = "Could not reach the local War Room server.";
        renderDetail();
      }
    } finally {
      if (!opts.background && detailGuard.isCurrent(seq)) {
        foregroundDetailInFlight = false;
        detailLoading = false;
        if (pendingBackgroundDetailRefresh && !destroyed && selectedId === id && !selectedInvalid) {
          pendingBackgroundDetailRefresh = false;
          void loadDetail(backgroundDetailId() ?? id, { background: true });
        }
      }
    }
  }

  /**
   * @param {ApplicationsRouteUpdate} update
   * @param {boolean} [shellApproved]
   * @returns {boolean} false when the switch was refused and the shell must undo the navigation.
   */
  function applyRouteUpdate(update, shellApproved = false) {
    const prevId = selectedId;
    const switchKey = update.detailId ?? "__close__";
    const alreadyApproved = shellApproved || approvedDetailSwitch === switchKey;
    approvedDetailSwitch = null;
    if (!alreadyApproved && prevId !== null && update.detailId !== prevId && editSaving) {
      // The shell returns to the previous history entry, so Back and Forward
      // stay exactly as they were.
      announceEditStatus("A save is still in progress. Wait a moment before leaving.");
      return false;
    }
    if (
      !alreadyApproved &&
      prevId !== null &&
      update.detailId !== prevId &&
      isEditDirty() &&
      doc.defaultView !== null &&
      !doc.defaultView.confirm("You have unsaved changes. Discard them and leave this application?")
    ) {
      return false;
    }
    const prevCanonical = canonicalSelectedId;
    const prevInvalid = selectedInvalid;
    selectedId = update.detailId;
    selectedInvalid = update.invalidDetail;

    if (prevId === selectedId && prevInvalid === selectedInvalid) return true;

    canonicalSelectedId = null;
    syncRowSelection();

    if (selectedId === null) {
      detailGuard.cancel();
      foregroundDetailInFlight = false;
      pendingBackgroundDetailRefresh = false;
      pendingDetailFocus = false;
      clearEditState();
      detailItem = null;
      detailLoading = false;
      detailNotFound = false;
      detailError = null;
      lastDetailSnapshot = null;
      renderDetail();
      const focusTargetId = lastClosedId ?? prevCanonical ?? prevId;
      lastClosedId = null;
      if (focusTargetId !== null) {
        const escaped = escapeAttr(focusTargetId);
        const link = listPane.querySelector(`a[data-app-link="${escaped}"]`);
        if (link instanceof HTMLElement) {
          // preventScroll keeps the table's horizontal position when the list reappears.
          link.focus({ preventScroll: true });
          restoreTableScroll();
          return true;
        }
      }
      searchInput.focus({ preventScroll: true });
      restoreTableScroll();
      return true;
    }

    pendingDetailFocus = true;

    if (selectedInvalid) {
      detailGuard.cancel();
      foregroundDetailInFlight = false;
      pendingBackgroundDetailRefresh = false;
      detailItem = null;
      detailLoading = false;
      detailNotFound = true;
      detailError = null;
      lastDetailSnapshot = null;
      renderDetail();
      return true;
    }

    void loadDetail(selectedId, { background: false });
    return true;
  }

  // --- Event listeners ---
  function cancelSearchTimer() {
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
  }

  /** Applies the typed search to other filter changes and drops its pending debounce. */
  function applyPendingSearch() {
    cancelSearchTimer();
    filters = { ...filters, q: searchInput.value.trim() };
  }

  searchInput.addEventListener("input", () => {
    const nextQ = searchInput.value.trim();
    filters = { ...filters, q: nextQ };
    updateToolbarControls();
    cancelSearchTimer();
    // The trimmed text matches what is shown. Skip reloading only if no
    // different foreground request is in flight that could still commit.
    const desiredKey = buildApplicationsQueryString(filters, 0, DEFAULT_LIMIT);
    // The same query is already loading in the foreground; let it finish.
    if (foregroundListInFlight && foregroundRequestKey === desiredKey) return;
    if (nextQ === appliedFilters.q.trim() && listError === null) {
      const foregroundDiffers =
        foregroundListInFlight &&
        foregroundRequestKey !== null &&
        foregroundRequestKey !== desiredKey;
      const backgroundDiffers =
        backgroundListInFlight &&
        backgroundRequestKey !== null &&
        backgroundRequestKey !== desiredKey;
      if (!foregroundDiffers && !backgroundDiffers) return;
    }
    searchTimer = setTimeout(() => {
      searchTimer = null;
      void loadList({ background: false });
    }, debounceMs);
  });

  searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      cancelSearchTimer();
      filters = { ...filters, q: searchInput.value.trim() };
      void loadList({ background: false });
    }
  });

  ageSelect.addEventListener("change", () => {
    const val = ageSelect.value;
    if (val === "all" || val === "7d" || val === "30d") {
      applyPendingSearch();
      filters = { ...filters, age: val };
      updateToolbarControls();
      void loadList({ background: false });
    }
  });

  sortSelect.addEventListener("change", () => {
    const val = sortSelect.value;
    if (
      val === "date" ||
      val === "score" ||
      val === "company" ||
      val === "status" ||
      val === "num"
    ) {
      applyPendingSearch();
      filters = { ...filters, sort: val };
      updateToolbarControls();
      void loadList({ background: false });
    }
  });

  dirButton.addEventListener("click", () => {
    applyPendingSearch();
    filters = { ...filters, dir: filters.dir === "desc" ? "asc" : "desc" };
    updateToolbarControls();
    void loadList({ background: false });
  });

  clearButton.addEventListener("click", resetFilters);

  const onKeyDown = (/** @type {KeyboardEvent} */ event) => {
    if (event.key !== "Escape" || selectedId === null || event.defaultPrevented) return;
    const active = doc.activeElement;
    if (
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement ||
      active instanceof HTMLSelectElement
    ) {
      return;
    }
    event.preventDefault();
    closeDetail();
  };
  doc.addEventListener("keydown", onKeyDown);

  const mobileCardsQuery =
    doc.defaultView !== null && typeof doc.defaultView.matchMedia === "function"
      ? doc.defaultView.matchMedia("(max-width: 719px)")
      : null;
  const onMobileCardsChange = () => syncHeaderTabOrder();
  mobileCardsQuery?.addEventListener("change", onMobileCardsChange);

  // --- Initial mount ---
  updateToolbarControls();
  renderList();
  void loadStates();
  void loadPrepSummaries();
  void loadList({ background: false });

  if (selectedId !== null) {
    if (selectedInvalid) {
      detailNotFound = true;
      renderDetail();
    } else {
      void loadDetail(selectedId, { background: false });
    }
  }

  return {
    element: section,
    onRoute(update, approved = false) {
      return applyRouteUpdate(update, approved);
    },
    onRefresh() {
      if (destroyed) return;
      void loadPrepSummaries();
      void loadList({ background: true });
      if (selectedId !== null && !selectedInvalid) {
        void loadDetail(backgroundDetailId() ?? selectedId, { background: true });
      }
    },
    canLeave() {
      if (destroyed) return true;
      if (editSaving) {
        announceEditStatus("A save is still in progress. Wait a moment before leaving.");
        return false;
      }
      if (!isEditDirty() || doc.defaultView === null) return true;
      return doc.defaultView.confirm(
        "You have unsaved changes. Discard them and leave this application?",
      );
    },
    destroy() {
      destroyed = true;
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      listGuard.cancel();
      moreGuard.cancel();
      detailGuard.cancel();
      statesGuard.cancel();
      doc.removeEventListener("keydown", onKeyDown);
      mobileCardsQuery?.removeEventListener("change", onMobileCardsChange);
    },
  };
}
