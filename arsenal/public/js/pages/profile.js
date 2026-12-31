// @ts-check

import {
  DEFAULT_PROFILE_TAB,
  PROFILE_TABS,
  formatCompensationRange,
  formatUpdatedAt,
  formatWordCount,
  hashForProfileTab,
  isValidProfileResponse,
  nextProfileTabForKey,
  normalizeProfileTab,
  safeHref,
  tabStatus,
} from "../profile-model.js";

/** @typedef {import("../profile-model.js").ProfileTabId} ProfileTabId */
/** @typedef {import("../profile-model.js").ProfileResponse} ProfileResponse */
/** @typedef {import("../profile-model.js").ProfileDocument} ProfileDocument */
/** @typedef {import("../profile-model.js").ProfileConfig} ProfileConfig */

/**
 * @typedef {object} ProfileMountOptions
 * @property {ProfileTabId} [initialTab]
 * @property {(hash: string) => void} [onNavigateHash]
 * @property {typeof fetch} [fetchImpl]
 */

/**
 * @typedef {object} ProfileController
 * @property {HTMLElement} element
 * @property {(tab: ProfileTabId | null | undefined) => void} onRoute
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
 * @param {string} label
 * @param {string} value
 * @returns {HTMLElement}
 */
function detailRow(doc, label, value) {
  const item = el(doc, "div", "profile-kv");
  item.append(el(doc, "dt", "profile-kv-label", label), el(doc, "dd", "profile-kv-value", value));
  return item;
}

/** @returns {"auto" | "smooth"} */
function scrollBehavior() {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return "auto";
  }
  return "smooth";
}

/**
 * @param {Document} doc
 * @param {ProfileConfig} config
 * @returns {HTMLElement}
 */
