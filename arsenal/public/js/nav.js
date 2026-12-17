// @ts-check

/**
 * The one list of pages. A page appears in the menu only when its pull
 * request adds it here, so the menu never shows a link to nothing.
 * Pure data, no DOM, so Node tests import it directly.
 */

/** @typedef {import("./icons.js").IconName} IconName */
/** @typedef {"overview"} PageId */
/**
 * @typedef {object} NavItem
 * @property {PageId} id Also the hash: #overview.
 * @property {string} label Shown under the icon and in the top bar.
 * @property {IconName} icon
 */

/** @type {readonly NavItem[]} */
export const NAV_ITEMS = Object.freeze([
  Object.freeze({ id: /** @type {PageId} */ ("overview"), label: "Overview", icon: "overview" }),
]);

/** Where an empty or unknown hash lands. */
export const DEFAULT_PAGE = /** @type {PageId} */ ("overview");

/** @returns {PageId[]} */
export function pageIds() {
  return NAV_ITEMS.map((item) => item.id);
}
