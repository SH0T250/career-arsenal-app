// @ts-check

/**
 * The shell: builds the menu from the registry, then shows the page the hash
 * names. Every element is made with the DOM API and textContent. Nothing is
 * built from HTML strings, and nothing sets an inline style, so the strict
 * Content-Security-Policy holds.
 */

import { mountActionQueue } from "./action-queue.js";
import { showDemoModeChip } from "./demo-mode.js";
import { mountEditMode } from "./edit-mode.js";
import { createIcon } from "./icons.js";
import { LIVE_REFRESH_EVENT, startLiveUpdates } from "./live.js";
import { DEFAULT_PAGE, NAV_ITEMS, pageIds } from "./nav.js";
import { mountApplications } from "./pages/applications.js";
import { mountInterviews } from "./pages/interviews.js";
import { mountLeads } from "./pages/leads.js";
import { mountMail } from "./pages/mail.js";
import { mountOverview } from "./pages/overview.js";
import { mountProfile } from "./pages/profile.js";
import { mountAnswers } from "./pages/answers.js";
import { mountLearn } from "./pages/learn.js";
import { mountPlatforms } from "./pages/platforms.js";
import { mountWebsites } from "./pages/websites.js";
import { mountTargeting } from "./pages/targeting.js";
import { mountScans } from "./pages/scans.js";
import { mountTools } from "./pages/tools.js";
import { mountDocuments } from "./pages/documents.js";
import { mountReady } from "./pages/ready.js";
import { renderSettings, syncSettingsRadios } from "./pages/settings.js";
import { hashFor, navState, parseRoute } from "./router.js";
import { STORAGE_KEY, loadSettings } from "./settings-model.js";
import { mountTopbar } from "./topbar.js";

/** @typedef {import("./nav.js").PageId} PageId */
/** @typedef {import("./router.js").ParsedRoute<PageId>} ParsedPageRoute */
/** @typedef {import("./settings-model.js").AccentId} AccentId */

/**
 * @typedef {object} MountedPage
 * @property {PageId} id
 * @property {(route: ParsedPageRoute, approved?: boolean) => boolean | void} [onRoute]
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
const actionQueueHost = requireElement("action-queue-host");
const view = requireElement("view");
const main = requireElement("main");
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

// Every history entry this shell visits gets a small index in history.state, so a
// rejected Back or Forward can return to the entry the user was on with
// history.go() instead of pushing a duplicate entry on top of the stack.
const NAV_INDEX_KEY = "caNavIndex";
let currentNavIndex = 0;
let restoringHistory = false;
// Set by popstate just before the hashchange it causes, so route() can tell a
// Back or Forward traversal apart from a freshly pushed entry.
let traversalPending = false;
let acceptedSessionIndex = readSessionHistoryIndex();

/**
 * Position of the current entry in the browser's session history, when the
 * browser exposes it. Unlike stored indexes this is exact for every entry,
 * including entries created before this shell stamped indexes.
 * @returns {number | null}
 */
function readSessionHistoryIndex() {
  const nav = /** @type {{ currentEntry?: { index?: unknown } | null } | undefined} */ (
    Reflect.get(window, "navigation")
  );
  const entry = nav ? nav.currentEntry : null;
  const index = entry ? entry.index : undefined;
  return typeof index === "number" && index >= 0 ? index : null;
}

/** @returns {number | null} */
function readNavIndex() {
  const state = window.history.state;
  if (state !== null && typeof state === "object") {
    const value = /** @type {Record<string, unknown>} */ (state)[NAV_INDEX_KEY];
    if (typeof value === "number") return value;
  }
  return null;
}

/** @param {number} index */
function stampNavIndex(index) {
  const state = window.history.state;
  const base = state !== null && typeof state === "object" ? state : {};
  window.history.replaceState({ ...base, [NAV_INDEX_KEY]: index }, "");
}

// Keep an index stored before a reload so older entries keep their positions.
{
  const storedIndex = readNavIndex();
  if (storedIndex === null) stampNavIndex(0);
  else currentNavIndex = storedIndex;
}

