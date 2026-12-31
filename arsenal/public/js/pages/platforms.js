// @ts-check

/**
 * Platforms page: AI-training gig platforms, local and freelance gig sites,
 * personal status per card, rating and filter chips, and recent Craigslist scan rows.
 * Built with DOM APIs only (no HTML string injection, no inline styles).
 */

import {
  PLATFORM_FILTERS,
  PLATFORM_STATUS_OPTIONS,
  PLATFORM_STATUS_TONE,
  formatShortDate,
  platformFilter,
  platformRating,
  platformStatusLabel,
  safeHttpsUrl,
  sourceLabel,
} from "../platforms-model.js";

/** @typedef {import("../platforms-model.js").PlatformCard} PlatformCard */
/** @typedef {import("../platforms-model.js").PlatformFilterId} PlatformFilterId */

/**
 * @typedef {object} CraigslistRow
 * @property {string} url
 * @property {string} date
 * @property {string} title
 * @property {string} location
 */

/**
 * @typedef {object} PlatformGuide
 * @property {string} [checked]
 * @property {string} [status]
 * @property {string} [method]
 */

/**
 * @typedef {object} PlatformsPayload
 * @property {string | null} checked
 * @property {PlatformGuide | null} guide
 * @property {string} note
 * @property {PlatformCard[]} ai
 * @property {PlatformCard[]} local
 * @property {CraigslistRow[]} craigslist
 */

/**
 * @typedef {object} PlatformsController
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
 * @param {string} text
 * @param {string} tone
 * @param {string} [title]
 * @returns {HTMLSpanElement}
 */
function makeChip(doc, text, tone, title) {
  const span = doc.createElement("span");
  span.className = "pf-chip pf-chip-" + tone;
  span.textContent = text;
  if (title) span.title = title;
  return span;
}

/**
 * Stable role of a link: its class plus the owning platform card or row identity.
 * @param {Element} a
 * @returns {string}
 */
function linkRole(a) {
  const owner = a.closest("[data-pf-card], tr");
  const ownerKey =
    owner instanceof HTMLElement
      ? (owner.dataset.pfCard ?? owner.textContent?.slice(0, 80) ?? "")
      : "";
  const ownerTag = owner ? owner.tagName : "";
  return a.className + "|" + ownerTag + "|" + ownerKey + "|" + (a.textContent ?? "");
}

/**
 * @param {Document} doc
 * @returns {PlatformsController}
 */
