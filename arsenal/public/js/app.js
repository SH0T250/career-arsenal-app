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
import { mountApplications } from "./pages/applications.js";
import { mountOverview } from "./pages/overview.js";
import { renderSettings, syncSettingsRadios } from "./pages/settings.js";
import { hashFor, navState, parseRoute } from "./router.js";
import { STORAGE_KEY, loadSettings } from "./settings-model.js";

/** @typedef {import("./nav.js").PageId} PageId */
/** @typedef {import("./router.js").ParsedRoute<PageId>} ParsedPageRoute */
/** @typedef {import("./settings-model.js").AccentId} AccentId */

/**
 * @typedef {object} MountedPage
 * @property {PageId} id
 * @property {(route: ParsedPageRoute) => void} [onRoute]
 * @property {() => void} [onRefresh]
 * @property {() => void} [destroy]
 * @property {() => boolean} [canLeave]
 */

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

/** @type {MountedPage | null} */
let activePage = null;
let acceptedHash = window.location.hash;
/** @type {string | null} */
let approvedLeaveTarget = null;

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

/**
 * @param {ParsedPageRoute} parsed
 * @returns {MountedPage}
 */
function mountPage(parsed) {
  if (parsed.page === "applications") {
    const controller = mountApplications(document, {
      initialDetailId: parsed.detailId,
      initialInvalidDetail: parsed.invalidDetail,
      onNavigateHash: (hash) => {
        window.location.hash = hash;
      },
    });
    view.replaceChildren(controller.element);
    return {
      id: "applications",
      onRoute: (next) =>
        controller.onRoute({ detailId: next.detailId, invalidDetail: next.invalidDetail }),
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
      canLeave: () => (controller.canLeave ? controller.canLeave() : true),
    };
  }
  if (parsed.page === "settings") {
    view.replaceChildren(renderSettings(document));
    return { id: "settings" };
  }
  const controller = mountOverview(document);
  view.replaceChildren(controller.element);
  return {
    id: "overview",
    onRefresh: () => controller.onRefresh(),
    destroy: () => controller.destroy(),
  };
}

function route() {
  const parsed = parseRoute(window.location.hash, pageIds(), DEFAULT_PAGE);
  // replaceState fixes the address without adding a history entry or firing hashchange again.
  if (window.location.hash !== parsed.hash) window.history.replaceState(null, "", parsed.hash);
  const item = NAV_ITEMS.find((entry) => entry.id === parsed.page);
  if (!item) throw new Error(`No menu entry for page ${parsed.page}.`);
  const label = item.label;

  if (activePage !== null && activePage.id === parsed.page && activePage.onRoute) {
    approvedLeaveTarget = null;
    activePage.onRoute(parsed);
  } else {
    const alreadyApproved = approvedLeaveTarget === parsed.page;
    approvedLeaveTarget = null;
    if (!alreadyApproved && activePage?.canLeave && !activePage.canLeave()) {
      const stay = acceptedHash;
      if (typeof stay === "string" && window.location.hash !== stay) {
        // pushState restores the active hash without overwriting the previous
        // history entry (such as the Applications list when Back was pressed).
        window.history.pushState(null, "", stay);
      }
      return;
    }
    if (activePage?.destroy) activePage.destroy();
    activePage = mountPage(parsed);
  }
  acceptedHash = window.location.hash;

  /** @type {string[]} */
  const currentIds = navState(NAV_ITEMS, parsed.page)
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

// Guard app-owned sidebar/dock link clicks BEFORE the hash changes so a
// declined leave never leaves the rejected page in browser history.
navList.addEventListener("click", (event) => {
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
  const link = event.target instanceof Element ? event.target.closest("a[data-page]") : null;
  if (link === null) return;
  const nextPage = link.getAttribute("data-page");
  const targetHash = link.getAttribute("href");
  if (nextPage === null || activePage === null) return;
  // Also guard same-page rail links (e.g. clicking Applications while editing a detail row).
  if (activePage.id === nextPage && targetHash === window.location.hash) return;
  if (activePage.canLeave) {
    if (!activePage.canLeave()) {
      event.preventDefault();
      return;
    }
    approvedLeaveTarget = nextPage;
    // Clear approval on next tick so it can never remain stale if navigation does not occur.
    window.setTimeout(() => {
      if (approvedLeaveTarget === nextPage) approvedLeaveTarget = null;
    }, 0);
  }
});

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
  // Pages that opt into in-place refresh update their data without tearing down
  // inputs, scroll position, or keyboard focus.
  if (activePage?.onRefresh) {
    pendingRefresh = false;
    activePage.onRefresh();
    return;
  }
  // Static pages defer re-rendering while keyboard focus is inside #view.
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
