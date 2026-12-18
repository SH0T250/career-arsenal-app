// @ts-check

/**
 * The shell: builds the menu from the registry, then shows the page the hash
 * names. Every element is made with the DOM API and textContent. Nothing is
 * built from HTML strings, and nothing sets an inline style, so the strict
 * Content-Security-Policy holds.
 */

import { createIcon } from "./icons.js";
import { LIVE_REFRESH_EVENT, startLiveUpdates } from "./live.js";
import { DEFAULT_PAGE, NAV_ITEMS, pageIds } from "./nav.js";
import { renderOverview } from "./pages/overview.js";
import { renderSettings, syncSettingsRadios } from "./pages/settings.js";
import { hashFor, navState, pageFromHash } from "./router.js";
import { STORAGE_KEY, loadSettings } from "./settings-model.js";

/** @typedef {import("./nav.js").PageId} PageId */
/** @typedef {import("./settings-model.js").AccentId} AccentId */

/** One renderer per page id. The type makes a missing renderer a typecheck error. */
/** @type {Readonly<Record<PageId, (doc: Document) => HTMLElement>>} */
const PAGES = Object.freeze({
  overview: renderOverview,
  settings: renderSettings,
});

/**
 * @param {string} id
 * @returns {HTMLElement}
 */
function requireElement(id) {
  const element = document.getElementById(id);
  if (!element) throw new Error(`The page is missing #${id}.`);
  return element;
}

const navList = requireElement("nav-list");
const view = requireElement("view");
const main = requireElement("main");
const pageTitle = requireElement("page-title");
const skipLink = requireElement("skip-link");
const liveStatus = requireElement("live-status");
const liveStatusLabel = requireElement("live-status-label");
const refreshButtonEl = requireElement("refresh-button");
if (!(refreshButtonEl instanceof HTMLButtonElement)) {
  throw new Error("The page #refresh-button is not a button.");
}

/** @returns {Storage | null} */
function safeLocalStorage() {
  try {
    return window.localStorage;
  } catch {
    // Locked-down browsers throw when reading localStorage; fall back to Mint.
    return null;
  }
}

/** @returns {AccentId} */
function syncAccentFromStorage() {
  const { accent } = loadSettings(safeLocalStorage());
  document.documentElement.setAttribute("data-accent", accent);
  return accent;
}

function buildNav() {
  for (const item of NAV_ITEMS) {
    const li = document.createElement("li");
    const link = document.createElement("a");
    link.className = "rail-link";
    link.href = hashFor(item.id);
    link.setAttribute("data-page", item.id);
    const label = document.createElement("span");
    label.className = "rail-label";
    label.textContent = item.label;
    link.append(createIcon(document, item.icon), label);
    li.append(link);
    navList.append(li);
  }
}

function route() {
  const id = pageFromHash(window.location.hash, pageIds(), DEFAULT_PAGE);
  const hash = hashFor(id);
  // replaceState fixes the address without adding a history entry or firing hashchange again.
  if (window.location.hash !== hash) window.history.replaceState(null, "", hash);
  const item = NAV_ITEMS.find((entry) => entry.id === id);
  if (!item) throw new Error(`No menu entry for page ${id}.`);
  const label = item.label;
  view.replaceChildren(PAGES[id](document));
  /** @type {string[]} */
  const currentIds = navState(NAV_ITEMS, id)
    .filter((entry) => entry.current)
    .map((entry) => entry.id);
  for (const link of navList.querySelectorAll("a[data-page]")) {
    const page = link.getAttribute("data-page");
    if (page !== null && currentIds.includes(page)) {
      link.setAttribute("aria-current", "page");
    } else {
      link.removeAttribute("aria-current");
    }
  }
  pageTitle.textContent = label;
  document.title = `${label} | Career Arsenal`;
}

// The skip link moves focus instead of changing the hash, which the router owns.
skipLink.addEventListener("click", (event) => {
  event.preventDefault();
  main.focus();
});

window.addEventListener("storage", (event) => {
  const local = safeLocalStorage();
  if (!local || event.storageArea !== local) return;
  if (event.key !== null && event.key !== STORAGE_KEY) return;
  const previous = document.documentElement.getAttribute("data-accent");
  const accent = syncAccentFromStorage();
  syncSettingsRadios(view, accent, previous !== accent);
});

let pendingRefresh = false;

window.addEventListener(LIVE_REFRESH_EVENT, () => {
  // Defer re-rendering while keyboard focus is inside #view, then replay on focusout.
  // PR 4 pages are static; PR 5+ will update data panels in place to preserve scroll/input state.
  const active = document.activeElement;
  if (active instanceof Node && view.contains(active)) {
    pendingRefresh = true;
    return;
  }
  pendingRefresh = false;
  route();
});

view.addEventListener("focusout", (event) => {
  if (!pendingRefresh) return;
  const next = event.relatedTarget;
  if (next instanceof Node && view.contains(next)) return;
  pendingRefresh = false;
  route();
});

syncAccentFromStorage();
buildNav();
startLiveUpdates({
  statusEl: liveStatus,
  labelEl: liveStatusLabel,
  refreshButton: refreshButtonEl,
});
window.addEventListener("hashchange", route);
route();
