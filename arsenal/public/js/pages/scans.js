// @ts-check

/**
 * Scans and Source Health page (#scans).
 * Pure DOM API and textContent only (no HTML string injection or inline styling).
 */

import {
  BOARD_FILTERS,
  isValidScansResponse,
  JOB_BOARDS_PAGE_SIZE,
  plural,
  SOURCE_HEALTH_FILTERS,
  SOURCE_HEALTH_PAGE_SIZE,
  boardStatusInfo,
  countJobBoards,
  filterJobBoards,
  filterSourceHealth,
  formatInt,
  formatProviderLabel,
  formatRelativeAge,
  formatRunStatus,
  formatShortDate,
  formatShortDateTime,
  safeExternalUrl,
  scanFreshness,
  sourceStateInfo,
} from "../scans-model.js";

/** @typedef {import("../scans-model.js").ScansPayload} ScansPayload */
/** @typedef {import("../scans-model.js").SourceHealthFilterId} SourceHealthFilterId */
/** @typedef {import("../scans-model.js").BoardFilterId} BoardFilterId */
/** @typedef {import("../scans-model.js").ChipTone} ChipTone */

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {Document} doc
 * @param {K} tag
 * @param {string} [className]
 * @param {string} [text]
 * @returns {HTMLElementTagNameMap[K]}
 */
function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * @param {Document} doc
 * @param {string} text
 * @param {ChipTone} tone
 * @returns {HTMLSpanElement}
 */
function makeChip(doc, text, tone) {
  return el(doc, "span", `sc-chip sc-chip-${tone}`, text);
}

/**
 * @param {Document} doc
 * @param {string} value
 * @param {string} label
 * @param {string} sub
 * @param {"default" | "ok" | "warn" | "accent"} [tone]
 * @returns {HTMLElement}
 */
function makeKpiCard(doc, value, label, sub, tone = "default") {
  const card = el(doc, "article", `sc-kpi sc-kpi-${tone}`);
  card.append(
    el(doc, "p", "sc-kpi-value", value),
    el(doc, "p", "sc-kpi-label", label),
    el(doc, "p", "sc-kpi-sub", sub),
  );
  return card;
}

/**
 * Mount the Scans and Source Health page.
 * @param {Document} doc
 * @returns {{ element: HTMLElement, onRefresh: () => void, destroy: () => void }}
 */
