// @ts-check

/**
 * The shell: builds the menu from the registry, then shows the page the hash
 * names. Every element is made with the DOM API and textContent. Nothing is
 * built from HTML strings, and nothing sets an inline style, so the strict
 * Content-Security-Policy holds.
 */

import { createIcon } from "./icons.js";
import { DEFAULT_PAGE, NAV_ITEMS, pageIds } from "./nav.js";
import { renderOverview } from "./pages/overview.js";
import { hashFor, navState, pageFromHash } from "./router.js";

/** @typedef {import("./nav.js").PageId} PageId */

/** One renderer per page id. The type makes a missing renderer a typecheck error. */
/** @type {Readonly<Record<PageId, (doc: Document) => HTMLElement>>} */
const PAGES = Object.freeze({ overview: renderOverview });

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

buildNav();
window.addEventListener("hashchange", route);
route();