function renderSummaryTab(doc, config) {
  const panel = el(doc, "div", "profile-summary-grid");

  if (!config.present) {
    const empty = el(doc, "section", "profile-card profile-callout profile-card-wide");
    empty.setAttribute("data-testid", "profile-config-missing");
    empty.append(
      el(doc, "h2", "profile-card-title", "No config/profile.yml found"),
      el(
        doc,
        "p",
        "profile-muted",
        "Add config/profile.yml in your Career Arsenal workspace to show your candidate identity, target roles, compensation range, and narrative here.",
      ),
    );
    panel.append(empty);
    return panel;
  }

  if (!config.readable || config.parseError) {
    const warn = el(
      doc,
      "section",
      "profile-card profile-callout profile-callout-error profile-card-wide",
    );
    warn.setAttribute("data-testid", "profile-config-error");
    warn.append(
      el(doc, "h2", "profile-card-title", "Could not read config/profile.yml"),
      el(
        doc,
        "p",
        "profile-muted",
        config.parseError ??
          "Check that config/profile.yml is a valid YAML file inside this workspace.",
      ),
    );
    panel.append(warn);
    return panel;
  }

  // 1. Identity card
  const identityCard = el(doc, "section", "profile-card");
  identityCard.setAttribute("data-testid", "profile-identity-card");
  identityCard.append(el(doc, "h2", "profile-card-title", "Candidate identity"));
  const dl = el(doc, "dl", "profile-kv-list");
  const { identity } = config;
  if (identity.name) dl.append(detailRow(doc, "Name", identity.name));
  if (identity.title) dl.append(detailRow(doc, "Headline role", identity.title));
  if (identity.email) dl.append(detailRow(doc, "Email", identity.email));
  if (identity.phone) dl.append(detailRow(doc, "Phone", identity.phone));
  if (identity.location) dl.append(detailRow(doc, "Location", identity.location));
  if (identity.timezone) dl.append(detailRow(doc, "Timezone", identity.timezone));
  if (identity.yearsOfExperience !== null) {
    dl.append(detailRow(doc, "Experience", `${identity.yearsOfExperience} years`));
  }
  if (identity.visaStatus) dl.append(detailRow(doc, "Work authorization", identity.visaStatus));
  if (identity.authorizedIn.length > 0) {
    dl.append(detailRow(doc, "Authorized in", identity.authorizedIn.join(", ")));
  }
  if (identity.needsSponsorship !== null) {
    dl.append(detailRow(doc, "Needs sponsorship", identity.needsSponsorship ? "Yes" : "No"));
  }
  if (identity.outputLanguage) {
    dl.append(detailRow(doc, "Output language", identity.outputLanguage));
  }
  if (dl.childElementCount === 0) {
    identityCard.append(
      el(doc, "p", "profile-muted", "No identity fields set in config/profile.yml yet."),
    );
  } else {
    identityCard.append(dl);
  }
  if (identity.links.length > 0) {
    const linkRow = el(doc, "div", "profile-links");
    let linkIdx = 0;
    for (const link of identity.links) {
      const href = safeHref(link.url);
      if (!href) continue;
      const anchor = doc.createElement("a");
      anchor.id = `profile-link-${linkIdx++}`;
      anchor.className = "profile-link-chip";
      anchor.href = href;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.textContent = link.label;
      linkRow.append(anchor);
    }
    if (linkRow.childElementCount > 0) identityCard.append(linkRow);
  }
  panel.append(identityCard);

  const rightStack = el(doc, "div", "profile-summary-stack");

  // 2. Target roles card
  const rolesCard = el(doc, "section", "profile-card");
  rolesCard.setAttribute("data-testid", "profile-roles-card");
  rolesCard.append(el(doc, "h2", "profile-card-title", "Target roles"));
  if (config.targetRoles.primary.length > 0) {
    const chips = el(doc, "ul", "profile-chip-list");
    for (const role of config.targetRoles.primary) {
      chips.append(el(doc, "li", "profile-chip", role));
    }
    rolesCard.append(chips);
  }
  if (config.targetRoles.archetypes.length > 0) {
    const list = el(doc, "ul", "profile-archetype-list");
    for (const arch of config.targetRoles.archetypes) {
      const li = el(doc, "li", "profile-archetype");
      li.append(el(doc, "span", "profile-archetype-name", arch.name));
      const metaParts = [arch.level, arch.fit].filter((part) => Boolean(part));
      if (metaParts.length > 0) {
        li.append(el(doc, "span", "profile-archetype-meta", metaParts.join(" | ")));
      }
      list.append(li);
    }
    rolesCard.append(list);
  }
  if (config.targetRoles.primary.length === 0 && config.targetRoles.archetypes.length === 0) {
    rolesCard.append(
      el(doc, "p", "profile-muted", "No target roles listed in config/profile.yml."),
    );
  }
  rightStack.append(rolesCard);

  // 3. Compensation card
  const compCard = el(doc, "section", "profile-card");
  compCard.setAttribute("data-testid", "profile-comp-card");
  compCard.append(el(doc, "h2", "profile-card-title", "Compensation target"));
  const rangeText = formatCompensationRange(config.compensation);
  const compDl = el(doc, "dl", "profile-kv-list");
  if (rangeText) compDl.append(detailRow(doc, "Target range", rangeText));
  if (config.compensation.minimum) {
    compDl.append(detailRow(doc, "Minimum", config.compensation.minimum));
  }
  if (config.compensation.locationFlexibility) {
    compDl.append(detailRow(doc, "Location flexibility", config.compensation.locationFlexibility));
  }
  if (compDl.childElementCount === 0) {
    compCard.append(
      el(doc, "p", "profile-muted", "No compensation target set in config/profile.yml."),
    );
  } else {
    compCard.append(compDl);
  }
  rightStack.append(compCard);
  panel.append(rightStack);

  // 4. Narrative & proof points card
  const narrativeCard = el(doc, "section", "profile-card profile-card-wide");
  narrativeCard.setAttribute("data-testid", "profile-narrative-card");
  narrativeCard.append(el(doc, "h2", "profile-card-title", "Positioning and narrative"));
  const { narrative } = config;
  if (narrative.headline) {
    narrativeCard.append(el(doc, "p", "profile-headline", narrative.headline));
  }
  if (narrative.summary) {
    narrativeCard.append(el(doc, "p", "profile-prose", narrative.summary));
  }
  if (narrative.superpowers.length > 0) {
    narrativeCard.append(el(doc, "h3", "profile-subheading", "Key strengths"));
    const chips = el(doc, "ul", "profile-chip-list");
    for (const power of narrative.superpowers) {
      chips.append(el(doc, "li", "profile-chip profile-chip-subtle", power));
    }
    narrativeCard.append(chips);
  }
  if (narrative.proofPoints.length > 0) {
    narrativeCard.append(el(doc, "h3", "profile-subheading", "Proof points"));
    const list = el(doc, "ul", "profile-proof-list");
    let proofIdx = 0;
    for (const point of narrative.proofPoints) {
      const li = el(doc, "li", "profile-proof-item");
      const href = safeHref(point.url);
      if (href) {
        const anchor = doc.createElement("a");
        anchor.id = `profile-proof-link-${proofIdx++}`;
        anchor.className = "profile-proof-link";
        anchor.href = href;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        anchor.textContent = point.name;
        li.append(anchor);
      } else {
        li.append(el(doc, "span", "profile-proof-name", point.name));
      }
      if (point.heroMetric) {
        li.append(el(doc, "span", "profile-proof-metric", point.heroMetric));
      }
      list.append(li);
    }
    narrativeCard.append(list);
  }
  if (
    !narrative.headline &&
    !narrative.summary &&
    narrative.superpowers.length === 0 &&
    narrative.proofPoints.length === 0
  ) {
    narrativeCard.append(
      el(doc, "p", "profile-muted", "No narrative summary set in config/profile.yml."),
    );
  }
  panel.append(narrativeCard);

  return panel;
}

