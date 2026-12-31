// @ts-check

/**
 * Hash routing as pure functions, so Node tests can run them without a
 * browser. The hash is input from the address bar: it is matched against a
 * fixed list and never used as HTML, a path or a selector.
 */

import { DEFAULT_LEAD_TAB, hashForLeadTab, isValidLeadTab } from "./leads-model.js";
import { DEFAULT_MAIL_TAB, hashForMailTab, isValidMailTab } from "./mail-model.js";
import { DEFAULT_PROFILE_TAB, hashForProfileTab, isValidProfileTab } from "./profile-model.js";

/** @typedef {import("./leads-model.js").LeadTabId} LeadTabId */
/** @typedef {import("./mail-model.js").MailTabId} MailTabId */
/** @typedef {import("./profile-model.js").ProfileTabId} ProfileTabId */

/** Longer than any page id or application route. Anything over this is refused before matching. */
export const MAX_HASH_LENGTH = 64;

/**
 * Stable application id: a positive integer (up to 16 digits), or "num~hash"
 * for duplicate tracker numbers, with an optional "~n" tie-breaker.
 * Matches arsenal/src/applications/query.ts.
 */
export const APPLICATION_ID_RE = /^[1-9]\d{0,15}(?:~[0-9a-f]{12}(?:~[1-9]\d{0,5})?)?$/;

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidApplicationId(value) {
  return typeof value === "string" && value.length <= 40 && APPLICATION_ID_RE.test(value);
}

/**
 * The known page a hash names, or the fallback for an empty, unknown, or
 * oversized hash. Matching is exact: "#Overview" is not "#overview".
 *
 * @template {string} T
 * @param {unknown} hash
 * @param {readonly T[]} known
 * @param {T} fallback
 * @returns {T}
 */
export function pageFromHash(hash, known, fallback) {
  if (typeof hash !== "string" || hash.length > MAX_HASH_LENGTH) return fallback;
  const id = hash.startsWith("#") ? hash.slice(1) : hash;
  return known.find((page) => page === id) ?? fallback;
}

/**
 * @template {string} T
 * @typedef {object} ParsedRoute
 * @property {T} page
 * @property {string | null} detailId Selected application id, or null.
 * @property {boolean} invalidDetail True when an applications/<segment> hash is not a valid id.
 * @property {ProfileTabId | null} profileTab Selected profile tab when page is "profile", or null.
 * @property {LeadTabId | null} leadsTab Selected job leads tab when page is "leads", or null.
 * @property {MailTabId | null} mailTab Selected email sweep tab when page is "mail", or null.
 * @property {string} hash Canonical hash to reflect in the address bar.
 */

/**
 * Parses a location hash into a known page plus an optional application detail
 * id (#applications/<id>) or profile tab (#profile/<tab>). Unknown pages,
 * oversized hashes, and nested paths on other pages fall back to the default
 * page. An invalid segment under #applications/<segment> stays on the
 * applications page so the detail panel can show a clean not-found state.
 *
 * @template {string} T
 * @param {unknown} hash
 * @param {readonly T[]} known
 * @param {T} fallback
 * @returns {ParsedRoute<T>}
 */
