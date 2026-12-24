// @ts-check

/**
 * Tools and connectors page (#tools).
 * Pure DOM APIs and textContent (no HTML strings, no inline styles, strict CSP).
 */

import {
  STATUS_WORDS,
  TOOL_FILTERS,
  filterTools,
  formatDetailStatus,
  formatFullTimestamp,
  parseToolsPayload,
  plural,
  relativeAge,
  summaryParts,
} from "../tools-model.js";

/** @typedef {import("../tools-model.js").ToolFilter} ToolFilter */
/** @typedef {import("../tools-model.js").ToolItem} ToolItem */
/** @typedef {import("../tools-model.js").ToolsPayload} ToolsPayload */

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
 * @param {import("../tools-model.js").ToolStatus} status
 * @param {boolean} decorative
 * @returns {HTMLElement}
 */
function createLight(doc, status, decorative) {
  const dot = el(doc, "span", `tl-dot ${status}`);
  if (decorative) {
    dot.setAttribute("aria-hidden", "true");
  } else {
    const word = STATUS_WORDS[status];
    dot.setAttribute("role", "img");
    dot.setAttribute("aria-label", word);
    dot.title = word;
  }
  return dot;
}

/**
 * @param {Document} doc
 */
export function mountTools(doc) {
  const section = el(doc, "section", "page tl-page");
  section.setAttribute("aria-labelledby", "tlTitle");

  // Page header
  const head = el(doc, "div", "tl-head");
  const headCopy = el(doc, "div", "tl-head-copy");
  const title = el(doc, "h1", "tl-title", "Tools and connectors");
  title.id = "tlTitle";
  const sub = el(
    doc,
    "p",
    "tl-sub",
    "Every tool the dashboard and job search depend on, what it is for, and whether it works right now.",
  );
  headCopy.append(title, sub);

  const headBtns = el(doc, "div", "tl-head-acts");
  const recheckAllBtn = el(doc, "button", "tl-btn tl-btn-primary", "Recheck all");
  recheckAllBtn.type = "button";
  recheckAllBtn.id = "tlAll";
  headBtns.append(recheckAllBtn);
  head.append(headCopy, headBtns);

  // Live feedback / error notice banner
  const notice = el(doc, "p", "tl-notice");
  notice.setAttribute("role", "status");
  notice.setAttribute("aria-live", "polite");
  notice.hidden = true;

  // Main status panel
  const panel = el(doc, "section", "tl-panel");
  panel.setAttribute("aria-labelledby", "tlTblT");

  const panelHead = el(doc, "div", "tl-panel-h");
  const panelHeadCopy = el(doc, "div", "tl-panel-copy");
  const panelTitle = el(doc, "h2", "tl-panel-title", "Status");
  panelTitle.id = "tlTblT";
  const sumBar = el(doc, "div", "tl-sum");
  sumBar.id = "tlSum";
  panelHeadCopy.append(panelTitle, sumBar);

  // Filter pill bar + Show hidden toggle
  const controls = el(doc, "div", "tl-controls");
  const filterBar = el(doc, "div", "tl-pills");
  filterBar.setAttribute("role", "group");
  filterBar.setAttribute("aria-label", "Filter tools by status");

  /** @type {Map<ToolFilter, HTMLButtonElement>} */
  const filterButtons = new Map();
  for (const spec of TOOL_FILTERS) {
    const b = el(doc, "button", "tl-pill", spec.label);
    b.type = "button";
    b.dataset.filter = spec.id;
    b.setAttribute("aria-pressed", spec.id === "all" ? "true" : "false");
    filterBar.append(b);
    filterButtons.set(spec.id, b);
  }

  const showHiddenBtn = el(doc, "button", "tl-btn tl-btn-sm tl-hidden-toggle", "Show hidden");
  showHiddenBtn.type = "button";
  showHiddenBtn.setAttribute("aria-pressed", "false");
  showHiddenBtn.hidden = true;

  controls.append(filterBar, showHiddenBtn);
  panelHead.append(panelHeadCopy, controls);

  // Table
  const tableWrap = el(doc, "div", "tl-table-wrap");
  const table = el(doc, "table", "tl-tbl");
  const thead = el(doc, "thead");
  const headRow = el(doc, "tr");
  for (const heading of ["Status", "Tool", "What it is for", "Reason", "Last check", ""]) {
    const th = el(doc, "th", "", heading);
    th.scope = "col";
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = el(doc, "tbody");
  tbody.id = "tlBody";
  table.append(thead, tbody);
  tableWrap.append(table);

  const emptyState = el(doc, "p", "tl-empty", "No tools match this filter.");
  emptyState.hidden = true;

  const howto = el(
    doc,
    "p",
    "tl-howto",
    "Green: set up and a live check passed. Yellow: works but stale, partial, or needs attention. Red: missing or broken. Gray: not checked yet. Checks never show secret values. External connectors read status from data/connector-status.json.",
  );

  panel.append(panelHead, tableWrap, emptyState, howto);
  section.append(head, notice, panel);

  /** @type {ToolsPayload | null} */
  let currentData = null;
  /** @type {ToolFilter} */
  let activeFilter = "all";
  let showHidden = false;
  /** @type {Set<string>} */
  const pending = new Set();
  let destroyed = false;
  let requestSeq = 0;

  /**
   * @param {string} message
   * @param {"ok" | "error" | "none"} kind
   */
  function setNotice(message, kind) {
    if (kind === "none" || !message) {
      notice.textContent = "";
      notice.hidden = true;
      delete notice.dataset.kind;
      return;
    }
    notice.textContent = message;
    notice.dataset.kind = kind;
    notice.hidden = false;
  }

  function syncFilterButtons() {
    for (const [id, button] of filterButtons.entries()) {
      const pressed = id === activeFilter;
      button.setAttribute("aria-pressed", pressed ? "true" : "false");
      button.classList.toggle("is-active", pressed);
    }
    showHiddenBtn.setAttribute("aria-pressed", showHidden ? "true" : "false");
  }

  /**
   * @param {ToolItem} item
   * @param {boolean} running
   * @returns {HTMLTableRowElement}
   */
  function buildRow(item, running) {
    const tr = el(doc, "tr", item.hidden ? "tl-hidden" : "");
    tr.dataset.tlId = item.id;

    // 1. Status cell
    const tdStatus = el(doc, "td", "tl-col-status");
    tdStatus.dataset.label = "Status";
    const statusWrap = el(doc, "span", "tl-status-cell");
    statusWrap.append(
      createLight(doc, item.status, false),
      el(doc, "span", "tl-word", STATUS_WORDS[item.status]),
    );
    tdStatus.append(statusWrap);

    // 2. Tool cell
    const tdTool = el(doc, "td", "tl-col-tool");
    tdTool.dataset.label = "Tool";
    const nameLine = el(doc, "div", "tl-tool-line");
    nameLine.append(el(doc, "strong", "tl-tool-name", item.name));
    if (item.hidden) {
      nameLine.append(el(doc, "span", "tl-chip", "Hidden"));
    }
    const where = el(doc, "small", "tl-where", item.where);
    tdTool.append(nameLine, where);

    // 3. Purpose cell
    const tdPurpose = el(doc, "td", "tl-for", item.purpose);
    tdPurpose.dataset.label = "What it is for";

    // 4. Reason cell
    const tdReason = el(doc, "td", "tl-r");
    tdReason.dataset.label = "Reason";
    tdReason.append(el(doc, "span", "tl-reason-text", item.reason));
    if (item.details.length > 0) {
      const details = el(doc, "details", "tl-det");
      const summary = el(
        doc,
        "summary",
        "",
        `${item.details.length} ${plural(item.details.length, "detail")}`,
      );
      const list = el(doc, "ul");
      for (const d of item.details) {
        const li = el(doc, "li");
        li.append(el(doc, "strong", "", d.name));
        const stText = formatDetailStatus(d.status);
        if (stText) li.append(doc.createTextNode(` ${stText}`));
        if (d.why) li.append(doc.createTextNode(`: ${d.why}`));
        list.append(li);
      }
      details.append(summary, list);
      tdReason.append(details);
    }
    if (item.note) {
      tdReason.append(el(doc, "p", "tl-note", `Note: ${item.note}`));
    }

    // 5. Last check cell
    const tdCheck = el(doc, "td", "tl-col-check");
    tdCheck.dataset.label = "Last check";
    tdCheck.title = `Last checked ${formatFullTimestamp(item.checked)}`;
    tdCheck.append(
      el(doc, "span", "tl-age", relativeAge(item.checked)),
      el(doc, "small", "tl-where", item.connector ? "From connector file" : "Checked here"),
    );

    // 6. Action cell
    const tdAct = el(doc, "td", "tl-col-act");
    const busy = running || item.checking || pending.has(item.id) || pending.has("all");
    const actionLabel = item.connector ? "Reload" : "Recheck";
    const recheckBtn = el(
      doc,
      "button",
      "tl-btn tl-btn-sm tl-re",
      busy ? "Checking..." : actionLabel,
    );
    recheckBtn.type = "button";
    recheckBtn.dataset.tlRe = item.id;
    recheckBtn.disabled = busy;
    recheckBtn.title = item.connector
      ? "Reads the latest status from data/connector-status.json."
      : `Run the ${item.name} check now`;
    tdAct.append(recheckBtn);

    tr.append(tdStatus, tdTool, tdPurpose, tdReason, tdCheck, tdAct);
    return tr;
  }

  function render() {
    syncFilterButtons();
    if (!currentData) {
      recheckAllBtn.disabled = pending.has("all");
      recheckAllBtn.textContent = recheckAllBtn.disabled ? "Checking..." : "Recheck all";
      return;
    }

    const data = currentData;
    const allBusy = data.running || pending.has("all");
    recheckAllBtn.disabled = allBusy;
    recheckAllBtn.textContent = allBusy ? "Checking..." : "Recheck all";

    // Summary strip
    sumBar.replaceChildren();
    for (const part of summaryParts(data.counts)) {
      const span = el(doc, "span", `tl-count ${part.status}`);
      span.append(createLight(doc, part.status, true), doc.createTextNode(part.text));
      sumBar.append(span);
    }
    const whenText = `Last full check ${formatFullTimestamp(data.updated)}. Connectors last updated ${data.connectorUpdated ? formatFullTimestamp(data.connectorUpdated) : "never"}.`;
    sumBar.append(el(doc, "span", "tl-when", whenText));

    // Hidden rows toggle
    const hiddenCount = data.tools.filter((t) => t.hidden).length;
    if (hiddenCount > 0) {
      showHiddenBtn.hidden = false;
      showHiddenBtn.textContent = showHidden
        ? `Hide ${hiddenCount} hidden`
        : `Show ${hiddenCount} hidden`;
    } else {
      showHiddenBtn.hidden = true;
      showHidden = false;
    }

    // Filtered rows
    const visible = filterTools(data.tools, activeFilter, showHidden);
    tbody.replaceChildren();
    if (visible.length === 0) {
      tableWrap.hidden = true;
      emptyState.hidden = false;
    } else {
      tableWrap.hidden = false;
      emptyState.hidden = true;
      for (const item of visible) {
        tbody.append(buildRow(item, data.running));
      }
    }
  }

  async function loadTools() {
    const seq = ++requestSeq;
    try {
      const response = await fetch("/api/tools", { cache: "no-store" });
      if (destroyed || seq !== requestSeq) return;
      if (!response.ok) {
        setNotice(`Could not load tool status (HTTP ${response.status}).`, "error");
        return;
      }
      const raw = await response.json();
      if (destroyed || seq !== requestSeq) return;
      const parsed = parseToolsPayload(raw);
      if (!parsed) {
        setNotice("Tool status response had an unexpected format.", "error");
        return;
      }
      currentData = parsed;
      if (notice.dataset.kind === "error") setNotice("", "none");
      render();
    } catch {
      if (destroyed || seq !== requestSeq) return;
      setNotice("Could not reach the local server for tool status.", "error");
    }
  }

  /** @param {string} id */
  async function runRecheck(id) {
    if (pending.has(id) || pending.has("all")) return;
    pending.add(id);
    render();
    try {
      const response = await fetch("/api/tools/recheck", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({ id }),
      });
      if (destroyed) return;
      const raw = await response.json().catch(() => null);
      if (!response.ok || !raw || typeof raw !== "object" || raw.ok !== true) {
        const msg =
          raw && typeof raw === "object" && raw.error && typeof raw.error.message === "string"
            ? raw.error.message
            : `Could not run the check (HTTP ${response.status}).`;
        setNotice(msg, "error");
        return;
      }
      const parsed = parseToolsPayload(raw.data);
      if (parsed) {
        currentData = parsed;
      }
      const targetName =
        id === "all" ? "all tools" : (currentData?.tools.find((t) => t.id === id)?.name ?? id);
      setNotice(`Checked ${targetName}.`, "ok");
    } catch {
      if (destroyed) return;
      setNotice("The local server did not answer the check request.", "error");
    } finally {
      pending.delete(id);
      if (!destroyed) render();
    }
  }

  const onSectionClick = (/** @type {Event} */ event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const filterBtn = target.closest("button[data-filter]");
    if (filterBtn instanceof HTMLButtonElement) {
      const next = filterBtn.dataset.filter;
      if (
        next === "all" ||
        next === "red" ||
        next === "yellow" ||
        next === "green" ||
        next === "gray"
      ) {
        activeFilter = next;
        render();
      }
      return;
    }
    if (target.closest(".tl-hidden-toggle")) {
      showHidden = !showHidden;
      render();
      return;
    }
    if (target.closest("#tlAll")) {
      void runRecheck("all");
      return;
    }
    const reBtn = target.closest("button[data-tl-re]");
    if (reBtn instanceof HTMLButtonElement && !reBtn.disabled && reBtn.dataset.tlRe) {
      void runRecheck(reBtn.dataset.tlRe);
    }
  };

  section.addEventListener("click", onSectionClick);
  syncFilterButtons();
  void loadTools();

  return {
    element: section,
    onRefresh() {
      void loadTools();
    },
    destroy() {
      destroyed = true;
      section.removeEventListener("click", onSectionClick);
    },
  };
}