export function mountScans(doc) {
  let destroyed = false;
  let requestSeq = 0;

  /** @type {ScansPayload | null} */
  let data = null;
  /** @type {string} */
  let loadError = "";
  /** @type {SourceHealthFilterId} */
  let shFilter = "problems";
  let shQuery = "";
  let shLimit = SOURCE_HEALTH_PAGE_SIZE;

  /** @type {BoardFilterId} */
  let boardFilter = "on";
  let boardQuery = "";
  let boardLimit = JOB_BOARDS_PAGE_SIZE;

  const page = el(doc, "section", "sc-page");
  page.setAttribute("aria-labelledby", "sc-title");

  // Header
  const header = el(doc, "header", "sc-page-h");
  const title = el(doc, "h1", "", "Scans");
  title.id = "sc-title";
  const subtitle = el(
    doc,
    "p",
    "sc-page-sub",
    "Runs daily: scan job boards, sort new postings, and back up workspace files.",
  );
  header.append(title, subtitle);

  // Error banner
  const errorBanner = el(doc, "p", "sc-error-banner");
  errorBanner.setAttribute("role", "alert");
  errorBanner.hidden = true;

  // Loading state
  const loadingNotice = el(doc, "p", "sc-loading", "Loading scan status...");

  // Main body container
  const bodyHost = el(doc, "div", "sc-body");
  bodyHost.hidden = true;

  // KPI strip
  const kpiHost = el(doc, "div", "sc-kpis");

  // Panel 1: Recent Runs
  const runsPanel = el(doc, "section", "sc-panel");
  runsPanel.setAttribute("aria-labelledby", "sc-runs-title");
  const runsHead = el(doc, "div", "sc-panel-h");
  const runsTitle = el(doc, "h2", "", "Recent Runs");
  runsTitle.id = "sc-runs-title";
  runsHead.append(runsTitle);
  const runsWrap = el(doc, "div", "sc-table-wrap");
  const runsTable = el(doc, "table", "sc-table");
  const runsThead = doc.createElement("thead");
  const runsHeadRow = doc.createElement("tr");
  for (const col of [
    "Run",
    "Boards",
    "Found",
    "Off-Title",
    "Off-Location",
    "Duplicates",
    "New",
    "Errors",
  ]) {
    runsHeadRow.append(el(doc, "th", "", col));
  }
  runsThead.append(runsHeadRow);
  const runsTbody = doc.createElement("tbody");
  runsTable.append(runsThead, runsTbody);
  runsWrap.append(runsTable);
  runsPanel.append(runsHead, runsWrap);

  // Panel 2: Source Health
  const shPanel = el(doc, "section", "sc-panel");
  shPanel.setAttribute("aria-labelledby", "sc-sh-title");
  const shHead = el(doc, "div", "sc-panel-h");
  const shHeadCopy = el(doc, "div", "sc-panel-copy");
  const shTitle = el(doc, "h2");
  shTitle.id = "sc-sh-title";
  const shTitleText = doc.createTextNode("Source Health ");
  const shCountBadge = el(doc, "span", "sc-count", "0");
  shTitle.append(shTitleText, shCountBadge);
  const shSub = el(
    doc,
    "p",
    "",
    "Each job board: whether it is answering, when it last read in full, and what went wrong.",
  );
  shHeadCopy.append(shTitle, shSub);
  shHead.append(shHeadCopy);

  const shToolbar = el(doc, "div", "sc-toolbar");
  const shFilterGroup = el(doc, "div", "sc-filter-chips");
  shFilterGroup.setAttribute("role", "group");
  shFilterGroup.setAttribute("aria-label", "Filter source health");
  /** @type {Map<SourceHealthFilterId, { btn: HTMLButtonElement, countEl: HTMLSpanElement }>} */
  const shFilterButtons = new Map();
  for (const [id, label] of SOURCE_HEALTH_FILTERS) {
    const btn = el(doc, "button", "sc-fchip");
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(shFilter === id));
    const countEl = el(doc, "span", "", "0");
    btn.append(doc.createTextNode(`${label} `), countEl);
    btn.addEventListener("click", () => {
      shFilter = id;
      shLimit = SOURCE_HEALTH_PAGE_SIZE;
      renderSourceHealthPanel();
    });
    shFilterButtons.set(id, { btn, countEl });
    shFilterGroup.append(btn);
  }
  const shSearch = doc.createElement("input");
  shSearch.type = "search";
  shSearch.className = "sc-search";
  shSearch.placeholder = "Filter sources";
  shSearch.setAttribute("aria-label", "Filter sources");
  shSearch.addEventListener("input", () => {
    shQuery = shSearch.value;
    shLimit = SOURCE_HEALTH_PAGE_SIZE;
    renderSourceHealthPanel();
  });
  shToolbar.append(shFilterGroup, shSearch);

  const shWrap = el(doc, "div", "sc-table-wrap");
  const shTable = el(doc, "table", "sc-table sc-table-sh");
  const shThead = doc.createElement("thead");
  const shHeadRow = doc.createElement("tr");
  for (const col of ["Source", "Status", "Last Good Scan", "Last Error", "Down Since"]) {
    shHeadRow.append(el(doc, "th", "", col));
  }
  shThead.append(shHeadRow);
  const shTbody = doc.createElement("tbody");
  shTable.append(shThead, shTbody);
  shWrap.append(shTable);

  const shMoreBtn = el(doc, "button", "sc-more-btn");
  shMoreBtn.type = "button";
  shMoreBtn.hidden = true;
  shMoreBtn.addEventListener("click", () => {
    shLimit += SOURCE_HEALTH_PAGE_SIZE;
    renderSourceHealthPanel();
  });

  const shNotesList = el(doc, "ul", "sc-notes");
  shNotesList.hidden = true;

  shPanel.append(shHead, shToolbar, shWrap, shMoreBtn, shNotesList);

  // Panel 3: Job Boards
  const boardsPanel = el(doc, "section", "sc-panel");
  boardsPanel.setAttribute("aria-labelledby", "sc-boards-title");
  const boardsHead = el(doc, "div", "sc-panel-h");
  const boardsHeadCopy = el(doc, "div", "sc-panel-copy");
  const boardsTitle = el(doc, "h2");
  boardsTitle.id = "sc-boards-title";
  const boardsCountBadge = el(doc, "span", "sc-count", "0");
  boardsTitle.append(doc.createTextNode("Job Boards "), boardsCountBadge);
  const boardsSub = el(
    doc,
    "p",
    "",
    "Every company career site and job board in your Portals file, with what the last scan got from it.",
  );
  boardsHeadCopy.append(boardsTitle, boardsSub);
  boardsHead.append(boardsHeadCopy);

  const boardsToolbar = el(doc, "div", "sc-toolbar");
  const boardsFilterGroup = el(doc, "div", "sc-filter-chips");
  boardsFilterGroup.setAttribute("role", "group");
  boardsFilterGroup.setAttribute("aria-label", "Filter job boards");
  /** @type {Map<BoardFilterId, { btn: HTMLButtonElement, countEl: HTMLSpanElement }>} */
  const boardFilterButtons = new Map();
  for (const [id, label] of BOARD_FILTERS) {
    const btn = el(doc, "button", "sc-fchip");
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(boardFilter === id));
    const countEl = el(doc, "span", "", "0");
    btn.append(doc.createTextNode(`${label} `), countEl);
    btn.addEventListener("click", () => {
      boardFilter = id;
      boardLimit = JOB_BOARDS_PAGE_SIZE;
      renderBoardsPanel();
    });
    boardFilterButtons.set(id, { btn, countEl });
    boardsFilterGroup.append(btn);
  }
  const boardsSearch = doc.createElement("input");
  boardsSearch.type = "search";
  boardsSearch.className = "sc-search";
  boardsSearch.placeholder = "Filter boards";
  boardsSearch.setAttribute("aria-label", "Filter boards");
  boardsSearch.addEventListener("input", () => {
    boardQuery = boardsSearch.value;
    boardLimit = JOB_BOARDS_PAGE_SIZE;
    renderBoardsPanel();
  });
  boardsToolbar.append(boardsFilterGroup, boardsSearch);

  const boardsWrap = el(doc, "div", "sc-table-wrap");
  const boardsTable = el(doc, "table", "sc-table sc-table-boards");
  const boardsThead = doc.createElement("thead");
  const boardsHeadRow = doc.createElement("tr");
  for (const col of ["Name", "Type", "Last Scan", "What to Do", "Checked"]) {
    boardsHeadRow.append(el(doc, "th", "", col));
  }
  boardsThead.append(boardsHeadRow);
  const boardsTbody = doc.createElement("tbody");
  boardsTable.append(boardsThead, boardsTbody);
  boardsWrap.append(boardsTable);

  const boardsMoreBtn = el(doc, "button", "sc-more-btn");
  boardsMoreBtn.type = "button";
  boardsMoreBtn.hidden = true;
  boardsMoreBtn.addEventListener("click", () => {
    boardLimit += JOB_BOARDS_PAGE_SIZE;
    renderBoardsPanel();
  });

  boardsPanel.append(boardsHead, boardsToolbar, boardsWrap, boardsMoreBtn);

  // Bottom 2-col row: Latest Scan Log + AI Sort of Job Leads
  const twoCol = el(doc, "div", "sc-two-col");

  const logPanel = el(doc, "section", "sc-panel");
  logPanel.setAttribute("aria-labelledby", "sc-log-title");
  const logHead = el(doc, "div", "sc-panel-h");
  const logHeadCopy = el(doc, "div", "sc-panel-copy");
  const logTitle = el(doc, "h2", "", "Latest Scan Log");
  logTitle.id = "sc-log-title";
  logHeadCopy.append(logTitle, el(doc, "p", "", "Most recent lines from the scheduled scan log."));
  logHead.append(logHeadCopy);
  const logPre = el(doc, "pre", "sc-log", "No log lines yet.");
  logPanel.append(logHead, logPre);

  const sortPanel = el(doc, "section", "sc-panel");
  sortPanel.setAttribute("aria-labelledby", "sc-sort-title");
  const sortHead = el(doc, "div", "sc-panel-h");
  const sortHeadCopy = el(doc, "div", "sc-panel-copy");
  const sortTitle = el(doc, "h2", "", "AI Sort of Job Leads");
  sortTitle.id = "sc-sort-title";
  sortHeadCopy.append(sortTitle, el(doc, "p", "", "Active job postings grouped by AI sort lane."));
  sortHead.append(sortHeadCopy);
  const sortDl = el(doc, "dl", "sc-kv");
  sortPanel.append(sortHead, sortDl);

  twoCol.append(logPanel, sortPanel);

  bodyHost.append(kpiHost, runsPanel, shPanel, boardsPanel, twoCol);
  page.append(header, errorBanner, loadingNotice, bodyHost);

  function renderError() {
    if (!loadError) {
      errorBanner.hidden = true;
      errorBanner.textContent = "";
      return;
    }
    errorBanner.hidden = false;
    errorBanner.textContent = data
      ? `Error: ${loadError} Showing the last loaded data.`
      : `Error: ${loadError}`;
  }

  function renderHeaderAndKpis() {
    if (!data) return;
    const sched = data.schedule;
    subtitle.textContent = sched
      ? `Runs daily at ${sched}: scan job boards, sort new postings, and back up workspace files.`
      : "Runs daily: scan job boards, sort new postings, and back up workspace files.";

    const runs = data.runs;
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    const freshness = scanFreshness(runs);
    const scannedBoards = data.boards.filter((b) => b.state === "ok" || b.state === "bad");
    const badBoards = scannedBoards.filter((b) => b.state === "bad");
    const okBoards = scannedBoards.length - badBoards.length;

    const lastScanTone =
      freshness.state === "stale" || freshness.state === "failed"
        ? "warn"
        : freshness.state === "fresh"
          ? "ok"
          : "default";
    const stalePrefix = freshness.state === "stale" ? "Stale, " : "";
    const lastScanSub = last
      ? `${stalePrefix}${formatRunStatus(last.status)}, ${formatShortDateTime(last.timestamp)}`
      : "No runs logged";

    const answeringTone =
      scannedBoards.length === 0 ? "default" : badBoards.length > 0 ? "warn" : "ok";
    const answeringSub =
      scannedBoards.length === 0
        ? "No boards scanned yet"
        : badBoards.length > 0
          ? `${formatInt(badBoards.length)} ${plural(badBoards.length, "needs", "need")} attention`
          : "All answered";

    kpiHost.replaceChildren(
      makeKpiCard(
        doc,
        last ? formatRelativeAge(last.timestamp) : "None",
        "Last Scan",
        lastScanSub,
        lastScanTone,
      ),
      makeKpiCard(
        doc,
        formatInt(last ? last.newAdded : 0),
        "New Postings",
        last ? "Added by the last scan" : "No runs logged",
        last ? "accent" : "default",
      ),
      makeKpiCard(
        doc,
        formatInt(last ? last.found : 0),
        "Postings Checked",
        last
          ? `${formatInt(last.boards)} ${plural(last.boards, "board", "boards")}, ${formatInt(last.companies)} ${plural(last.companies, "company", "companies")}`
          : "No runs logged",
      ),
      makeKpiCard(
        doc,
        `${formatInt(okBoards)}/${formatInt(scannedBoards.length)}`,
        "Boards Answering",
        answeringSub,
        answeringTone,
      ),
    );
  }

  function renderRunsPanel() {
    if (!data) return;
    const recent = data.runs.slice(-14).reverse();
    if (recent.length === 0) {
      const tr = doc.createElement("tr");
      const td = el(doc, "td", "sc-empty", "No scan runs logged yet.");
      td.colSpan = 8;
      tr.append(td);
      runsTbody.replaceChildren(tr);
      return;
    }

    const frag = doc.createDocumentFragment();
    for (const run of recent) {
      const tr = doc.createElement("tr");
      tr.append(
        el(doc, "td", "sc-nowrap", formatShortDateTime(run.timestamp)),
        el(doc, "td", "sc-num", formatInt(run.boards)),
        el(doc, "td", "sc-num", formatInt(run.found)),
        el(doc, "td", "sc-num", formatInt(run.filteredTitle)),
        el(doc, "td", "sc-num", formatInt(run.filteredLocation)),
        el(doc, "td", "sc-num", formatInt(run.dupes)),
      );
      const newTd = el(doc, "td", "sc-num");
      newTd.append(el(doc, "strong", "", formatInt(run.newAdded)));
      tr.append(newTd);

      const errTd = el(doc, "td", "sc-num");
      if (run.errors > 0) {
        errTd.append(makeChip(doc, formatInt(run.errors), "warn"));
      } else {
        errTd.textContent = "0";
      }
      tr.append(errTd);
      frag.append(tr);
    }
    runsTbody.replaceChildren(frag);
  }

  function renderSourceHealthPanel() {
    if (!data) return;
    const health = data.sourceHealth;
    if (!health) {
      shCountBadge.textContent = "0";
      shSub.textContent =
        "Each job board: whether it is answering, when it last read in full, and what went wrong.";
      shToolbar.hidden = true;
      shMoreBtn.hidden = true;
      shNotesList.hidden = true;
      shNotesList.replaceChildren();

      const tr = doc.createElement("tr");
      const td = el(
        doc,
        "td",
        "sc-empty",
        "No source health data yet. The daily scan writes the portal health ledger.",
      );
      td.colSpan = 5;
      tr.append(td);
      shTbody.replaceChildren(tr);
      return;
    }

    shToolbar.hidden = false;
    const c = health.counts;
    const when = health.asOf ? formatShortDateTime(health.asOf) : "never";
    shSub.textContent =
      c.total === 0
        ? "No monitored boards in the ledger yet. Notes below were loaded from your workspace."
        : `${formatInt(c.ok)} of ${formatInt(c.total)} ${plural(c.total, "board", "boards")} answering in full as of ${when}: ${formatInt(c.failing)} failing, ${formatInt(c.partial)} partly read. Built from the scan ledger and scan log.`;

    const filterCounts = {
      problems: c.failing + c.partial,
      failing: c.failing,
      partial: c.partial,
      all: c.total,
    };

    for (const [id, refs] of shFilterButtons) {
      refs.btn.setAttribute("aria-pressed", String(shFilter === id));
      refs.countEl.textContent = formatInt(filterCounts[id]);
    }

    const list = filterSourceHealth(health.boards, shFilter, shQuery);
    shCountBadge.textContent = formatInt(list.length);

    if (list.length === 0) {
      const tr = doc.createElement("tr");
      const emptyMsg =
        shQuery.trim().length > 0
          ? "No sources match your filter."
          : c.total === 0
            ? "No monitored boards in the ledger yet."
            : shFilter === "problems"
              ? "Nothing here. Every board answered in full."
              : "No sources in this view.";
      const td = el(doc, "td", "sc-empty", emptyMsg);
      td.colSpan = 5;
      tr.append(td);
      shTbody.replaceChildren(tr);
    } else {
      const rowFrag = doc.createDocumentFragment();
      for (const board of list.slice(0, shLimit)) {
        const tr = doc.createElement("tr");
        const stateInfo = sourceStateInfo(board.state, board.ledgerStatus);

        const nameTd = el(doc, "td", "sc-co", board.name);
        const statusTd = el(doc, "td");
        statusTd.append(makeChip(doc, stateInfo.label, stateInfo.tone));

        const goodText = board.lastGood
          ? `${board.lastGoodApprox ? "About " : ""}${formatShortDate(board.lastGood)}`
          : "None in ledger";
        const goodTd = el(doc, "td", "sc-nowrap", goodText);

        const errTd = el(doc, "td", "sc-todo");
        if (board.state === "ok") {
          errTd.textContent = "-";
        } else {
          errTd.append(doc.createTextNode(board.lastError || "No detail logged"));
          if (board.basis === "note") {
            const noteMeta = el(doc, "small", "sc-note-tag", "From a note, not the ledger");
            if (board.source) noteMeta.title = board.source;
            errTd.append(noteMeta);
          }
        }

        let sinceText = "-";
        if (board.since) {
          const prefix = board.sinceFloor ? "At least " : "";
          const suffix =
            board.runsInARow >= 1 && board.basis !== "note"
              ? ` (${formatInt(board.runsInARow)} ${plural(board.runsInARow, "scan", "scans")})`
              : "";
          sinceText = `${prefix}${formatShortDate(board.since)}${suffix}`;
        }
        const sinceTd = el(doc, "td", "sc-nowrap", sinceText);

        tr.append(nameTd, statusTd, goodTd, errTd, sinceTd);
        rowFrag.append(tr);
      }
      shTbody.replaceChildren(rowFrag);
    }

    const remaining = list.length - shLimit;
    if (remaining > 0) {
      shMoreBtn.hidden = false;
      shMoreBtn.textContent = `Show ${formatInt(Math.min(SOURCE_HEALTH_PAGE_SIZE, remaining))} more of ${formatInt(remaining)}`;
    } else {
      shMoreBtn.hidden = true;
    }

    if (health.notes.length > 0) {
      const notesFrag = doc.createDocumentFragment();
      for (const note of health.notes) {
        const li = doc.createElement("li");
        li.append(doc.createTextNode(note.text));
        if (note.source) {
          li.append(doc.createTextNode(" "), el(doc, "small", "", note.source));
        }
        notesFrag.append(li);
      }
      shNotesList.replaceChildren(notesFrag);
      shNotesList.hidden = false;
    } else {
      shNotesList.hidden = true;
      shNotesList.replaceChildren();
    }
  }

  function renderBoardsPanel() {
    if (!data) return;
    const allBoards = data.boards;
    boardsToolbar.hidden = allBoards.length === 0;
    const counts = countJobBoards(allBoards);

    for (const [id, refs] of boardFilterButtons) {
      refs.btn.setAttribute("aria-pressed", String(boardFilter === id));
      refs.countEl.textContent = formatInt(counts[id]);
    }

    const list = filterJobBoards(allBoards, boardFilter, boardQuery);
    boardsCountBadge.textContent = formatInt(list.length);

    if (list.length === 0) {
      const tr = doc.createElement("tr");
      const emptyMsg =
        allBoards.length === 0
          ? "No job boards configured in your Portals file yet."
          : "No boards match your filter.";
      const td = el(doc, "td", "sc-empty", emptyMsg);
      td.colSpan = 5;
      tr.append(td);
      boardsTbody.replaceChildren(tr);
    } else {
      const rowFrag = doc.createDocumentFragment();
      for (const board of list.slice(0, boardLimit)) {
        const tr = doc.createElement("tr");
        const statusInfo = boardStatusInfo(board);

        const nameTd = el(doc, "td", "sc-co");
        if (board.notes || board.url) {
          nameTd.title = board.notes || board.url;
        }
        const safeHref = safeExternalUrl(board.url);
        if (safeHref) {
          const link = el(doc, "a", "sc-link", board.name);
          link.href = safeHref;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          nameTd.append(link);
        } else {
          nameTd.textContent = board.name;
        }

        const typeTd = el(doc, "td", "sc-nowrap");
        typeTd.append(doc.createTextNode(board.kind === "board" ? "Job Board" : "Company"));
        const providerLabel = formatProviderLabel(board.provider);
        if (providerLabel) {
          typeTd.append(doc.createTextNode(" "), el(doc, "small", "sc-provider", providerLabel));
        }

        const scanTd = el(doc, "td");
        scanTd.append(makeChip(doc, statusInfo.label, statusInfo.tone));

        const todoTd = el(doc, "td", "sc-todo", statusInfo.todo || "-");
        const checkedTd = el(
          doc,
          "td",
          "sc-nowrap",
          board.checkedAt ? formatShortDate(board.checkedAt) : "-",
        );

        tr.append(nameTd, typeTd, scanTd, todoTd, checkedTd);
        rowFrag.append(tr);
      }
      boardsTbody.replaceChildren(rowFrag);
    }

    const remaining = list.length - boardLimit;
    if (remaining > 0) {
      boardsMoreBtn.hidden = false;
      boardsMoreBtn.textContent = `Show ${formatInt(Math.min(JOB_BOARDS_PAGE_SIZE, remaining))} more of ${formatInt(remaining)}`;
    } else {
      boardsMoreBtn.hidden = true;
    }
  }

  function renderLogAndSortPanels() {
    if (!data) return;
    logPre.textContent = data.scanLog.length > 0 ? data.scanLog.join("\n") : "No log lines yet.";

    const sort = data.aiSort;
    const rows = [
      ["Career Track", formatInt(sort.careerTrack)],
      ["Off-Target", formatInt(sort.offTarget)],
      ["Not Sorted", formatInt(sort.unsorted)],
    ];
    const frag = doc.createDocumentFragment();
    for (const [label, value] of rows) {
      const pair = el(doc, "div", "sc-kv-row");
      pair.append(el(doc, "dt", "", label), el(doc, "dd", "", value));
      frag.append(pair);
    }
    sortDl.replaceChildren(frag);
  }

  function renderAll() {
    renderError();
    if (!data) return;
    loadingNotice.hidden = true;
    bodyHost.hidden = false;
    renderHeaderAndKpis();
    renderRunsPanel();
    renderSourceHealthPanel();
    renderBoardsPanel();
    renderLogAndSortPanels();
  }

  async function load() {
    const seq = ++requestSeq;
    try {
      const res = await fetch("/api/scans", { cache: "no-store" });
      if (!res.ok) {
        throw new Error(`Server returned HTTP ${res.status}.`);
      }
      /** @type {unknown} */
      const payload = await res.json();
      if (destroyed || seq !== requestSeq) return;
      if (!isValidScansResponse(payload)) {
        throw new Error("Unexpected response format from /api/scans.");
      }
      const prevData = data;
      try {
        data = payload;
        loadError = "";
        renderAll();
      } catch (renderErr) {
        data = prevData;
        throw renderErr;
      }
    } catch (err) {
      if (destroyed || seq !== requestSeq) return;
      loadingNotice.hidden = true;
      loadError = err instanceof Error && err.message ? err.message : "Could not load scan status.";
      renderError();
    }
  }

  void load();

  return {
    element: page,
    onRefresh() {
      if (!destroyed) void load();
    },
    destroy() {
      destroyed = true;
      requestSeq++;
    },
  };
}