/**
 * Undoes a navigation the page refused. entryIndex is the index stored on the
 * entry the refused navigation landed on (null when it has none).
 *
 * @param {number | null} entryIndex
 * @param {number | null} landedSessionIndex
 * @param {boolean} wasTraversal
 */
function undoRejectedNavigation(entryIndex, landedSessionIndex, wasTraversal) {
  /** @type {number} */
  let delta;
  if (landedSessionIndex !== null && acceptedSessionIndex !== null) {
    // Exact distance, even when the landed entry has no stored index.
    delta = acceptedSessionIndex - landedSessionIndex;
  } else if (entryIndex === null) {
    if (wasTraversal) {
      // An entry without a stored index whose distance is unknown. Going back a
      // guessed distance could land elsewhere, and adding an entry would change
      // the stack. Restore the accepted address on this entry instead, so the
      // address and the editor stay together.
      window.history.replaceState(
        window.history.state,
        "",
        acceptedHash || window.location.pathname,
      );
      return;
    }
    // A freshly pushed entry sits one step after the entry the user was on.
    delta = -1;
  } else {
    delta = currentNavIndex - entryIndex;
  }
  if (delta === 0 || window.location.hash === acceptedHash) return;
  restoringHistory = true;
  window.history.go(delta);
  // If the traversal never lands (out of range), do not swallow the next navigation.
  window.setTimeout(() => {
    restoringHistory = false;
  }, 500);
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

/** @param {number} count */
function setAnswersBadge(count) {
  const badge = document.getElementById("nbAnswers");
  if (!badge) return;
  if (count > 0) {
    badge.textContent = String(count);
    badge.hidden = false;
  } else {
    badge.textContent = "";
    badge.hidden = true;
  }
}

async function refreshAnswersBadge() {
  try {
    const res = await fetch("/api/status", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    if (typeof data?.answersOpenCount === "number") {
      setAnswersBadge(data.answersOpenCount);
    }
    if (data?.editReady === true) {
      editMode.enableLayoutSync();
    }
  } catch {
    // Ignore transient errors on background badge refresh.
  }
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
    if (item.id === "answers") {
      const badge = document.createElement("span");
      badge.className = "rail-badge";
      badge.id = "nbAnswers";
      badge.hidden = true;
      link.append(badge);
    }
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
      onRoute: (next, approved = false) =>
        controller.onRoute(
          { detailId: next.detailId, invalidDetail: next.invalidDetail },
          approved,
        ),
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
      canLeave: () => (controller.canLeave ? controller.canLeave() : true),
    };
  }
  if (parsed.page === "interviews") {
    const controller = mountInterviews(document);
    view.replaceChildren(controller.element);
    return {
      id: "interviews",
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
    };
  }
  if (parsed.page === "mail") {
    const controller = mountMail(document, {
      initialTab: parsed.mailTab ?? "action",
      onNavigateHash: (hash) => {
        window.location.hash = hash;
      },
    });
    view.replaceChildren(controller.element);
    return {
      id: "mail",
      onRoute: (next) => controller.onRoute(next.mailTab),
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
    };
  }
  if (parsed.page === "leads") {
    const controller = mountLeads(document, {
      initialTab: parsed.leadsTab ?? "postings",
      onNavigateHash: (hash) => {
        window.location.hash = hash;
      },
    });
    view.replaceChildren(controller.element);
    return {
      id: "leads",
      onRoute: (next) => controller.onRoute(next.leadsTab),
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
    };
  }
  if (parsed.page === "ready") {
    const controller = mountReady(document);
    view.replaceChildren(controller.element);
    return {
      id: "ready",
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
    };
  }
  if (parsed.page === "documents") {
    const controller = mountDocuments(document);
    view.replaceChildren(controller.element);
    return {
      id: "documents",
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
    };
  }
  if (parsed.page === "answers") {
    const controller = mountAnswers(document, {
      onOpenCountChange: (count) => setAnswersBadge(count),
    });
    view.replaceChildren(controller.element);
    return {
      id: "answers",
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
    };
  }
  if (parsed.page === "learn") {
    const controller = mountLearn(document);
    view.replaceChildren(controller.element);
    return {
      id: "learn",
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
    };
  }
  if (parsed.page === "scans") {
    const controller = mountScans(document);
    view.replaceChildren(controller.element);
    return {
      id: "scans",
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
    };
  }
  if (parsed.page === "tools") {
    const controller = mountTools(document);
    view.replaceChildren(controller.element);
    return {
      id: "tools",
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
    };
  }
  if (parsed.page === "platforms") {
    const controller = mountPlatforms(document);
    view.replaceChildren(controller.element);
    return {
      id: "platforms",
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
    };
  }
  if (parsed.page === "websites") {
    const controller = mountWebsites(document);
    view.replaceChildren(controller.element);
    return {
      id: "websites",
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
    };
  }
  if (parsed.page === "targeting") {
    const controller = mountTargeting(document);
    view.replaceChildren(controller.element);
    return {
      id: "targeting",
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
      canLeave: () => controller.canLeave(),
    };
  }
  if (parsed.page === "profile") {
    const controller = mountProfile(document, {
      initialTab: parsed.profileTab ?? "summary",
      onNavigateHash: (hash) => {
        window.location.hash = hash;
      },
    });
    view.replaceChildren(controller.element);
    return {
      id: "profile",
      onRoute: (next) => controller.onRoute(next.profileTab),
      onRefresh: () => controller.onRefresh(),
      destroy: () => controller.destroy(),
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
  const wasTraversal = traversalPending;
  traversalPending = false;
  const landedSessionIndex = readSessionHistoryIndex();
  if (restoringHistory) {
    restoringHistory = false;
    // Stamp the entry we returned to, so it is never mistaken for a new push.
    if (readNavIndex() === null) stampNavIndex(currentNavIndex);
    acceptedHash = window.location.hash;
    if (landedSessionIndex !== null) acceptedSessionIndex = landedSessionIndex;
    return;
  }
  const landedNavIndex = readNavIndex();
  // Some browsers fire popstate for new fragment entries too, so when the
  // session position is known, an entry one step after the accepted one is
  // treated as a fresh push. An older entry reached by Back or Forward is not.
  const freshPush =
    landedSessionIndex !== null && acceptedSessionIndex !== null
      ? landedSessionIndex === acceptedSessionIndex + 1
      : !wasTraversal;
  const defaultPage = window.location.pathname === "/ready" ? "ready" : DEFAULT_PAGE;
  const parsed = parseRoute(window.location.hash, pageIds(), defaultPage);
  // Stamping and canonicalizing rewrite the landed entry, so both wait until
  // the navigation is accepted. A refused Back or Forward then leaves an older
  // entry's stored index and address exactly as they were.
  const stampIfFreshPush = () => {
    if (landedNavIndex === null && freshPush) {
      // A freshly pushed entry sits one step after the entry the user was on,
      // even when abandoned forward entries left gaps in older numbering.
      stampNavIndex(currentNavIndex + 1);
    }
  };
  const canonicalizeHash = () => {
    // replaceState fixes the address without adding a history entry or firing hashchange again.
    if (window.location.hash !== parsed.hash) {
      window.history.replaceState(window.history.state, "", parsed.hash);
    }
  };
  const item = NAV_ITEMS.find((entry) => entry.id === parsed.page);
  if (!item) throw new Error(`No menu entry for page ${parsed.page}.`);
  const label = item.label;

  if (activePage !== null && activePage.id === parsed.page && activePage.onRoute) {
    // Carry a leave approval from the rail click through, so a same-page link
    // (Applications while a detail is open) asks only once.
    const sameApproved = approvedLeaveTarget === parsed.page;
    approvedLeaveTarget = null;
    if (activePage.onRoute(parsed, sameApproved) === false) {
      undoRejectedNavigation(landedNavIndex, landedSessionIndex, wasTraversal);
      return;
    }
  } else {
    const alreadyApproved = approvedLeaveTarget === parsed.page;
    approvedLeaveTarget = null;
    if (!alreadyApproved && activePage?.canLeave && !activePage.canLeave()) {
      const stay = acceptedHash;
      if (typeof stay === "string" && window.location.hash !== stay) {
        // Return to the history entry the user was on, keeping Back and
        // Forward exactly as they were before the refused navigation.
        undoRejectedNavigation(landedNavIndex, landedSessionIndex, wasTraversal);
      }
      return;
    }
    if (activePage?.destroy) activePage.destroy();
    activePage = mountPage(parsed);
  }
  const prevAcceptedHash = acceptedHash;
  stampIfFreshPush();
  canonicalizeHash();
  acceptedHash = window.location.hash;
  currentNavIndex = readNavIndex() ?? currentNavIndex;
  if (landedSessionIndex !== null) acceptedSessionIndex = landedSessionIndex;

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
  const hashChanged = acceptedHash !== prevAcceptedHash;
  document.title = `${label} | Career Arsenal`;
  // A late hashchange from opening a search result must not cancel a new search
  // the user already started typing in the focused search box.
  if (hashChanged) topbar.closePopovers({ keepFocusedSearch: true });
  actionQueue.onPageChange(parsed.page);
  revealCurrentDockLink();
}

/**
 * On the phone bottom dock the nav scrolls sideways. Keep the current page's
 * link in view, the way the live dashboard dock does.
 */
function revealCurrentDockLink() {
  const currentLink = navList.querySelector('a[aria-current="page"]');
  const rail = navList.parentElement;
  if (!(currentLink instanceof HTMLElement) || !rail) return;
  if (rail.scrollWidth <= rail.clientWidth) return;
  // Never scroll a link the keyboard user is on out of view during a refresh.
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && rail.contains(focused) && focused !== currentLink) return;
  const linkBox = currentLink.getBoundingClientRect();
  const railBox = rail.getBoundingClientRect();
  if (linkBox.left < railBox.left || linkBox.right > railBox.right) {
    rail.scrollLeft += linkBox.left - railBox.left - (railBox.width - linkBox.width) / 2;
  }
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
    // Clear approval on the next tick only if the address did not change, so it
    // can never remain stale, and never disappears before hashchange runs.
    window.setTimeout(() => {
      if (approvedLeaveTarget === nextPage && window.location.hash !== targetHash) {
        approvedLeaveTarget = null;
      }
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
  topbar.syncAccent(accent);
  syncSettingsRadios(view, accent, previous !== accent);
});

let pendingRefresh = false;

window.addEventListener(LIVE_REFRESH_EVENT, () => {
  void topbar.refreshSummary();
  actionQueue.onRefresh();
  editMode.onRefresh();
  if (activePage?.id !== "answers") void refreshAnswersBadge();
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
const topbar = mountTopbar(document, {
  getStorage: safeLocalStorage,
  onAccentChange: (accent) => {
    syncSettingsRadios(view, accent, false);
  },
  onNavigateHash: (hash) => {
    window.location.hash = hash;
  },
});
buildNav();
const actionQueue = mountActionQueue(document, { initialPage: DEFAULT_PAGE });
actionQueueHost.replaceChildren(actionQueue.element);
const editMode = mountEditMode(document, {
  onMutate: () => {
    window.dispatchEvent(new Event(LIVE_REFRESH_EVENT));
  },
});
startLiveUpdates({
  statusEl: liveStatus,
  labelEl: liveStatusLabel,
  refreshButton: refreshButtonEl,
});
// A history jump between two entries with the same fragment fires popstate but
// no hashchange. Track the entry index so a later refused Back uses the right step.
window.addEventListener("popstate", () => {
  if (window.location.hash !== acceptedHash) {
    traversalPending = true;
    return;
  }
  const index = readNavIndex();
  if (index !== null) currentNavIndex = index;
  const sessionIndex = readSessionHistoryIndex();
  if (sessionIndex !== null) acceptedSessionIndex = sessionIndex;
});
window.addEventListener("hashchange", route);
route();
void refreshAnswersBadge();

void showDemoModeChip(document);