/**
 * @param {Document} doc
 * @param {ProfileDocument} documentData
 * @param {string} tabId
 * @param {string} tabLabel
 * @returns {HTMLElement}
 */
function renderDocumentTab(doc, documentData, tabId, tabLabel) {
  const wrap = el(doc, "div", "profile-doc-layout");

  if (!documentData.present) {
    const empty = el(doc, "section", "profile-card profile-callout");
    empty.setAttribute("data-testid", `profile-doc-missing-${tabId}`);
    empty.append(
      el(doc, "h2", "profile-card-title", `No ${documentData.path} found`),
      el(
        doc,
        "p",
        "profile-muted",
        `Add ${documentData.path} to your workspace to view your ${tabLabel.toLowerCase()} here.`,
      ),
    );
    wrap.append(empty);
    return wrap;
  }

  if (!documentData.readable || documentData.error) {
    const warn = el(doc, "section", "profile-card profile-callout profile-callout-error");
    warn.setAttribute("data-testid", `profile-doc-error-${tabId}`);
    warn.append(
      el(doc, "h2", "profile-card-title", `Could not read ${documentData.path}`),
      el(
        doc,
        "p",
        "profile-muted",
        documentData.error ?? "This workspace document could not be opened.",
      ),
    );
    wrap.append(warn);
    return wrap;
  }

  const metaBar = el(doc, "div", "profile-doc-meta");
  metaBar.append(
    el(doc, "span", "profile-doc-path", documentData.path),
    el(doc, "span", "profile-doc-stat", formatWordCount(documentData.wordCount)),
  );
  if (documentData.sectionCount > 0) {
    const secLabel =
      documentData.sectionCount === 1 ? "1 section" : `${documentData.sectionCount} sections`;
    metaBar.append(el(doc, "span", "profile-doc-stat", secLabel));
  }
  const updated = formatUpdatedAt(documentData.updatedAt);
  if (updated) {
    metaBar.append(el(doc, "span", "profile-doc-stat", `Updated ${updated}`));
  }
  if (documentData.truncated) {
    metaBar.append(el(doc, "span", "profile-doc-badge-warn", "Preview truncated at 256 KB"));
  }
  wrap.append(metaBar);

  if (documentData.headings.length >= 2) {
    const outline = el(doc, "nav", "profile-outline");
    outline.setAttribute("aria-label", `${tabLabel} sections`);
    outline.append(el(doc, "span", "profile-outline-label", "Sections"));
    const outlineList = el(doc, "div", "profile-outline-pills");
    for (const heading of documentData.headings) {
      if (heading.level > 3) continue;
      const targetId = `profile-doc-${tabId}-${heading.id}`;
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "profile-outline-pill";
      btn.setAttribute("data-outline-target", targetId);
      btn.textContent = heading.text;
      btn.addEventListener("click", () => {
        const target = doc.getElementById(targetId);
        if (target) {
          target.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
          target.focus({ preventScroll: true });
        }
      });
      outlineList.append(btn);
    }
    if (outlineList.childElementCount >= 2) {
      outline.append(outlineList);
      wrap.append(outline);
    }
  }

  const card = el(doc, "article", "profile-card profile-doc-body");
  card.setAttribute("data-testid", "profile-doc-body");

  if (documentData.blocks.length === 0) {
    card.append(el(doc, "p", "profile-muted", `${documentData.path} is empty.`));
    wrap.append(card);
    return wrap;
  }

  let tableIdx = 0;
  let codeIdx = 0;
  for (const block of documentData.blocks) {
    if (block.type === "heading") {
      const tag = block.level === 1 ? "h2" : block.level === 2 ? "h3" : "h4";
      const h = el(doc, tag, `profile-md-h profile-md-h${block.level}`, block.text);
      h.id = `profile-doc-${tabId}-${block.id}`;
      h.tabIndex = -1;
      card.append(h);
    } else if (block.type === "paragraph") {
      card.append(el(doc, "p", "profile-md-p", block.text));
    } else if (block.type === "list") {
      const list = el(doc, block.ordered ? "ol" : "ul", "profile-md-list");
      for (const item of block.items) {
        list.append(el(doc, "li", "profile-md-li", item));
      }
      card.append(list);
    } else if (block.type === "table") {
      const tableWrap = el(doc, "div", "profile-md-table-wrap");
      tableWrap.id = `profile-doc-${tabId}-table-${tableIdx++}`;
      tableWrap.tabIndex = 0;
      tableWrap.setAttribute("role", "region");
      tableWrap.setAttribute("aria-label", `${tabLabel} table`);
      const table = el(doc, "table", "profile-md-table");
      const thead = el(doc, "thead");
      const headRow = el(doc, "tr");
      for (const cell of block.headers) {
        const th = el(doc, "th", "", cell);
        th.setAttribute("scope", "col");
        headRow.append(th);
      }
      thead.append(headRow);
      table.append(thead);
      if (block.rows.length > 0) {
        const tbody = el(doc, "tbody");
        for (const row of block.rows) {
          const tr = el(doc, "tr");
          for (const cell of row) {
            tr.append(el(doc, "td", "", cell));
          }
          tbody.append(tr);
        }
        table.append(tbody);
      }
      tableWrap.append(table);
      card.append(tableWrap);
    } else if (block.type === "quote") {
      card.append(el(doc, "blockquote", "profile-md-quote", block.text));
    } else if (block.type === "code") {
      const pre = el(doc, "pre", "profile-md-code");
      pre.id = `profile-doc-${tabId}-code-${codeIdx++}`;
      pre.tabIndex = 0;
      pre.setAttribute("role", "region");
      pre.setAttribute("aria-label", `${tabLabel} code block`);
      pre.append(el(doc, "code", "", block.text));
      card.append(pre);
    } else if (block.type === "rule") {
      card.append(el(doc, "hr", "profile-md-rule"));
    }
  }

  wrap.append(card);
  return wrap;
}

