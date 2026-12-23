// @ts-check

/**
 * Powerful Websites page: category-filtered directory of job-search sites with
 * search, pagination, and clean Spreadsheet (.xlsx) and CSV downloads.
 * Built with DOM APIs only (no HTML string injection, no inline styles).
 */

import {
  WEBSITES_PAGE_SIZE,
  categoryCounts,
  filterWebsites,
  formatWebsiteDate,
  hostOf,
  safeHttpsUrl,
  websiteTone,
} from "../websites-model.js";

/** @typedef {import("../websites-model.js").WebsitesDirectory} WebsitesDirectory */

/**
 * @typedef {object} WebsitesController
 * @property {HTMLElement} element
 * @property {() => void} onRefresh
 * @property {() => void} destroy
 */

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
 * @param {Document} doc
 * @param {string} href
 * @param {string} text
 * @param {string} [className]
 * @returns {HTMLAnchorElement}
 */
function extLink(doc, href, text, className) {
  const a = doc.createElement("a");
  if (className) a.className = className;
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.textContent = text;
  return a;
}

/**
 * @param {Document} doc
 * @returns {WebsitesController}
 */
export function mountWebsites(doc) {
  const section = doc.createElement("section");
  section.className = "wb-page";
  section.setAttribute("aria-labelledby", "wbTitle");

  const pageHeader = el(doc, "div", "wb-page-h");
  const headerText = doc.createElement("div");
  const title = el(doc, "h1", "", "Powerful Websites");
  title.id = "wbTitle";
  const subtitle = el(
    doc,
    "p",
    "wb-page-sub",
    "Every saved website, sorted by category, with what it does and its last link check. The download is a clean copy with no name or account links on it.",
  );
  headerText.append(title, subtitle);

  const pageBtns = el(doc, "div", "wb-page-btns");
  const xlsxLink = doc.createElement("a");
  xlsxLink.className = "wb-btn wb-btn-primary";
  xlsxLink.href = "/download/websites.xlsx";
  xlsxLink.setAttribute("download", "");
  xlsxLink.textContent = "Download Spreadsheet";

  const csvLink = doc.createElement("a");
  csvLink.className = "wb-btn";
  csvLink.href = "/download/websites.csv";
  csvLink.setAttribute("download", "");
  csvLink.textContent = "Download CSV";

  pageBtns.append(xlsxLink, csvLink);
  pageHeader.append(headerText, pageBtns);

  const body = el(doc, "div", "wb-body");
  body.id = "wbBody";
  body.append(el(doc, "p", "wb-loading", "Loading websites..."));

  section.append(pageHeader, body);

  let destroyed = false;
  let fetchSeq = 0;
  /** @type {WebsitesDirectory | null} */
  let directory = null;
  let activeCategory = "all";
  let query = "";
  let limit = WEBSITES_PAGE_SIZE;

  // Keep a single stable search input element so typing never drops focus.
  const searchInput = doc.createElement("input");
  searchInput.id = "wbQ";
  searchInput.className = "wb-q";
  searchInput.type = "search";
  searchInput.placeholder = "Search Websites";
  searchInput.setAttribute("aria-label", "Search websites");
  searchInput.autocomplete = "off";
  searchInput.addEventListener("input", () => {
    query = searchInput.value;
    limit = WEBSITES_PAGE_SIZE;
    if (directory) renderResults(directory);
  });

  /** @type {HTMLElement | null} */
  let headingEl = null;
  /** @type {HTMLElement | null} */
  let countEl = null;
  /** @type {HTMLElement | null} */
  let chipsHost = null;
  /** @type {HTMLElement | null} */
  let resultsHost = null;

  /**
   * @param {WebsitesDirectory} dir
   */
  function renderResults(dir) {
    if (destroyed || !headingEl || !countEl || !chipsHost || !resultsHost) return;
    const list = filterWebsites(dir.rows, activeCategory, query);
    const counts = categoryCounts(dir.rows);

    headingEl.textContent = (activeCategory === "all" ? "All Websites" : activeCategory) + " ";
    countEl.textContent = list.length.toLocaleString("en-US");
    headingEl.append(countEl);

    // Update chip bar
    /** @type {[string, string, number][]} */
    const chipSpecs = [
      ["all", "All", dir.rows.length],
      ...dir.categories.map(
        (c) => /** @type {[string, string, number]} */ ([c, c, counts[c] || 0]),
      ),
    ];
    const chipNodes = chipSpecs.map(([key, label, n]) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "wb-fchip";
      btn.dataset.webcat = key;
      btn.setAttribute("aria-pressed", String(activeCategory === key));
      btn.append(doc.createTextNode(label + " "), el(doc, "span", "", n.toLocaleString("en-US")));
      btn.addEventListener("click", () => {
        activeCategory = key;
        limit = WEBSITES_PAGE_SIZE;
        if (directory) renderResults(directory);
        const target = chipsHost?.querySelector('button[data-webcat="' + CSS.escape(key) + '"]');
        if (target instanceof HTMLButtonElement) target.focus();
      });
      return btn;
    });
    chipsHost.replaceChildren(...chipNodes);

    if (list.length === 0) {
      resultsHost.replaceChildren(el(doc, "p", "wb-empty", "No websites match that search."));
      return;
    }

    const wrap = el(doc, "div", "wb-table-wrap");
    const table = el(doc, "table", "wb-tbl");
    const thead = doc.createElement("thead");
    const headRow = doc.createElement("tr");
    const headers = [
      "Website",
      "What It Does",
      activeCategory === "all" ? "Category" : "",
      "Demo",
      "Link Status",
    ];
    for (const h of headers) headRow.append(el(doc, "th", "", h));
    thead.append(headRow);

    const tbody = doc.createElement("tbody");
    for (const row of list.slice(0, limit)) {
      const tr = doc.createElement("tr");

      const tdName = doc.createElement("td");
      const b = doc.createElement("b");
      const safeUrl = safeHttpsUrl(row.url);
      if (safeUrl) b.append(extLink(doc, safeUrl, row.name));
      else b.textContent = row.name;
      tdName.append(b);
      const host = hostOf(safeUrl || row.url);
      if (host) tdName.append(el(doc, "small", "wb-host", host));

      const tdDoes = el(doc, "td", "wb-todo");
      tdDoes.append(doc.createTextNode(row.does));
      const validExtra = (row.noteLinks ?? []).map((u) => safeHttpsUrl(u)).filter(Boolean);
      if (row.notes || validExtra.length > 0) {
        const noteSmall = el(doc, "small", "wb-note");
        if (row.notes) noteSmall.append(doc.createTextNode(row.notes));
        if (row.notes && validExtra.length > 0) noteSmall.append(doc.createTextNode(" · "));
        validExtra.forEach((u, idx) => {
          if (idx > 0) noteSmall.append(doc.createTextNode(" · "));
          noteSmall.append(
            extLink(doc, u, validExtra.length > 1 ? "Link " + String(idx + 1) : "Extra Link"),
          );
        });
        tdDoes.append(noteSmall);
      }

      const tdCat = el(doc, "td", "wb-cat", activeCategory === "all" ? row.category : "");

      const tdDemo = doc.createElement("td");
      const safeDemo = safeHttpsUrl(row.demo);
      if (safeDemo) tdDemo.append(extLink(doc, safeDemo, "Watch Demo"));

      const tdStatus = doc.createElement("td");
      const statusText = row.status || "Not Checked";
      tdStatus.append(el(doc, "span", "wb-chip wb-chip-" + websiteTone(statusText), statusText));

      tr.append(tdName, tdDoes, tdCat, tdDemo, tdStatus);
      tbody.append(tr);
    }
    table.append(thead, tbody);
    wrap.append(table);

    /** @type {HTMLElement[]} */
    const children = [wrap];
    if (list.length > limit) {
      const remaining = list.length - limit;
      const step = Math.min(WEBSITES_PAGE_SIZE, remaining);
      const moreBtn = doc.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "wb-btn wb-more";
      moreBtn.dataset.webmore = "";
      moreBtn.textContent =
        "Show " + step.toLocaleString("en-US") + " More of " + remaining.toLocaleString("en-US");
      moreBtn.addEventListener("click", () => {
        limit += WEBSITES_PAGE_SIZE;
        if (directory) renderResults(directory);
      });
      children.push(moreBtn);
    }
    resultsHost.replaceChildren(...children);
  }

  /**
   * @param {WebsitesDirectory} dir
   */
  function renderShell(dir) {
    if (destroyed) return;
    if (activeCategory !== "all" && !dir.categories.includes(activeCategory)) {
      activeCategory = "all";
    }
    const panel = el(doc, "section", "wb-panel");
    panel.setAttribute("aria-labelledby", "wbListT");

    const panelH = el(doc, "div", "wb-panel-h");
    const headText = doc.createElement("div");
    headingEl = doc.createElement("h2");
    headingEl.id = "wbListT";
    countEl = el(doc, "span", "wb-count", "0");
    headingEl.append(countEl);

    const checkedDate = formatWebsiteDate(dir.rows[0]?.checked) || "not checked";
    const builtDate = formatWebsiteDate(dir.generated) || "unknown";
    const metaP = el(doc, "p", "", "Links checked " + checkedDate + " · Copy built " + builtDate);
    headText.append(headingEl, metaP);
    searchInput.value = query;
    panelH.append(headText, searchInput);

    chipsHost = el(doc, "div", "wb-chips");
    chipsHost.setAttribute("role", "group");
    chipsHost.setAttribute("aria-label", "Filter by category");

    resultsHost = doc.createElement("div");
    panel.append(panelH, chipsHost, resultsHost);

    body.replaceChildren(panel);
    renderResults(dir);
  }

  async function loadWebsites() {
    const seq = ++fetchSeq;
    let status = 0;
    /** @type {WebsitesDirectory | null} */
    let next = null;
    try {
      const response = await fetch("/api/websites", { cache: "no-store" });
      status = response.status;
      if (response.ok) {
        next = /** @type {WebsitesDirectory} */ (await response.json());
      }
    } catch {
      // Handled below.
    }
    if (destroyed || seq !== fetchSeq) return;
    if (!next) {
      const panel = el(doc, "section", "wb-panel");
      const msg =
        status === 404
          ? "The websites list has not been built yet."
          : "Could not load websites. Is the local server running?";
      panel.append(el(doc, "p", "wb-empty", msg));
      body.replaceChildren(panel);
      return;
    }
    directory = next;
    renderShell(directory);
  }

  void loadWebsites();

  return {
    element: section,
    onRefresh: () => {
      void loadWebsites();
    },
    destroy: () => {
      destroyed = true;
    },
  };
}
