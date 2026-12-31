// @ts-check

/**
 * The one list of pages. A page appears in the menu only when its pull
 * request adds it here, so the menu never shows a link to nothing.
 * Pure data, no DOM, so Node tests import it directly.
 */

/** @typedef {import("./icons.js").IconName} IconName */
/** @typedef {"overview" | "applications" | "interviews" | "mail" | "leads" | "ready" | "documents" | "answers" | "learn" | "platforms" | "websites" | "targeting" | "scans" | "tools" | "profile" | "settings"} PageId */
/**
 * @typedef {object} NavItem
 * @property {PageId} id Also the hash: #overview.
 * @property {string} label Shown under the icon and in the top bar.
 * @property {IconName} icon
 */

/** @type {readonly Readonly<NavItem>[]} */
export const NAV_ITEMS = Object.freeze([
  Object.freeze({ id: "overview", label: "War Room", icon: "overview" }),
  Object.freeze({ id: "applications", label: "Applications", icon: "applications" }),
  Object.freeze({ id: "interviews", label: "Interviews", icon: "interviews" }),
  Object.freeze({ id: "mail", label: "Email Sweep", icon: "mail" }),
  Object.freeze({ id: "leads", label: "Job Leads", icon: "leads" }),
  Object.freeze({ id: "ready", label: "Ready to Send", icon: "ready" }),
  Object.freeze({ id: "documents", label: "Documents", icon: "documents" }),
  Object.freeze({ id: "answers", label: "Answers", icon: "answers" }),
  Object.freeze({ id: "learn", label: "Learn", icon: "learn" }),
  Object.freeze({ id: "platforms", label: "Platforms", icon: "platforms" }),
  Object.freeze({ id: "websites", label: "Websites", icon: "websites" }),
  Object.freeze({ id: "targeting", label: "Targeting", icon: "targeting" }),
  Object.freeze({ id: "scans", label: "Scans", icon: "scans" }),
  Object.freeze({ id: "tools", label: "Tools", icon: "tools" }),
  Object.freeze({ id: "profile", label: "Profile", icon: "profile" }),
  Object.freeze({ id: "settings", label: "Settings", icon: "settings" }),
]);

/**
 * Where an empty or unknown hash lands. A plain annotation, not a cast, so a
 * typo here is a type error.
 * @type {PageId}
 */
export const DEFAULT_PAGE = "overview";

/** @returns {PageId[]} */
export function pageIds() {
  return NAV_ITEMS.map((item) => item.id);
}
