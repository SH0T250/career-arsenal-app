// @ts-check

/**
 * Top bar header controls:
 * - Ready to Send pill link with live pending count
 * - Header profile switcher (loaded from config/search-profiles.yml) wired to global search filtering
 * - Quiet status cluster (Date, Last Scan link, Interviews link, Live chip)
 * - Global FTS5 search with '/' and Ctrl/Cmd+K shortcuts and keyboard-navigable popover
 * - Single Accent disclosure button with 6-accent popover synced to localStorage and Settings
 *
 * Every node is built via the DOM API with textContent and zero inline styles.
 */

import { ACCENTS, normalizeAccent, saveSettings } from "./settings-model.js";
import {
  DEFAULT_PROFILES,
  PROFILE_CHANGE_EVENT,
  PROFILE_STORAGE_KEY,
  formatBadgeCount,
  formatInterviewsLabel,
  formatLastScanLabel,
  formatTopbarDate,
  isValidSearchResponse,
  isValidTopbarResponse,
  loadProfile,
  safeInternalHash,
  sanitizeProfiles,
  saveProfile,
  searchKindLabel,
} from "./topbar-model.js";

/** @typedef {import("./settings-model.js").AccentId} AccentId */
/** @typedef {import("./topbar-model.js").TopbarProfile} TopbarProfile */
/** @typedef {import("./topbar-model.js").SearchResultItem} SearchResultItem */

const SVG_NS = "http://www.w3.org/2000/svg";
const SEARCH_DEBOUNCE_MS = 160;

/**
 * @param {Document} doc
 * @param {string} id
 * @returns {HTMLElement}
 */
function must(doc, id) {
  const el = doc.getElementById(id);
  if (!el) throw new Error(`Top bar is missing #${id}.`);
  return el;
}

/**
 * @param {EventTarget | null} target
 * @returns {boolean}
 */
function isEditableTarget(target) {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest("[contenteditable='true']") !== null;
}

/**
 * @param {Document} doc
 * @returns {SVGSVGElement}
 */
function createCheckIcon(doc) {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "topbar-accent-check");
  const path = doc.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M5 12.5l4.5 4.5L19 7.5");
  svg.append(path);
  return svg;
}

/**
 * @typedef {object} MountTopbarOptions
 * @property {() => Storage | null} getStorage
 * @property {(accent: AccentId) => void} onAccentChange
 * @property {(hash: string) => void} onNavigateHash
 * @property {typeof fetch} [fetchImpl]
 */

/**
 * @typedef {object} TopbarController
 * @property {() => Promise<void>} refreshSummary
 * @property {(accent: AccentId) => void} syncAccent
 * @property {() => void} syncProfileFromStorage
 * @property {(options?: { keepFocusedSearch?: boolean }) => void} closePopovers
 * @property {() => string} getActiveProfile
 * @property {() => void} destroy
 */

/**
 * @param {Document} doc
 * @param {MountTopbarOptions} options
 * @returns {TopbarController}
 */