/**
 * Captures a stable selector for whichever control inside root currently holds
 * keyboard focus, so render() can restore focus without dropping it to body.
 *
 * @param {Document} doc
 * @param {HTMLElement} root
 * @returns {string | null}
 */
function captureFocusSelector(doc, root) {
  const active = doc.activeElement;
  if (!(active instanceof HTMLElement) || !root.contains(active)) return null;
  const tab = active.getAttribute("data-profile-tab");
  if (tab) return `[data-profile-tab="${tab}"]`;
  const outline = active.getAttribute("data-outline-target");
  if (outline) return `[data-outline-target="${outline}"]`;
  if (active.id) return `#${active.id}`;
  return null;
}

/**
 * Mounts the War Room Profile tabs page.
 *
 * @param {Document} doc
 * @param {ProfileMountOptions} [options]
 * @returns {ProfileController}
 */
export function mountProfile(doc, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const root = el(doc, "section", "profile-page");
  root.setAttribute("data-testid", "profile-page");

  /** @type {ProfileTabId} */
  let activeTab = normalizeProfileTab(options.initialTab ?? DEFAULT_PROFILE_TAB);
  /** @type {ProfileResponse | null} */
  let currentData = null;
  /** @type {string | null} */
  let currentEtag = null;
  /** @type {string | null} */
  let loadError = null;
  let loading = true;
  let destroyed = false;
  let requestSeq = 0;
  /** @type {AbortController | null} */
  let inFlight = null;

  /**
   * Switches the active tab in place without rebuilding document panels.
   * @param {boolean} focusActiveTab
   */
  function syncTabSelection(focusActiveTab) {
    const tabs = root.querySelectorAll('[role="tab"]');
    if (tabs.length === 0) {
      render();
      return;
    }
    for (const tabEl of tabs) {
      if (!(tabEl instanceof HTMLElement)) continue;
      const id = tabEl.getAttribute("data-profile-tab");
      const selected = id === activeTab;
      tabEl.setAttribute("aria-selected", selected ? "true" : "false");
      tabEl.tabIndex = selected ? 0 : -1;
    }
    for (const tab of PROFILE_TABS) {
      const panelEl = root.querySelector(`#profile-panel-${tab.id}`);
      if (panelEl instanceof HTMLElement) {
        panelEl.hidden = tab.id !== activeTab;
      }
    }
    if (focusActiveTab) {
      const activeBtn = root.querySelector(`[data-profile-tab="${activeTab}"]`);
      if (activeBtn instanceof HTMLElement) activeBtn.focus({ preventScroll: true });
    }
  }

  /** @param {ProfileTabId} tabId */
  function selectTab(tabId) {
    if (activeTab === tabId) return;
    activeTab = tabId;
    if (options.onNavigateHash) {
      options.onNavigateHash(hashForProfileTab(tabId));
    }
    syncTabSelection(true);
  }

  /** @param {string | null} [explicitFocusSelector] */
  function render(explicitFocusSelector = null) {
    if (destroyed) return;
    const focusSelector = explicitFocusSelector ?? captureFocusSelector(doc, root);
    root.replaceChildren();

    // Header
    const header = el(doc, "header", "profile-header");
    const headerText = el(doc, "div", "profile-header-text");
    const title = currentData?.config.identity.name ?? "Profile";
    headerText.append(el(doc, "h1", "profile-title", title));

    const subtitleParts = [];
    if (currentData?.config.identity.title) subtitleParts.push(currentData.config.identity.title);
    if (currentData?.config.identity.location)
      subtitleParts.push(currentData.config.identity.location);
    if (currentData?.config.identity.timezone)
      subtitleParts.push(currentData.config.identity.timezone);
    const subtitle =
      subtitleParts.length > 0
        ? subtitleParts.join(" | ")
        : "Candidate profile, master resume, narrative, and targeting brief.";
    headerText.append(el(doc, "p", "profile-subtitle", subtitle));
    header.append(headerText);

    const headerBadges = el(doc, "div", "profile-header-badges");
    if (currentData) {
      const countBadge = el(
        doc,
        "span",
        "profile-pill profile-pill-accent",
        `${currentData.filesLoaded} of ${currentData.filesTotal} files loaded`,
      );
      countBadge.setAttribute("data-testid", "profile-files-count");
      headerBadges.append(countBadge);
    }
    headerBadges.append(el(doc, "span", "profile-pill", "Read-only workspace view"));
    header.append(headerBadges);
    root.append(header);

    if (loading && !currentData) {
      const loadingCard = el(doc, "section", "profile-card profile-callout");
      loadingCard.setAttribute("data-testid", "profile-loading");
      loadingCard.append(el(doc, "p", "profile-muted", "Loading workspace profile..."));
      root.append(loadingCard);
      return;
    }

    if (loadError && !currentData) {
      const errCard = el(doc, "section", "profile-card profile-callout profile-callout-error");
      errCard.setAttribute("data-testid", "profile-error");
      errCard.append(
        el(doc, "h2", "profile-card-title", "Could not load profile"),
        el(doc, "p", "profile-muted", loadError),
      );
      const retry = doc.createElement("button");
      retry.id = "profile-retry-btn";
      retry.type = "button";
      retry.className = "profile-retry-btn";
      retry.textContent = "Try again";
      retry.addEventListener("click", () => {
        void loadProfile(true);
      });
      errCard.append(retry);
      root.append(errCard);
      return;
    }

    if (!currentData) return;

    // Show background refresh errors even when the workspace is currently empty.
    if (loadError) {
      const banner = el(doc, "p", "profile-refresh-warn", loadError);
      banner.setAttribute("role", "status");
      banner.setAttribute("data-testid", "profile-refresh-warn");
      root.append(banner);
    }

    if (!currentData.hasAnyFile) {
      const empty = el(doc, "section", "profile-card profile-callout");
      empty.setAttribute("data-testid", "profile-empty");
      empty.append(
        el(doc, "h2", "profile-card-title", "No profile files found in this workspace"),
        el(
          doc,
          "p",
          "profile-muted",
          "Career Arsenal reads config/profile.yml, cv.md, modes/_profile.md, and modes/_brief.md from your workspace root. Add any of those files and this page updates automatically.",
        ),
      );
      root.append(empty);
      return;
    }

    // Tab bar
    const tablist = el(doc, "div", "profile-tablist");
    tablist.setAttribute("role", "tablist");
    tablist.setAttribute("aria-label", "Profile sections");

    for (const tab of PROFILE_TABS) {
      const isSelected = tab.id === activeTab;
      const status = tabStatus(currentData, tab.id);
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.id = `profile-tab-${tab.id}`;
      btn.className = "profile-tab";
      btn.setAttribute("role", "tab");
      btn.setAttribute("data-profile-tab", tab.id);
      btn.setAttribute("aria-selected", isSelected ? "true" : "false");
      btn.setAttribute("aria-controls", `profile-panel-${tab.id}`);
      btn.tabIndex = isSelected ? 0 : -1;

      const labelSpan = el(doc, "span", "profile-tab-label", tab.label);
      const metaSpan = el(
        doc,
        "span",
        `profile-tab-status profile-tab-status-${status.state}`,
        status.label,
      );
      btn.append(labelSpan, metaSpan);

      btn.addEventListener("click", () => selectTab(tab.id));
      btn.addEventListener("keydown", (event) => {
        const next = nextProfileTabForKey(tab.id, event.key);
        if (next) {
          event.preventDefault();
          selectTab(next);
        }
      });

      tablist.append(btn);
    }
    root.append(tablist);

    // Render all four tab panels (hiding inactive ones) so every aria-controls
    // reference resolves and static panels remain keyboard-focusable.
    for (const tab of PROFILE_TABS) {
      const isSelected = tab.id === activeTab;
      const panel = el(doc, "div", "profile-panel");
      panel.id = `profile-panel-${tab.id}`;
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", `profile-tab-${tab.id}`);
      panel.setAttribute("data-testid", `profile-panel-${tab.id}`);
      panel.tabIndex = 0;
      panel.hidden = !isSelected;

      if (tab.id === "summary") {
        panel.append(renderSummaryTab(doc, currentData.config));
      } else {
        panel.append(renderDocumentTab(doc, currentData.documents[tab.id], tab.id, tab.label));
      }
      root.append(panel);
    }

    if (focusSelector) {
      const target = root.querySelector(focusSelector);
      if (target instanceof HTMLElement && !target.hidden) {
        target.focus({ preventScroll: true });
      }
    }
  }

  /** @param {boolean} force */
  async function loadProfile(force) {
    if (destroyed) return;
    if (inFlight) inFlight.abort();
    const controller = new AbortController();
    inFlight = controller;
    const seq = ++requestSeq;

    if (!currentData) {
      loading = true;
      loadError = null;
      render();
    }

    /** @type {Record<string, string>} */
    const headers = { Accept: "application/json" };
    if (!force && currentEtag) {
      headers["If-None-Match"] = currentEtag;
    }

    try {
      const response = await fetchImpl("/api/profile", {
        method: "GET",
        headers,
        cache: "no-store",
        signal: controller.signal,
      });
      if (destroyed || seq !== requestSeq) return;

      if (response.status === 304) {
        const hadError = loadError !== null;
        loading = false;
        loadError = null;
        if (hadError) render();
        return;
      }
      if (!response.ok) {
        throw new Error(`Server returned status ${response.status}.`);
      }

      const raw = await response.json();
      if (destroyed || seq !== requestSeq) return;
      if (!isValidProfileResponse(raw)) {
        throw new Error("Received an unexpected profile response.");
      }

      currentData = raw;
      currentEtag = response.headers.get("etag");
      loading = false;
      loadError = null;
      render();
    } catch (error) {
      if (destroyed || seq !== requestSeq) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      loading = false;
      loadError = "Could not reach the local server for profile data.";
      render();
    } finally {
      if (inFlight === controller) inFlight = null;
    }
  }

  render();
  void loadProfile(false);

  return {
    element: root,
    onRoute(tab) {
      const next = normalizeProfileTab(tab ?? DEFAULT_PROFILE_TAB);
      if (next !== activeTab) {
        const hadTabFocus =
          doc.activeElement instanceof HTMLElement &&
          doc.activeElement.getAttribute("role") === "tab" &&
          root.contains(doc.activeElement);
        activeTab = next;
        syncTabSelection(hadTabFocus);
      }
    },
    onRefresh() {
      void loadProfile(false);
    },
    destroy() {
      destroyed = true;
      if (inFlight) {
        inFlight.abort();
        inFlight = null;
      }
    },
  };
}
