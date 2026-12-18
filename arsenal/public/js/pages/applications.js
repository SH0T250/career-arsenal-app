// @ts-check

/**
 * The War Room Applications page and selected role detail panel.
 * Every element is built with the DOM API and textContent: zero HTML strings,
 * zero inline styles, strict CSP safe.
 */

import {
  AGE_OPTIONS,
  DEFAULT_LIMIT,
  SORT_OPTIONS,
  buildApplicationsQueryString,
  createDefaultFilters,
  createRequestGuard,
  formatSyncTimestamp,
  hasActiveFilters,
  isReportTruncated,
  parseReportBlocks,
  safeExternalUrl,
  scoreGrade,
  statusTone,
} from "../applications-model.js";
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
 * @property {(update: ApplicationsRouteUpdate) => void} onRoute
 * @property {() => void} onRefresh
 * @property {() => void} destroy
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
    value instanceof Error &&
    (value.name === "AbortError" || value.message.toLowerCase().includes("abort"))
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
 * Renders parsed report blocks into safe DOM nodes using textContent only.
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
      const heading = el(doc, block.level === 3 ? "h3" : "h4", "apps-report-heading", block.text);
      fragment.append(heading);
    } else if (block.kind === "paragraph") {
      fragment.append(el(doc, "p", "apps-report-paragraph", block.text));
    } else if (block.kind === "list") {
      const ul = el(doc, "ul", "apps-report-list");
      for (const item of block.items) {
        ul.append(el(doc, "li", "apps-report-list-item", item));
      }
      fragment.append(ul);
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
  let loadingMore = false;
  /** @type {string | null} */
  let listError = null;

  /** @type {string | null} */
  let selectedId = options.initialDetailId ?? null;
  let selectedInvalid = options.initialInvalidDetail ?? false;
  /** @type {string | null} */
  let lastClosedId = null;
  /** @type {ApplicationDetailItem | null} */
  let detailItem = null;
  let detailLoading = false;
  let detailNotFound = false;
  /** @type {string | null} */
  let detailError = null;

  let destroyed = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let searchTimer = null;

  const listGuard = createRequestGuard();
  const detailGuard = createRequestGuard();
  const statesGuard = createRequestGuard();

  // --- Root layout ---
  const section = el(doc, "section", "page page-applications");
  section.setAttribute("aria-labelledby", "applications-heading");
  section.setAttribute("data-testid", "applications-page");

  const header = el(doc, "header", "apps-header");
  const headerTitles = el(doc, "div", "apps-header-titles");
  headerTitles.append(el(doc, "p", "page-eyebrow", "Tracker"));
  const heading = el(doc, "h1", "page-heading apps-heading", "Applications");
  heading.id = "applications-heading";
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

  // --- Split workspace: list + detail panel ---
  const workspace = el(doc, "div", "apps-workspace");
  section.setAttribute("data-detail-open", selectedId !== null ? "true" : "false");
  workspace.setAttribute("data-detail-open", selectedId !== null ? "true" : "false");

  const listPane = el(doc, "div", "apps-list-pane");
  listPane.setAttribute("data-testid", "apps-list-pane");

  const detailPane = doc.createElement("aside");
  detailPane.className = "apps-detail-pane";
  detailPane.setAttribute("aria-label", "Application details");
  detailPane.setAttribute("data-testid", "apps-detail-panel");
  detailPane.hidden = selectedId === null;

  workspace.append(listPane, detailPane);
  section.append(header, chipsNav, toolbar, countBar, workspace);

  // --- Helpers ---
  /** @param {string | null} statusId */
  function isTerminalState(statusId) {
    if (!statusId) return false;
    return states.find((s) => s.id === statusId)?.terminal ?? false;
  }

  function updateToolbarControls() {
    ageSelect.value = filters.age;
    sortSelect.value = filters.sort;
    const isDesc = filters.dir === "desc";
    dirButton.textContent = isDesc ? "Desc" : "Asc";
    dirButton.setAttribute(
      "aria-label",
      isDesc
        ? "Sort direction descending, switch to ascending"
        : "Sort direction ascending, switch to descending",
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
  }

  function renderCount() {
    if (listLoading && items.length === 0) {
      countText.textContent = "Loading applications...";
      return;
    }
    if (listError !== null) {
      countText.textContent = "Could not load applications.";
      return;
    }
    if (!trackerFound) {
      countText.textContent = "No tracker file found.";
      return;
    }
    if (total === 0) {
      countText.textContent = "0 applications";
      return;
    }
    if (matched === total) {
      countText.textContent = `${total} ${total === 1 ? "application" : "applications"}`;
      return;
    }
    countText.textContent = `${matched} of ${total} applications`;
  }

  /** @param {string} id */
  function openDetail(id) {
    const targetHash = hashForApplication(id);
    if (doc.defaultView?.location.hash === targetHash) {
      applyRouteUpdate({ detailId: id, invalidDetail: false });
    } else {
      navigateHash(targetHash);
    }
  }

  function closeDetail() {
    lastClosedId = selectedId;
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
    filters = createDefaultFilters();
    searchInput.value = "";
    updateToolbarControls();
    renderStatusChips();
    void loadList({ background: false });
  }

  /**
   * @param {SortField} key
   * @param {SortDir} defaultDir
   */
  function toggleColumnSort(key, defaultDir) {
    if (filters.sort === key) {
      filters = { ...filters, dir: filters.dir === "desc" ? "asc" : "desc" };
    } else {
      filters = { ...filters, sort: key, dir: defaultDir };
    }
    updateToolbarControls();
    void loadList({ background: false });
  }

  function renderList() {
    renderHeaderMeta();
    renderCount();
    renderStatusChips();
    updateToolbarControls();

    if (listLoading && items.length === 0) {
      const loading = el(doc, "div", "apps-state-card");
      loading.setAttribute("data-testid", "apps-loading");
      loading.append(
        el(doc, "h2", "apps-state-title", "Loading applications"),
        el(doc, "p", "apps-state-text", "Reading the local index..."),
      );
      listPane.replaceChildren(loading);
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
      retry.addEventListener("click", () => {
        void loadList({ background: false });
      });
      errorCard.append(retry);
      listPane.replaceChildren(errorCard);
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
      clear.addEventListener("click", resetFilters);
      empty.append(clear);
      listPane.replaceChildren(empty);
      return;
    }

    const tableWrap = el(doc, "div", "apps-table-wrap");
    const table = el(doc, "table", "apps-table");
    table.setAttribute("data-testid", "apps-table");

    const thead = doc.createElement("thead");
    const headRow = doc.createElement("tr");

    // Columns: #, Company & Role, Status, Applied, Score, Report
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
      const isSelected = selectedId === item.id;
      tr.setAttribute("data-app-id", item.id);
      tr.setAttribute("data-selected", isSelected ? "true" : "false");

      tr.addEventListener("click", (event) => {
        const target = event.target;
        if (target instanceof Element && target.closest("a, button")) return;
        const selection = doc.defaultView?.getSelection()?.toString() ?? "";
        if (selection.length > 0) return;
        openDetail(item.id);
      });

      // # cell
      const numTd = el(doc, "td", "apps-cell apps-cell-num");
      numTd.setAttribute("data-label", "#");
      numTd.textContent = String(item.num);

      // Company & Role cell (contains primary anchor link for keyboard & native navigation)
      const mainTd = el(doc, "td", "apps-cell apps-cell-main");
      mainTd.setAttribute("data-label", "Role");
      const link = doc.createElement("a");
      link.className = "apps-row-link";
      link.href = hashForApplication(item.id);
      link.setAttribute("data-app-link", item.id);
      if (isSelected) link.setAttribute("aria-current", "true");
      link.append(
        el(doc, "span", "apps-company", item.company || "Unknown company"),
        el(doc, "span", "apps-role", item.role || "Untitled role"),
      );
      mainTd.append(link);
      if (item.location) {
        mainTd.append(el(doc, "span", "apps-location", item.location));
      }

      // Status cell
      const statusTd = el(doc, "td", "apps-cell apps-cell-status");
      statusTd.setAttribute("data-label", "Status");
      const pill = el(doc, "span", "apps-status-pill", item.statusLabel);
      pill.setAttribute("data-tone", statusTone(item.statusId, isTerminalState(item.statusId)));
      statusTd.append(pill);

      // Date cell
      const dateTd = el(doc, "td", "apps-cell apps-cell-date");
      dateTd.setAttribute("data-label", "Applied");
      const dateStr = item.appliedDate ?? item.date ?? "";
      dateTd.append(el(doc, "span", "apps-date-text", dateStr || "Not set"));
      if (item.appliedDateApprox && dateStr) {
        dateTd.append(el(doc, "span", "apps-approx-badge", "approx."));
      }

      // Score cell
      const scoreTd = el(doc, "td", "apps-cell apps-cell-score");
      scoreTd.setAttribute("data-label", "Score");
      const grade = scoreGrade(item.score, item.scoreText);
      const badge = el(doc, "span", "apps-score-badge", grade.label);
      badge.setAttribute("data-tier", grade.tier);
      scoreTd.append(badge);

      // Report cell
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
      moreBtn.disabled = loadingMore;
      moreBtn.textContent = loadingMore
        ? "Loading more..."
        : `Show more (${items.length} of ${matched})`;
      moreBtn.setAttribute("data-testid", "apps-show-more");
      moreBtn.addEventListener("click", () => {
        void loadMore();
      });
      moreWrap.append(moreBtn);
      nodes.push(moreWrap);
    }

    listPane.replaceChildren(...nodes);
  }

  function renderDetail() {
    const isOpen = selectedId !== null;
    section.setAttribute("data-detail-open", isOpen ? "true" : "false");
    workspace.setAttribute("data-detail-open", isOpen ? "true" : "false");
    detailPane.hidden = !isOpen;
    if (!isOpen) {
      detailPane.replaceChildren();
      return;
    }

    const panel = el(doc, "div", "apps-detail-card");

    const topBar = el(doc, "div", "apps-detail-topbar");
    const backBtn = doc.createElement("button");
    backBtn.type = "button";
    backBtn.className = "apps-detail-close";
    backBtn.textContent = "Back to list";
    backBtn.setAttribute("aria-label", "Close application details");
    backBtn.setAttribute("data-testid", "apps-detail-close");
    backBtn.addEventListener("click", closeDetail);
    topBar.append(backBtn);
    panel.append(topBar);

    if (detailNotFound || selectedInvalid) {
      const state = el(doc, "div", "apps-detail-state");
      state.setAttribute("data-testid", "apps-detail-not-found");
      state.append(
        el(doc, "h2", "apps-detail-title", "Application not found"),
        el(
          doc,
          "p",
          "apps-state-text",
          `No application matches "${selectedId ?? ""}". It may have been removed or renumbered.`,
        ),
      );
      panel.append(state);
      detailPane.replaceChildren(panel);
      return;
    }

    if (detailLoading && detailItem === null) {
      const state = el(doc, "div", "apps-detail-state");
      state.setAttribute("data-testid", "apps-detail-loading");
      state.append(
        el(doc, "h2", "apps-detail-title", "Loading application"),
        el(doc, "p", "apps-state-text", "Fetching role details..."),
      );
      panel.append(state);
      detailPane.replaceChildren(panel);
      return;
    }

    if (detailError !== null) {
      const state = el(doc, "div", "apps-detail-state");
      state.setAttribute("data-testid", "apps-detail-error");
      state.append(
        el(doc, "h2", "apps-detail-title", "Unable to load details"),
        el(doc, "p", "apps-state-text", detailError),
      );
      const retry = doc.createElement("button");
      retry.type = "button";
      retry.className = "apps-action-button";
      retry.textContent = "Retry";
      retry.addEventListener("click", () => {
        if (selectedId !== null) void loadDetail(selectedId, { background: false });
      });
      state.append(retry);
      panel.append(state);
      detailPane.replaceChildren(panel);
      return;
    }

    if (detailItem === null) {
      detailPane.replaceChildren(panel);
      return;
    }

    const item = detailItem;

    // Header summary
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

    head.append(
      idRow,
      el(doc, "h2", "apps-detail-title", item.company || "Unknown company"),
      el(doc, "p", "apps-detail-role", item.role || "Untitled role"),
    );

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

    // Metadata grid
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

    // Notes
    const notesSection = el(doc, "section", "apps-detail-section");
    notesSection.append(el(doc, "h3", "apps-section-heading", "Notes"));
    notesSection.append(el(doc, "p", "apps-notes-text", item.notes.trim() || "No notes recorded."));
    panel.append(notesSection);

    // Status history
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

    // Linked report
    const reportSection = el(doc, "section", "apps-detail-section");
    reportSection.append(el(doc, "h3", "apps-section-heading", "Evaluation report"));
    if (item.report && item.report.available && item.report.text) {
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
      if (payload && payload.ok === true && Array.isArray(payload.states)) {
        states = payload.states;
        renderStatusChips();
      }
    } catch (error) {
      if (isAbortError(error)) return;
    }
  }

  /** @param {{ background: boolean }} opts */
  async function loadList(opts) {
    const { seq, signal } = listGuard.next();
    const limit = opts.background
      ? Math.min(200, Math.max(DEFAULT_LIMIT, items.length))
      : DEFAULT_LIMIT;
    if (!opts.background) {
      listLoading = true;
      listError = null;
      if (items.length === 0) renderList();
    }

    const qs = buildApplicationsQueryString(filters, 0, limit);
    try {
      const response = await fetchFn(`/api/applications?${qs}`, {
        signal,
        headers: { Accept: "application/json" },
      });
      if (destroyed || !listGuard.isCurrent(seq)) return;
      if (!response.ok) {
        if (!opts.background) {
          listLoading = false;
          listError = "The local server could not return your applications.";
          renderList();
        }
        return;
      }
      /** @type {ApplicationsListResponse} */
      const payload = await response.json();
      if (destroyed || !listGuard.isCurrent(seq)) return;
      trackerFound = payload.trackerFound;
      syncedAt = payload.syncedAt;
      issues = payload.issues;
      total = payload.total;
      matched = payload.matched;
      summary = payload.summary;
      if (Array.isArray(payload.states) && payload.states.length > 0) {
        states = payload.states;
      }
      items = payload.items;
      listLoading = false;
      listError = null;
      renderList();
    } catch (error) {
      if (destroyed || isAbortError(error) || !listGuard.isCurrent(seq)) return;
      if (!opts.background) {
        listLoading = false;
        listError = "Could not reach the local War Room server.";
        renderList();
      }
    }
  }

  async function loadMore() {
    if (loadingMore || items.length >= matched) return;
    const { seq, signal } = listGuard.next();
    loadingMore = true;
    renderList();

    const qs = buildApplicationsQueryString(filters, items.length, DEFAULT_LIMIT);
    try {
      const response = await fetchFn(`/api/applications?${qs}`, {
        signal,
        headers: { Accept: "application/json" },
      });
      if (destroyed || !listGuard.isCurrent(seq)) return;
      if (!response.ok) {
        loadingMore = false;
        renderList();
        return;
      }
      /** @type {ApplicationsListResponse} */
      const payload = await response.json();
      if (destroyed || !listGuard.isCurrent(seq)) return;
      const seen = new Set(items.map((item) => item.id));
      for (const next of payload.items) {
        if (!seen.has(next.id)) items.push(next);
      }
      matched = payload.matched;
      total = payload.total;
      summary = payload.summary;
      loadingMore = false;
      renderList();
    } catch (error) {
      if (destroyed || isAbortError(error) || !listGuard.isCurrent(seq)) return;
      loadingMore = false;
      renderList();
    }
  }

  /**
   * @param {string} id
   * @param {{ background: boolean }} opts
   */
  async function loadDetail(id, opts) {
    const { seq, signal } = detailGuard.next();
    if (!opts.background) {
      detailLoading = true;
      detailNotFound = false;
      detailError = null;
      detailItem = null;
      renderDetail();
    }

    const params = new URLSearchParams({ id });
    try {
      const response = await fetchFn(`/api/applications/detail?${params.toString()}`, {
        signal,
        headers: { Accept: "application/json" },
      });
      if (destroyed || !detailGuard.isCurrent(seq)) return;
      if (response.status === 404 || response.status === 400) {
        detailLoading = false;
        detailNotFound = true;
        detailError = null;
        detailItem = null;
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
      /** @type {ApplicationDetailResponse} */
      const payload = await response.json();
      if (destroyed || !detailGuard.isCurrent(seq)) return;
      detailItem = payload.item;
      detailLoading = false;
      detailNotFound = false;
      detailError = null;
      renderDetail();
    } catch (error) {
      if (destroyed || isAbortError(error) || !detailGuard.isCurrent(seq)) return;
      if (!opts.background) {
        detailLoading = false;
        detailError = "Could not reach the local War Room server.";
        renderDetail();
      }
    }
  }

  /** @param {ApplicationsRouteUpdate} update */
  function applyRouteUpdate(update) {
    const prevId = selectedId;
    const prevInvalid = selectedInvalid;
    selectedId = update.detailId;
    selectedInvalid = update.invalidDetail;

    if (prevId === selectedId && prevInvalid === selectedInvalid) return;

    // Update row selection highlight without rebuilding the whole list if already loaded.
    for (const row of listPane.querySelectorAll("tr[data-app-id]")) {
      const rowId = row.getAttribute("data-app-id");
      const isSelected = selectedId !== null && rowId === selectedId;
      row.setAttribute("data-selected", isSelected ? "true" : "false");
      const link = row.querySelector("a[data-app-link]");
      if (link) {
        if (isSelected) link.setAttribute("aria-current", "true");
        else link.removeAttribute("aria-current");
      }
    }

    if (selectedId === null) {
      detailGuard.cancel();
      detailItem = null;
      detailLoading = false;
      detailNotFound = false;
      detailError = null;
      renderDetail();
      const focusTargetId = lastClosedId ?? prevId;
      lastClosedId = null;
      if (focusTargetId !== null) {
        const link = listPane.querySelector(`a[data-app-link="${CSS.escape(focusTargetId)}"]`);
        if (link instanceof HTMLElement) link.focus();
      }
      return;
    }

    if (selectedInvalid) {
      detailGuard.cancel();
      detailItem = null;
      detailLoading = false;
      detailNotFound = true;
      detailError = null;
      renderDetail();
      return;
    }

    void loadDetail(selectedId, { background: false });
  }

  // --- Event listeners ---
  searchInput.addEventListener("input", () => {
    const nextQ = searchInput.value;
    filters = { ...filters, q: nextQ };
    updateToolbarControls();
    if (searchTimer !== null) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      void loadList({ background: false });
    }, debounceMs);
  });

  searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      void loadList({ background: false });
    }
  });

  ageSelect.addEventListener("change", () => {
    const val = ageSelect.value;
    if (val === "all" || val === "7d" || val === "30d") {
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
      filters = { ...filters, sort: val };
      updateToolbarControls();
      void loadList({ background: false });
    }
  });

  dirButton.addEventListener("click", () => {
    filters = { ...filters, dir: filters.dir === "desc" ? "asc" : "desc" };
    updateToolbarControls();
    void loadList({ background: false });
  });

  clearButton.addEventListener("click", resetFilters);

  const onKeyDown = (/** @type {KeyboardEvent} */ event) => {
    if (event.key === "Escape" && selectedId !== null) {
      const active = doc.activeElement;
      if (active instanceof Node && detailPane.contains(active)) {
        event.preventDefault();
        closeDetail();
      }
    }
  };
  doc.addEventListener("keydown", onKeyDown);

  // --- Initial mount ---
  updateToolbarControls();
  renderList();
  void loadStates();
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
    onRoute(update) {
      applyRouteUpdate(update);
    },
    onRefresh() {
      if (destroyed) return;
      void loadList({ background: true });
      if (selectedId !== null && !selectedInvalid) {
        void loadDetail(selectedId, { background: true });
      }
    },
    destroy() {
      destroyed = true;
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      listGuard.cancel();
      detailGuard.cancel();
      statesGuard.cancel();
      doc.removeEventListener("keydown", onKeyDown);
    },
  };
}