export function mountTopbar(doc, options) {
  const fetchFn = options.fetchImpl ?? window.fetch.bind(window);
  const readyLink = must(doc, "ready-link");
  const readyCountEl = must(doc, "ready-count");
  const profileSwitcher = must(doc, "profile-switcher");
  const dateEl = must(doc, "topbar-date");
  const lastScanLink = must(doc, "last-scan-link");
  const interviewsLink = must(doc, "interviews-link");
  const searchWrap = must(doc, "global-search");
  const searchInputEl = must(doc, "global-search-input");
  const searchClearBtn = must(doc, "global-search-clear");
  const searchKbdEl = must(doc, "global-search-kbd");
  const searchPopover = must(doc, "global-search-results");
  const searchStatusEl = must(doc, "global-search-status");
  const searchListboxEl = must(doc, "global-search-listbox");
  const accentWrap = must(doc, "accent-control");
  const accentTrigger = must(doc, "accent-trigger");
  const accentPopover = must(doc, "accent-popover");

  if (!(searchInputEl instanceof HTMLInputElement)) {
    throw new Error("#global-search-input must be an input element.");
  }
  const searchInput = searchInputEl;
  if (!(searchClearBtn instanceof HTMLButtonElement)) {
    throw new Error("#global-search-clear must be a button element.");
  }
  if (!(accentTrigger instanceof HTMLButtonElement)) {
    throw new Error("#accent-trigger must be a button element.");
  }

  /** @type {TopbarProfile[]} */
  let profiles = sanitizeProfiles(DEFAULT_PROFILES);
  let activeProfile = loadProfile(
    options.getStorage(),
    profiles.map((p) => p.id),
  );
  let activeAccent = normalizeAccent(doc.documentElement.getAttribute("data-accent"));
  let summaryRequestId = 0;
  let searchRequestId = 0;
  /** @type {number | null} */
  let searchTimer = null;
  /** @type {AbortController | null} */
  let searchAbort = null;
  let highlightedIndex = -1;
  /** @type {HTMLAnchorElement[]} */
  let resultLinks = [];
  let accentOpen = false;
  let searchOpen = false;
  let destroyed = false;

  /** @param {Date} [now] */
  function renderDate(now = new Date()) {
    const label = formatTopbarDate(now);
    dateEl.textContent = label;
    dateEl.hidden = label === "";
  }

  function renderProfileButtons() {
    profileSwitcher.replaceChildren();
    profileSwitcher.hidden = profiles.length <= 1;
    if (profiles.length <= 1) return;
    for (const item of profiles) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "profile-segment";
      btn.setAttribute("role", "radio");
      btn.setAttribute("data-profile", item.id);
      const selected = item.id === activeProfile;
      btn.setAttribute("aria-checked", String(selected));
      btn.tabIndex = selected ? 0 : -1;
      if (item.description) {
        btn.title = item.description;
      }
      btn.textContent = item.label;
      btn.addEventListener("click", () => {
        selectProfile(item.id, true);
      });
      profileSwitcher.append(btn);
    }
  }

  /**
   * @param {string} nextId
   * @param {boolean} persist
   */
  function selectProfile(nextId, persist) {
    const allowed = profiles.map((p) => p.id);
    const prev = activeProfile;
    if (persist) {
      const result = saveProfile(options.getStorage(), nextId, allowed);
      activeProfile = result.profileId;
    } else {
      activeProfile = allowed.includes(nextId) ? nextId : "all";
    }

    for (const btn of profileSwitcher.querySelectorAll("button[data-profile]")) {
      if (!(btn instanceof HTMLButtonElement)) continue;
      const isSelected = btn.getAttribute("data-profile") === activeProfile;
      btn.setAttribute("aria-checked", String(isSelected));
      btn.tabIndex = isSelected ? 0 : -1;
    }

    if (activeProfile !== prev) {
      window.dispatchEvent(
        new CustomEvent(PROFILE_CHANGE_EVENT, {
          detail: { profile: activeProfile },
        }),
      );
      cancelPendingSearch();
      setHighlightedIndex(-1);
      resultLinks = [];
      searchListboxEl.replaceChildren();
      searchListboxEl.hidden = true;
      if (searchOpen && searchInput.value.trim()) {
        void runSearch(searchInput.value);
      }
    }
  }

  /** @param {KeyboardEvent} event */
  function onProfileKeyDown(event) {
    const buttons = [...profileSwitcher.querySelectorAll("button[data-profile]")].filter(
      (node) => node instanceof HTMLButtonElement,
    );
    if (buttons.length === 0) return;
    const currentIndex = buttons.findIndex((b) => b.getAttribute("data-profile") === activeProfile);
    let nextIndex = -1;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (currentIndex + 1 + buttons.length) % buttons.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = buttons.length - 1;
    }
    if (nextIndex < 0) return;
    event.preventDefault();
    const targetBtn = buttons[nextIndex];
    const id = targetBtn?.getAttribute("data-profile");
    if (targetBtn && id) {
      selectProfile(id, true);
      targetBtn.focus();
    }
  }

  function buildAccentPopover() {
    accentPopover.replaceChildren();
    const heading = doc.createElement("p");
    heading.id = "accent-popover-title";
    heading.className = "accent-popover-title";
    heading.textContent = "Accent color";
    accentPopover.append(heading);

    const list = doc.createElement("div");
    list.className = "accent-popover-list";
    list.setAttribute("role", "radiogroup");
    list.setAttribute("aria-label", "Choose accent color");

    for (const option of ACCENTS) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "topbar-accent-option";
      btn.setAttribute("role", "radio");
      btn.setAttribute("data-accent-option", option.id);
      const selected = option.id === activeAccent;
      btn.setAttribute("aria-checked", String(selected));
      btn.tabIndex = selected ? 0 : -1;

      const dot = doc.createElement("span");
      dot.className = "topbar-accent-dot";
      dot.setAttribute("data-swatch", option.id);
      dot.setAttribute("aria-hidden", "true");

      const label = doc.createElement("span");
      label.className = "topbar-accent-label";
      label.textContent = option.label;

      btn.append(dot, label, createCheckIcon(doc));
      btn.addEventListener("click", () => {
        applyAccent(option.id);
        setAccentOpen(false, true);
      });
      list.append(btn);
    }
    list.addEventListener("keydown", onAccentKeyDown);
    accentPopover.append(list);
  }

  /** @param {KeyboardEvent} event */
  function onAccentKeyDown(event) {
    const buttons = [...accentPopover.querySelectorAll("button[data-accent-option]")].filter(
      (node) => node instanceof HTMLButtonElement,
    );
    if (buttons.length === 0) return;
    const currentIndex = buttons.findIndex(
      (b) => b.getAttribute("data-accent-option") === activeAccent,
    );
    let nextIndex = -1;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1 + buttons.length) % buttons.length;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = buttons.length - 1;
    }
    if (nextIndex < 0) return;
    event.preventDefault();
    const targetBtn = buttons[nextIndex];
    const id = targetBtn?.getAttribute("data-accent-option");
    if (targetBtn && id) {
      applyAccent(normalizeAccent(id));
      targetBtn.focus();
    }
  }

  /** @param {AccentId} accent */
  function syncAccent(accent) {
    activeAccent = normalizeAccent(accent);
    const meta = ACCENTS.find((a) => a.id === activeAccent);
    accentTrigger.setAttribute("aria-label", meta ? `Accent color: ${meta.label}` : "Accent color");
    accentTrigger.title = meta ? `Accent color: ${meta.label}` : "Accent color";
    for (const btn of accentPopover.querySelectorAll("button[data-accent-option]")) {
      if (!(btn instanceof HTMLButtonElement)) continue;
      const isSelected = btn.getAttribute("data-accent-option") === activeAccent;
      btn.setAttribute("aria-checked", String(isSelected));
      btn.tabIndex = isSelected ? 0 : -1;
    }
  }

  /** @param {AccentId} accent */
  function applyAccent(accent) {
    const saved = saveSettings(options.getStorage(), { accent });
    doc.documentElement.setAttribute("data-accent", saved.settings.accent);
    syncAccent(saved.settings.accent);
    options.onAccentChange(saved.settings.accent);
  }

  /**
   * @param {boolean} nextOpen
   * @param {boolean} [restoreFocus]
   */
  function setAccentOpen(nextOpen, restoreFocus = false) {
    accentOpen = nextOpen;
    accentPopover.hidden = !nextOpen;
    accentTrigger.setAttribute("aria-expanded", String(nextOpen));
    if (nextOpen) {
      closeSearchPopover();
      const current = accentPopover.querySelector('button[aria-checked="true"]');
      if (current instanceof HTMLButtonElement) {
        current.focus();
      }
    } else if (restoreFocus) {
      accentTrigger.focus();
    }
  }

  function updateSearchChrome() {
    const hasValue = searchInput.value.trim().length > 0;
    searchClearBtn.hidden = !hasValue;
    const focused = doc.activeElement === searchInput;
    searchKbdEl.hidden = hasValue || focused;
  }

  function cancelPendingSearch() {
    searchInput.removeAttribute("data-search-pending");
    if (searchTimer !== null) {
      window.clearTimeout(searchTimer);
      searchTimer = null;
    }
    if (searchAbort) {
      searchAbort.abort();
      searchAbort = null;
    }
    searchRequestId += 1;
  }

  function closeSearchPopover() {
    cancelPendingSearch();
    searchOpen = false;
    highlightedIndex = -1;
    resultLinks = [];
    searchStatusEl.textContent = "";
    searchListboxEl.replaceChildren();
    searchPopover.hidden = true;
    searchInput.setAttribute("aria-expanded", "false");
    searchInput.removeAttribute("aria-activedescendant");
  }

  /** @param {number} nextIndex */
  function setHighlightedIndex(nextIndex) {
    highlightedIndex = nextIndex;
    for (let i = 0; i < resultLinks.length; i += 1) {
      const link = resultLinks[i];
      if (!link) continue;
      const active = i === highlightedIndex;
      link.setAttribute("aria-selected", String(active));
      link.classList.toggle("is-active", active);
      if (active) {
        searchInput.setAttribute("aria-activedescendant", link.id);
        link.scrollIntoView({ block: "nearest" });
      }
    }
    if (highlightedIndex < 0) {
      searchInput.removeAttribute("aria-activedescendant");
    }
  }

  /**
   * @param {string} query
   * @param {readonly SearchResultItem[]} items
   * @param {number} total
   */
  function renderSearchResults(query, items, total) {
    searchListboxEl.replaceChildren();
    resultLinks = [];
    highlightedIndex = -1;
    searchInput.removeAttribute("aria-activedescendant");

    if (items.length === 0) {
      searchStatusEl.textContent = `No matches for "${query}".`;
      searchStatusEl.className = "search-status-msg";
      searchListboxEl.hidden = true;
    } else {
      searchStatusEl.textContent =
        total > items.length
          ? `Showing ${items.length} of ${total} matches`
          : total === 1
            ? "1 match"
            : `${total} matches`;
      searchStatusEl.className = "search-results-header";
      searchListboxEl.hidden = false;

      items.forEach((item, index) => {
        const href = safeInternalHash(item.href);
        const link = doc.createElement("a");
        link.className = "search-result-item";
        link.id = `global-search-opt-${index}`;
        link.setAttribute("role", "option");
        link.setAttribute("aria-selected", "false");
        link.tabIndex = -1;
        link.href = href;

        const topRow = doc.createElement("span");
        topRow.className = "search-result-top";

        const title = doc.createElement("span");
        title.className = "search-result-title";
        title.textContent = item.title;

        const kind = doc.createElement("span");
        kind.className = "search-result-kind";
        kind.setAttribute("data-kind", item.kind);
        kind.textContent = searchKindLabel(item.kind);

        topRow.append(title, kind);

        const subRow = doc.createElement("span");
        subRow.className = "search-result-sub";

        const subtitle = doc.createElement("span");
        subtitle.className = "search-result-role";
        subtitle.textContent = item.subtitle;

        const meta = doc.createElement("span");
        meta.className = "search-result-meta";
        meta.textContent = item.meta;

        subRow.append(subtitle, meta);
        link.append(topRow, subRow);

        link.addEventListener("click", (event) => {
          event.preventDefault();
          closeSearchPopover();
          options.onNavigateHash(href);
        });
        link.addEventListener("mouseenter", () => {
          setHighlightedIndex(index);
        });

        searchListboxEl.append(link);
        resultLinks.push(link);
      });
    }

    searchOpen = true;
    searchPopover.hidden = false;
    searchInput.setAttribute("aria-expanded", "true");
    // The request finished, so the search is no longer pending. While the results
    // are open, aria-expanded="true" tells other panels that search is in use.
    searchInput.removeAttribute("data-search-pending");
  }

  function renderSearchError() {
    searchListboxEl.replaceChildren();
    searchListboxEl.hidden = true;
    resultLinks = [];
    highlightedIndex = -1;
    searchInput.removeAttribute("aria-activedescendant");
    searchStatusEl.textContent = "Search is temporarily unavailable.";
    searchStatusEl.className = "search-status-msg";
    searchOpen = true;
    searchPopover.hidden = false;
    searchInput.setAttribute("aria-expanded", "true");
    searchInput.removeAttribute("data-search-pending");
  }

  /** @param {string} rawQuery */
  async function runSearch(rawQuery) {
    const query = rawQuery.trim();
    if (!query) {
      closeSearchPopover();
      return;
    }
    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    searchInput.setAttribute("data-search-pending", "1");
    const reqId = ++searchRequestId;
    try {
      const params = new URLSearchParams({
        q: query,
        profile: activeProfile,
        limit: "8",
      });
      const res = await fetchFn(`/api/search?${params.toString()}`, {
        cache: "no-store",
        signal: searchAbort.signal,
      });
      if (destroyed || reqId !== searchRequestId) return;
      if (!res.ok) {
        renderSearchError();
        return;
      }
      const data = await res.json();
      if (destroyed || reqId !== searchRequestId) return;
      if (!isValidSearchResponse(data)) {
        renderSearchError();
        return;
      }
      renderSearchResults(data.query, data.items, data.total);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      if (destroyed || reqId !== searchRequestId) return;
      renderSearchError();
    }
  }

  function scheduleSearch() {
    updateSearchChrome();
    cancelPendingSearch();
    setHighlightedIndex(-1);
    resultLinks = [];
    searchListboxEl.replaceChildren();
    searchListboxEl.hidden = true;
    const query = searchInput.value.trim();
    if (!query) {
      closeSearchPopover();
      return;
    }
    searchInput.setAttribute("data-search-pending", "1");
    searchTimer = window.setTimeout(() => {
      searchTimer = null;
      void runSearch(searchInput.value);
    }, SEARCH_DEBOUNCE_MS);
  }

  /** @param {KeyboardEvent} event */
  function onSearchKeyDown(event) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (searchOpen || searchTimer !== null || searchAbort !== null) {
        closeSearchPopover();
      } else if (searchInput.value) {
        searchInput.value = "";
        updateSearchChrome();
      } else {
        searchInput.blur();
      }
      return;
    }
    if (event.key === "ArrowDown") {
      if (resultLinks.length > 0) {
        event.preventDefault();
        const next = highlightedIndex < resultLinks.length - 1 ? highlightedIndex + 1 : 0;
        setHighlightedIndex(next);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      if (resultLinks.length > 0) {
        event.preventDefault();
        const next = highlightedIndex > 0 ? highlightedIndex - 1 : resultLinks.length - 1;
        setHighlightedIndex(next);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const chosen = highlightedIndex >= 0 ? resultLinks[highlightedIndex] : undefined;
      if (chosen) {
        const href = chosen.getAttribute("href") ?? "#overview";
        closeSearchPopover();
        options.onNavigateHash(safeInternalHash(href));
      } else if (resultLinks.length > 0 && resultLinks[0]) {
        const href = resultLinks[0].getAttribute("href") ?? "#overview";
        closeSearchPopover();
        options.onNavigateHash(safeInternalHash(href));
      } else if (searchInput.value.trim()) {
        void runSearch(searchInput.value);
      }
    }
  }

  /** @param {KeyboardEvent} event */
  function onGlobalKeyDown(event) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.defaultPrevented) return;
    if (doc.querySelector("dialog[open]") !== null) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      setAccentOpen(false);
      searchInput.focus();
      searchInput.select();
      return;
    }
    if (
      event.key === "/" &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !isEditableTarget(event.target)
    ) {
      event.preventDefault();
      setAccentOpen(false);
      searchInput.focus();
      searchInput.select();
      return;
    }
    if (event.key === "Escape" && accentOpen) {
      event.preventDefault();
      setAccentOpen(false, true);
    }
  }

  /** @param {MouseEvent} event */
  function onDocumentClick(event) {
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (accentOpen && !accentWrap.contains(target)) {
      setAccentOpen(false);
    }
    if (searchOpen && !searchWrap.contains(target)) {
      closeSearchPopover();
    }
  }

  /** @param {StorageEvent} event */
  function onStorage(event) {
    const local = options.getStorage();
    if (!local || event.storageArea !== local) return;
    if (event.key !== null && event.key !== PROFILE_STORAGE_KEY) return;
    syncProfileFromStorage();
  }

  function syncProfileFromStorage() {
    const allowed = profiles.map((p) => p.id);
    const loaded = loadProfile(options.getStorage(), allowed);
    selectProfile(loaded, false);
  }

  async function refreshSummary() {
    const reqId = ++summaryRequestId;
    renderDate(new Date());
    try {
      const res = await fetchFn("/api/topbar", { cache: "no-store" });
      if (destroyed || reqId !== summaryRequestId || !res.ok) return;
      const data = await res.json();
      if (destroyed || reqId !== summaryRequestId || !isValidTopbarResponse(data)) return;

      const readyBadge = formatBadgeCount(data.readyCount);
      readyCountEl.textContent = readyBadge;
      readyCountEl.hidden = readyBadge === "";
      readyLink.setAttribute(
        "aria-label",
        data.readyCount > 0
          ? `Ready to Send, ${data.readyCount} pending ${data.readyCount === 1 ? "packet" : "packets"}`
          : "Ready to Send",
      );

      const scanLabel = formatLastScanLabel(data.lastScanAt, new Date());
      if (scanLabel) {
        lastScanLink.textContent = scanLabel;
        lastScanLink.title = `Last scan recorded: ${data.lastScanAt}`;
        lastScanLink.hidden = false;
      } else {
        lastScanLink.textContent = "";
        lastScanLink.hidden = true;
      }

      const ivLabel = formatInterviewsLabel(data.upcomingInterviewsCount);
      if (ivLabel) {
        interviewsLink.textContent = ivLabel;
        const exact = `${data.upcomingInterviewsCount} upcoming ${data.upcomingInterviewsCount === 1 ? "interview" : "interviews"}`;
        interviewsLink.setAttribute("aria-label", exact);
        interviewsLink.title = data.nextInterview
          ? `Next: ${data.nextInterview.company} (${data.nextInterview.date})`
          : exact;
        interviewsLink.hidden = false;
      } else {
        interviewsLink.textContent = "";
        interviewsLink.hidden = true;
      }

      const nextProfiles = sanitizeProfiles(data.profiles);
      const changed =
        nextProfiles.length !== profiles.length ||
        nextProfiles.some((p, i) => p.id !== profiles[i]?.id || p.label !== profiles[i]?.label);
      if (changed) {
        const focusInside =
          doc.activeElement instanceof Node && profileSwitcher.contains(doc.activeElement);
        profiles = nextProfiles;
        const allowed = profiles.map((p) => p.id);
        const prevProfile = activeProfile;
        const storedProfile = loadProfile(options.getStorage(), allowed);
        if (storedProfile !== "all") {
          activeProfile = storedProfile;
        } else if (!allowed.includes(activeProfile)) {
          activeProfile = "all";
        }
        renderProfileButtons();
        if (activeProfile !== prevProfile) {
          cancelPendingSearch();
          setHighlightedIndex(-1);
          resultLinks = [];
          searchListboxEl.replaceChildren();
          searchListboxEl.hidden = true;
          if (searchOpen && searchInput.value.trim()) {
            void runSearch(searchInput.value);
          }
        }
        if (focusInside) {
          const escaped =
            typeof CSS !== "undefined" && typeof CSS.escape === "function"
              ? CSS.escape(activeProfile)
              : activeProfile.replace(/"/g, '\\"');
          const activeBtn = profileSwitcher.querySelector(`button[data-profile="${escaped}"]`);
          if (activeBtn instanceof HTMLButtonElement) activeBtn.focus();
        }
      }
    } catch {
      // Keep last known top bar summary on transient background errors.
    }
  }

  const accentObserver = new MutationObserver(() => {
    const next = normalizeAccent(doc.documentElement.getAttribute("data-accent"));
    if (next !== activeAccent) {
      syncAccent(next);
    }
  });
  accentObserver.observe(doc.documentElement, {
    attributes: true,
    attributeFilter: ["data-accent"],
  });

  profileSwitcher.addEventListener("keydown", onProfileKeyDown);
  accentTrigger.addEventListener("click", () => {
    setAccentOpen(!accentOpen);
  });
  accentWrap.addEventListener("focusout", (event) => {
    if (!accentOpen) return;
    const next = event.relatedTarget;
    if (next instanceof Node && accentWrap.contains(next)) return;
    setAccentOpen(false);
  });
  searchWrap.addEventListener("focusout", (event) => {
    const next = event.relatedTarget;
    if (next instanceof Node && searchWrap.contains(next)) return;
    closeSearchPopover();
  });
  searchInput.addEventListener("input", scheduleSearch);
  searchInput.addEventListener("focus", () => {
    updateSearchChrome();
    if (searchInput.value.trim() && !searchOpen) {
      void runSearch(searchInput.value);
    }
  });
  searchInput.addEventListener("blur", updateSearchChrome);
  searchInput.addEventListener("keydown", onSearchKeyDown);
  searchClearBtn.addEventListener("click", () => {
    searchInput.value = "";
    closeSearchPopover();
    updateSearchChrome();
    searchInput.focus();
  });

  doc.addEventListener("keydown", onGlobalKeyDown);
  doc.addEventListener("click", onDocumentClick);
  window.addEventListener("storage", onStorage);

  // Fit the desktop header to its actual content and the available width.
  // Tighten spacing first, then hide secondary status text, then use two rows.
  const header = profileSwitcher.closest("header.topbar");
  const shell = header?.closest(".shell") ?? null;
  const desktop = window.matchMedia("(min-width: 1201px)");
  let layoutFrame = 0;

  function headerFits() {
    if (!header) return true;
    const left = header.querySelector(".topbar-left");
    const right = header.querySelector(".topbar-right");
    const meta = header.querySelector(".topbar-meta");
    if (!left || !right || !meta) return true;
    if (profileSwitcher.scrollWidth > profileSwitcher.clientWidth + 1) return false;
    const items = [
      ...Array.from(left.children),
      ...Array.from(meta.children),
      ...Array.from(right.children).filter((item) => item !== meta),
    ].filter((item) => item.getBoundingClientRect().width > 0);
    const outer = header.getBoundingClientRect();
    const paddingRight = Number.parseFloat(window.getComputedStyle(header).paddingRight) || 0;
    let previousRight = outer.left;
    for (const item of items) {
      const rect = item.getBoundingClientRect();
      if (rect.left < previousRight - 1) return false;
      if (rect.right > outer.right - paddingRight + 1) return false;
      if (item !== profileSwitcher && item.scrollWidth > item.clientWidth + 2) return false;
      previousRight = rect.right;
    }
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    return leftRect.right <= rightRect.left + 1;
  }

  function fitHeader() {
    layoutFrame = 0;
    if (destroyed || !header || !shell) return;
    shell.removeAttribute("data-topbar-fit");
    if (!desktop.matches || header.getBoundingClientRect().width === 0) return;
    if (headerFits()) return;
    for (const mode of ["compact", "hide-date", "hide-scan"]) {
      shell.setAttribute("data-topbar-fit", mode);
      if (headerFits()) return;
    }
    shell.setAttribute("data-topbar-fit", "wrapped");
  }

  function scheduleHeaderFit() {
    if (destroyed || layoutFrame !== 0) return;
    layoutFrame = window.requestAnimationFrame(fitHeader);
  }

  const headerMutations = new MutationObserver(scheduleHeaderFit);
  const headerResize =
    typeof ResizeObserver === "function" ? new ResizeObserver(scheduleHeaderFit) : null;
  if (header && shell) {
    headerMutations.observe(header, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden"],
    });
    headerResize?.observe(header);
    window.addEventListener("resize", scheduleHeaderFit);
    void doc.fonts?.ready.then(scheduleHeaderFit);
    doc.fonts?.addEventListener("loadingdone", scheduleHeaderFit);
    scheduleHeaderFit();
  }

  renderDate(new Date());
  renderProfileButtons();
  buildAccentPopover();
  syncAccent(activeAccent);
  updateSearchChrome();
  void refreshSummary();

  return {
    refreshSummary,
    syncAccent,
    syncProfileFromStorage,
    closePopovers: (/** @type {{ keepFocusedSearch?: boolean }} */ closeOptions = {}) => {
      setAccentOpen(false);
      if (closeOptions.keepFocusedSearch && doc.activeElement === searchInput) return;
      closeSearchPopover();
    },
    getActiveProfile: () => activeProfile,
    destroy: () => {
      destroyed = true;
      headerMutations.disconnect();
      headerResize?.disconnect();
      window.removeEventListener("resize", scheduleHeaderFit);
      doc.fonts?.removeEventListener("loadingdone", scheduleHeaderFit);
      if (layoutFrame !== 0) window.cancelAnimationFrame(layoutFrame);
      cancelPendingSearch();
      accentObserver.disconnect();
      doc.removeEventListener("keydown", onGlobalKeyDown);
      doc.removeEventListener("click", onDocumentClick);
      window.removeEventListener("storage", onStorage);
    },
  };
}
