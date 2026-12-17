// @ts-check

/**
 * Hash routing as pure functions, so Node tests can run them without a
 * browser. The hash is input from the address bar: it is matched against a
 * fixed list and never used as HTML, a path or a selector.
 */

/** Longer than any page id. Anything over this is refused before matching. */
export const MAX_HASH_LENGTH = 64;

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
 * @param {string} id
 * @returns {string}
 */
export function hashFor(id) {
  return `#${id}`;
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