export function mountPlatforms(doc) {
  const section = doc.createElement("section");
  section.className = "pf-page";
  section.setAttribute("aria-labelledby", "pfTitle");

  const pageHeader = el(doc, "div", "pf-page-h");
  const title = el(doc, "h1", "", "Platforms");
  title.id = "pfTitle";
  const subtitle = el(
    doc,
    "p",
    "pf-page-sub",
    "AI-training gig platforms and local or freelance gig sites: what each one does, how you get in, what it pays, and what people on Reddit say. Sign up yourself on the ones you like, then set your status here.",
  );
  pageHeader.append(title, subtitle);

  const toastHost = doc.createElement("div");
  toastHost.setAttribute("role", "status");
  toastHost.setAttribute("aria-live", "polite");

  const body = el(doc, "div", "pf-body");
  body.id = "pfBody";
  body.append(el(doc, "p", "pf-loading", "Loading platforms..."));

  section.append(pageHeader, toastHost, body);

  let destroyed = false;
  let fetchSeq = 0;
  /** @type {AbortController | null} */
  let activeController = null;
  /** @type {PlatformsPayload | null} */
  let data = null;
  /** @type {PlatformFilterId} */
  let activeFilter = "all";
  /** @type {number | null} */
  let toastTimer = null;
  /** @type {Set<string>} */
  const pendingSaves = new Set();
  let saveSeq = 0;
  let focusOwner = 0;

  /**
   * @param {string} message
   * @param {boolean} [ok=true]
   */
  function showToast(message, ok = true) {
    if (destroyed) return;
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
    const p = el(doc, "p", "pf-toast " + (ok ? "pf-toast-ok" : "pf-toast-err"), message);
    toastHost.replaceChildren(p);
    toastTimer = window.setTimeout(() => {
      if (!destroyed) toastHost.replaceChildren();
      toastTimer = null;
    }, 4000);
  }

  /**
   * @param {string} id
   * @param {string} status
   * @param {HTMLSelectElement} selectEl
   */
  async function saveStatus(id, status, selectEl) {
    selectEl.disabled = true;
    pendingSaves.add(id);
    const mySeq = ++saveSeq;
    focusOwner = mySeq;
    let saved = false;
    try {
      const response = await fetch("/api/platforms", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dashboard": "1",
        },
        body: JSON.stringify({ id, status }),
      });
      if (!response.ok) {
        let message = "Could not save status.";
        try {
          const err = /** @type {{ error?: { message?: string } }} */ (await response.json());
          if (err?.error?.message) message = err.error.message;
        } catch {
          // Use default message.
        }
        showToast(message, false);
        if (!destroyed && data) render(data, mySeq === focusOwner ? focusAfterSave(id) : null);
        return;
      }
      /** @type {{ statusAt?: string | null }} */
      let result = {};
      try {
        result = /** @type {{ statusAt?: string | null }} */ (await response.json());
      } catch {
        // Fall back to the requested status below.
      }
      saved = true;
      // Apply the saved status locally first, so a failed reload never leaves a stale or disabled select.
      if (data) {
        for (const card of [...data.ai, ...data.local]) {
          if (card.id !== id) continue;
          card.status = /** @type {PlatformCard["status"]} */ (status);
          card.statusAt = status ? (result.statusAt ?? null) : null;
        }
      }
      showToast("Status saved.", true);
      if (!destroyed && data) render(data, mySeq === focusOwner ? focusAfterSave(id) : null);
    } catch {
      showToast("Could not save status. Check that the local server is running.", false);
      if (!destroyed && data) render(data, mySeq === focusOwner ? focusAfterSave(id) : null);
    } finally {
      pendingSaves.delete(id);
      const current = body.querySelector('select[data-pf-status="' + CSS.escape(id) + '"]');
      if (current instanceof HTMLSelectElement) {
        current.disabled = false;
        // The redraw above ran while this select was still disabled, so restore focus now.
        if (!destroyed && mySeq === focusOwner && focusAfterSave(id) === id) current.focus();
      }
    }
    if (saved && !destroyed) await loadPlatforms(null);
  }

  /**
   * Returns the saved select id only when focus is still on it or was dropped to the
   * page body (a disabled select loses focus), so a delayed save never steals focus
   * from a control the keyboard user moved to.
   * @param {string} id
   * @returns {string | null}
   */
  function focusAfterSave(id) {
    const active = doc.activeElement;
    if (!active || active === doc.body || active === doc.documentElement) return id;
    if (active instanceof HTMLElement && active.dataset.pfStatus === id) return id;
    return null;
  }

  /**
   * @param {PlatformCard} card
   * @returns {HTMLElement}
   */
  function buildCard(card) {
    const article = el(doc, "article", card.status === "active" ? "pf-card pf-card-on" : "pf-card");
    article.dataset.pfCard = card.id;
    const head = el(doc, "header", "pf-card-head");
    const h3 = doc.createElement("h3");
    const safeUrl = safeHttpsUrl(card.url);
    if (safeUrl) {
      h3.append(extLink(doc, safeUrl, card.name));
    } else {
      h3.textContent = card.name;
    }

    const select = doc.createElement("select");
    select.className = "pf-select";
    select.dataset.pfStatus = card.id;
    select.setAttribute("aria-label", "Your status on " + card.name);
    for (const [value, label] of PLATFORM_STATUS_OPTIONS) {
      const opt = doc.createElement("option");
      opt.value = value;
      opt.textContent = label;
      if (value === card.status) opt.selected = true;
      select.append(opt);
    }
    select.addEventListener("change", () => {
      void saveStatus(card.id, select.value, select);
    });
    head.append(h3, select);
    article.append(head);

    const rating = platformRating(card);
    if (rating || card.kind || card.evidence) {
      const meta = el(doc, "p", "pf-meta");
      if (rating) meta.append(makeChip(doc, rating.text, rating.tone, card.evidence || ""));
      if (card.kind) meta.append(el(doc, "span", "", card.kind));
      if (card.evidence) meta.append(el(doc, "span", "", card.evidence));
      article.append(meta);
    }

    if (card.what) {
      article.append(el(doc, "p", "pf-what", card.what));
    }

    /** @type {[string, string | undefined][]} */
    const dlEntries = [
      ["Why shortlisted", card.why],
      ["How you get in", card.howIn],
      ["Pay", card.pay],
      ["How steady", card.steady],
      ["Role fit", card.fit],
      ["Workers report", card.signal],
      ["Bottom line", card.take],
    ];
    const presentEntries = dlEntries.filter(([, value]) => Boolean(value));
    if (presentEntries.length > 0) {
      const dl = el(doc, "dl", "pf-dl");
      for (const [dtLabel, ddValue] of presentEntries) {
        dl.append(el(doc, "dt", "", dtLabel), el(doc, "dd", "", ddValue || ""));
      }
      article.append(dl);
    }

    const goodList = card.redditGood ?? [];
    const badList = card.redditBad ?? [];
    if (goodList.length > 0 || badList.length > 0) {
      const reddit = el(doc, "div", "pf-reddit");
      reddit.append(el(doc, "h4", "", "What Reddit says"));
      const rg = el(doc, "div", "pf-rg");
      const ulGood = el(doc, "ul", "pf-rg-good");
      for (const item of goodList) ulGood.append(el(doc, "li", "", item));
      const ulBad = el(doc, "ul", "pf-rg-bad");
      for (const item of badList) ulBad.append(el(doc, "li", "", item));
      rg.append(ulGood, ulBad);
      reddit.append(rg);
      article.append(reddit);
    }

    if (card.warn) {
      const warn = el(doc, "p", "pf-warn");
      warn.append(el(doc, "strong", "", "Watch out: "), doc.createTextNode(card.warn));
      article.append(warn);
    }

    const validSearches = (card.searches ?? []).filter((s) => safeHttpsUrl(s.url));
    if (validSearches.length > 0) {
      const searchesDiv = el(doc, "div", "pf-searches");
      for (const s of validSearches) {
        const u = safeHttpsUrl(s.url);
        if (u) searchesDiv.append(extLink(doc, u, s.label || "Search", "pf-search-btn"));
      }
      article.append(searchesDiv);
    }

    const validSources = (card.sources ?? []).map((u) => safeHttpsUrl(u)).filter(Boolean);
    if (validSources.length > 0) {
      const srcP = el(doc, "p", "pf-src");
      srcP.append(doc.createTextNode("Sources: "));
      validSources.forEach((u, idx) => {
        if (idx > 0) srcP.append(doc.createTextNode(" · "));
        srcP.append(extLink(doc, u, sourceLabel(u, idx)));
      });
      article.append(srcP);
    }

    return article;
  }

  /**
   * @param {PlatformsPayload} payload
   * @param {string | null} [focusSelectId=null]
   */
  function render(payload, focusSelectId = null) {
    if (destroyed) return;
    // Capture currently focused control so background SSE refreshes never drop keyboard focus.
    /** @type {{ kind: "status" | "filter" | "link"; key: string; index?: number; role?: string } | null} */
    let capturedFocus = focusSelectId ? { kind: "status", key: focusSelectId } : null;
    if (
      !capturedFocus &&
      doc.activeElement instanceof HTMLElement &&
      body.contains(doc.activeElement)
    ) {
      if (doc.activeElement.dataset.pfStatus) {
        capturedFocus = { kind: "status", key: doc.activeElement.dataset.pfStatus };
      } else if (doc.activeElement.dataset.pfshow) {
        capturedFocus = { kind: "filter", key: doc.activeElement.dataset.pfshow };
      } else if (doc.activeElement instanceof HTMLAnchorElement) {
        const links = Array.from(body.querySelectorAll("a[href]"));
        capturedFocus = {
          kind: "link",
          key: doc.activeElement.getAttribute("href") || "",
          index: links.indexOf(doc.activeElement),
          role: linkRole(doc.activeElement),
        };
      }
    }
    if (payload.ai.length === 0 && payload.local.length === 0 && payload.craigslist.length === 0) {
      const panel = el(doc, "section", "pf-panel");
      panel.append(
        el(
          doc,
          "p",
          "pf-empty",
          "No platforms are configured in this workspace yet. Add data/gig-platforms.json to see curated AI-training and freelance gig cards.",
        ),
      );
      body.replaceChildren(panel);
      return;
    }

    const activeCount = payload.ai.filter((c) => c.status === "active").length;
    const shown = platformFilter(payload.ai, activeFilter);

    // Panel 1: Side-by-side comparison
    const cmpPanel = el(doc, "section", "pf-panel");
    cmpPanel.setAttribute("aria-labelledby", "pfCmpT");

    const cmpHead = el(doc, "div", "pf-panel-h");
    const cmpHeadText = doc.createElement("div");
    const cmpH2 = doc.createElement("h2");
    cmpH2.id = "pfCmpT";
    cmpH2.append(
      doc.createTextNode("AI-training platforms side by side "),
      el(doc, "span", "pf-count", String(payload.ai.length)),
    );
    const checkedLabel = payload.guide?.checked
      ? "Ratings from your AI Work Platforms guide, checked " +
        formatShortDate(payload.guide.checked) +
        "."
      : "Researched " + (formatShortDate(payload.checked) || "recently") + ".";
    const cmpSub = el(
      doc,
      "p",
      "",
      "Your shortlist first, then best rated. You are active on " +
        String(activeCount) +
        ". " +
        checkedLabel +
        " Reddit is real people's experience, not a promise.",
    );
    cmpHeadText.append(cmpH2, cmpSub);
    cmpHead.append(cmpHeadText);
    cmpPanel.append(cmpHead);

    const filterGroup = el(doc, "div", "pf-filter");
    filterGroup.setAttribute("role", "group");
    filterGroup.setAttribute("aria-label", "Show platforms");
    for (const [key, label] of PLATFORM_FILTERS) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "pf-fchip";
      btn.dataset.pfshow = key;
      btn.setAttribute("aria-pressed", String(activeFilter === key));
      btn.append(
        doc.createTextNode(label + " "),
        el(doc, "span", "", String(platformFilter(payload.ai, key).length)),
      );
      btn.addEventListener("click", () => {
        activeFilter = key;
        if (data) render(data);
        const restored = body.querySelector('button[data-pfshow="' + key + '"]');
        if (restored instanceof HTMLButtonElement) restored.focus();
      });
      filterGroup.append(btn);
    }
    cmpPanel.append(filterGroup);

    if (payload.guide?.status) {
      const note = el(doc, "p", "pf-warn pf-note");
      note.append(
        el(doc, "strong", "", "Check the status before you invest time. "),
        doc.createTextNode(payload.guide.status),
      );
      cmpPanel.append(note);
    }

    const tableWrap = el(doc, "div", "pf-table-wrap pf-cmp-wrap");
    const table = el(doc, "table", "pf-cmp");
    const thead = doc.createElement("thead");
    const headRow = doc.createElement("tr");
    for (const col of ["Platform", "Rating", "What It Is", "Bottom Line", "You"]) {
      headRow.append(el(doc, "th", "", col));
    }
    thead.append(headRow);
    const tbody = doc.createElement("tbody");

    if (shown.length === 0) {
      const tr = doc.createElement("tr");
      const td = el(doc, "td", "pf-cmp-empty", "No platforms in this view.");
      td.setAttribute("colspan", "5");
      tr.append(td);
      tbody.append(tr);
    } else {
      for (const c of shown) {
        const tr = doc.createElement("tr");
        tr.dataset.pfCard = c.id;

        const tdName = doc.createElement("td");
        const b = doc.createElement("b");
        const u = safeHttpsUrl(c.url);
        if (u) b.append(extLink(doc, u, c.name));
        else b.textContent = c.name;
        tdName.append(b);
        if (c.priority != null) {
          tdName.append(el(doc, "small", "pf-pri", "Shortlist #" + String(c.priority)));
        }

        const tdRate = doc.createElement("td");
        const r = platformRating(c);
        if (r) tdRate.append(makeChip(doc, r.text, r.tone, c.evidence || ""));
        else tdRate.append(el(doc, "span", "pf-none", "None"));

        const tdKind = el(doc, "td", "pf-todo", c.kind || "");
        const tdTake = el(doc, "td", "pf-todo", c.take || c.fit || "");

        const tdStatus = doc.createElement("td");
        if (c.status) {
          tdStatus.append(
            makeChip(doc, platformStatusLabel(c.status), PLATFORM_STATUS_TONE[c.status] || "ghost"),
          );
        } else {
          tdStatus.append(el(doc, "span", "pf-none", "Not joined"));
        }

        tr.append(tdName, tdRate, tdKind, tdTake, tdStatus);
        tbody.append(tr);
      }
    }
    table.append(thead, tbody);
    tableWrap.append(table);
    cmpPanel.append(tableWrap);

    if (payload.guide?.method) {
      cmpPanel.append(el(doc, "p", "pf-src pf-method", payload.guide.method));
    }

    // Panel 2: Platform details
    const detailPanel = el(doc, "section", "pf-panel");
    detailPanel.setAttribute("aria-labelledby", "pfAiT");
    const detailHead = el(doc, "div", "pf-panel-h");
    const detailText = doc.createElement("div");
    const detailH2 = el(doc, "h2", "", "Platform details");
    detailH2.id = "pfAiT";
    detailText.append(
      detailH2,
      el(
        doc,
        "p",
        "",
        "Set your status on each platform to track applications and active accounts.",
      ),
    );
    detailHead.append(detailText);
    detailPanel.append(detailHead);

    if (shown.length === 0) {
      detailPanel.append(el(doc, "p", "pf-empty", "No platforms in this view."));
    } else {
      const grid = el(doc, "div", "pf-grid");
      for (const c of shown) grid.append(buildCard(c));
      detailPanel.append(grid);
    }

    // Panel 3: Local and freelance gigs + Craigslist feed
    const localPanel = el(doc, "section", "pf-panel");
    localPanel.setAttribute("aria-labelledby", "pfLocT");
    const localHead = el(doc, "div", "pf-panel-h");
    const localText = doc.createElement("div");
    const localH2 = el(doc, "h2", "", "Local and freelance gigs");
    localH2.id = "pfLocT";
    localText.append(
      localH2,
      el(
        doc,
        "p",
        "",
        "Local classifieds for nearby side work, plus freelance marketplaces for remote projects you price yourself.",
      ),
    );
    localHead.append(localText);
    localPanel.append(localHead);

    if (payload.local.length > 0) {
      const localGrid = el(doc, "div", "pf-grid");
      for (const c of payload.local) localGrid.append(buildCard(c));
      localPanel.append(localGrid);
    }

    const clWrap = el(doc, "div", "pf-clwrap");
    const clH3 = doc.createElement("h3");
    clH3.append(
      doc.createTextNode("Newest Craigslist posts from the daily scan "),
      el(doc, "span", "pf-count", String(payload.craigslist.length)),
    );
    clWrap.append(
      clH3,
      el(doc, "p", "pf-src", "Many are unrelated or scams. Check the poster before you reply."),
    );

    if (payload.craigslist.length === 0) {
      clWrap.append(el(doc, "p", "pf-empty", "No Craigslist posts in the last 3 weeks of scans."));
    } else {
      const ul = el(doc, "ul", "pf-cl");
      for (const row of payload.craigslist) {
        const safeCl = safeHttpsUrl(row.url);
        if (!safeCl) continue;
        const li = doc.createElement("li");
        li.append(extLink(doc, safeCl, row.title || safeCl));
        const metaParts = [row.location, formatShortDate(row.date)].filter(Boolean);
        li.append(el(doc, "small", "", metaParts.join(" · ")));
        ul.append(li);
      }
      clWrap.append(ul);
    }
    localPanel.append(clWrap);

    body.replaceChildren(cmpPanel, detailPanel, localPanel);

    for (const pendingId of pendingSaves) {
      const pendingSelect = body.querySelector(
        'select[data-pf-status="' + CSS.escape(pendingId) + '"]',
      );
      if (pendingSelect instanceof HTMLSelectElement) pendingSelect.disabled = true;
    }

    if (capturedFocus) {
      if (capturedFocus.kind === "link") {
        const links = Array.from(body.querySelectorAll("a[href]"));
        const visibleLinks = links.filter(
          (a) => a instanceof HTMLElement && a.getClientRects().length > 0,
        );
        const sameRole = visibleLinks.filter(
          (a) => a.getAttribute("href") === capturedFocus.key && linkRole(a) === capturedFocus.role,
        );
        if (sameRole.length === 1 && sameRole[0] instanceof HTMLElement) {
          sameRole[0].focus();
        } else {
          const sameIndex =
            capturedFocus.index !== undefined ? links[capturedFocus.index] : undefined;
          const target =
            sameIndex instanceof HTMLAnchorElement &&
            sameIndex.getAttribute("href") === capturedFocus.key
              ? sameIndex
              : visibleLinks.find((a) => a.getAttribute("href") === capturedFocus.key);
          if (target instanceof HTMLElement) target.focus();
        }
      } else {
        const selector =
          capturedFocus.kind === "status"
            ? 'select[data-pf-status="' + CSS.escape(capturedFocus.key) + '"]'
            : 'button[data-pfshow="' + CSS.escape(capturedFocus.key) + '"]';
        const target = body.querySelector(selector);
        if (target instanceof HTMLElement) target.focus();
      }
    }
  }

  /**
   * @param {string | null} [focusSelectId=null]
   */
  async function loadPlatforms(focusSelectId = null) {
    const seq = ++fetchSeq;
    if (activeController) activeController.abort();
    const controller = new AbortController();
    activeController = controller;
    /** @type {PlatformsPayload | null} */
    let next = null;
    try {
      const response = await fetch("/api/platforms", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (response.ok) {
        next = /** @type {PlatformsPayload} */ (await response.json());
      }
    } catch {
      // Handled below.
    }
    if (destroyed || seq !== fetchSeq) return;
    if (!next) {
      if (data) {
        showToast("Could not reload platforms; showing the last copy.", false);
      } else {
        const panel = el(doc, "section", "pf-panel");
        panel.append(
          el(doc, "p", "pf-empty", "Could not load platforms. Is the local server running?"),
        );
        body.replaceChildren(panel);
      }
      return;
    }
    data = next;
    render(data, focusSelectId);
  }

  void loadPlatforms();

  return {
    element: section,
    onRefresh: () => {
      void loadPlatforms();
    },
    destroy: () => {
      destroyed = true;
      if (activeController) {
        activeController.abort();
        activeController = null;
      }
      if (toastTimer !== null) {
        window.clearTimeout(toastTimer);
        toastTimer = null;
      }
    },
  };
}