export function parseRoute(hash, known, fallback) {
  if (typeof hash !== "string" || hash.length > MAX_HASH_LENGTH) {
    return {
      page: fallback,
      detailId: null,
      invalidDetail: false,
      profileTab: fallback === "profile" ? DEFAULT_PROFILE_TAB : null,
      leadsTab: fallback === "leads" ? DEFAULT_LEAD_TAB : null,
      mailTab: fallback === "mail" ? DEFAULT_MAIL_TAB : null,
      hash: hashFor(fallback),
    };
  }
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const exact = known.find((page) => page === raw);
  if (exact !== undefined) {
    return {
      page: exact,
      detailId: null,
      invalidDetail: false,
      profileTab: exact === "profile" ? DEFAULT_PROFILE_TAB : null,
      leadsTab: exact === "leads" ? DEFAULT_LEAD_TAB : null,
      mailTab: exact === "mail" ? DEFAULT_MAIL_TAB : null,
      hash: hashFor(exact),
    };
  }
  const appsPage = known.find((page) => page === "applications");
  if (appsPage !== undefined && raw.startsWith("applications/")) {
    const rest = raw.slice("applications/".length);
    if (rest === "") {
      return {
        page: appsPage,
        detailId: null,
        invalidDetail: false,
        profileTab: null,
        leadsTab: null,
        mailTab: null,
        hash: hashFor(appsPage),
      };
    }
    if (isValidApplicationId(rest)) {
      return {
        page: appsPage,
        detailId: rest,
        invalidDetail: false,
        profileTab: null,
        leadsTab: null,
        mailTab: null,
        hash: hashForApplication(rest),
      };
    }
    // Single path segment with no whitespace or control characters: show not-found in panel.
    if (!rest.includes("/") && /^[\x21-\x7e]{1,40}$/.test(rest)) {
      return {
        page: appsPage,
        detailId: rest,
        invalidDetail: true,
        profileTab: null,
        leadsTab: null,
        mailTab: null,
        hash: `#applications/${rest}`,
      };
    }
  }
  const profilePage = known.find((page) => page === "profile");
  if (profilePage !== undefined && raw.startsWith("profile/")) {
    const rest = raw.slice("profile/".length);
    if (isValidProfileTab(rest)) {
      return {
        page: profilePage,
        detailId: null,
        invalidDetail: false,
        profileTab: rest,
        leadsTab: null,
        mailTab: null,
        hash: hashForProfileTab(rest),
      };
    }
    return {
      page: profilePage,
      detailId: null,
      invalidDetail: false,
      profileTab: DEFAULT_PROFILE_TAB,
      leadsTab: null,
      mailTab: null,
      hash: hashFor(profilePage),
    };
  }
  const leadsPage = known.find((page) => page === "leads");
  if (leadsPage !== undefined && raw.startsWith("leads/")) {
    const rest = raw.slice("leads/".length);
    if (isValidLeadTab(rest)) {
      return {
        page: leadsPage,
        detailId: null,
        invalidDetail: false,
        profileTab: null,
        leadsTab: rest,
        mailTab: null,
        hash: hashForLeadTab(rest),
      };
    }
    return {
      page: leadsPage,
      detailId: null,
      invalidDetail: false,
      profileTab: null,
      leadsTab: DEFAULT_LEAD_TAB,
      mailTab: null,
      hash: hashFor(leadsPage),
    };
  }
  const mailPage = known.find((page) => page === "mail");
  if (mailPage !== undefined && raw.startsWith("mail/")) {
    const rest = raw.slice("mail/".length);
    if (isValidMailTab(rest)) {
      return {
        page: mailPage,
        detailId: null,
        invalidDetail: false,
        profileTab: null,
        leadsTab: null,
        mailTab: rest,
        hash: hashForMailTab(rest),
      };
    }
    return {
      page: mailPage,
      detailId: null,
      invalidDetail: false,
      profileTab: null,
      leadsTab: null,
      mailTab: DEFAULT_MAIL_TAB,
      hash: hashFor(mailPage),
    };
  }
  return {
    page: fallback,
    detailId: null,
    invalidDetail: false,
    profileTab: fallback === "profile" ? DEFAULT_PROFILE_TAB : null,
    leadsTab: fallback === "leads" ? DEFAULT_LEAD_TAB : null,
    mailTab: fallback === "mail" ? DEFAULT_MAIL_TAB : null,
    hash: hashFor(fallback),
  };
}

/**
 * @param {string} id
 * @returns {string}
 */
export function hashFor(id) {
  return `#${id}`;
}

/**
 * @param {string} id
 * @returns {string}
 */
export function hashForApplication(id) {
  return `#applications/${id}`;
}

/**
 * Which menu entries are current. Exactly one is, when current is a known id.
 *
 * @template {string} T
 * @param {readonly { id: T }[]} items
 * @param {T} current
 * @returns {{ id: T, current: boolean }[]}
 */
export function navState(items, current) {
  return items.map((item) => ({ id: item.id, current: item.id === current }));
}
