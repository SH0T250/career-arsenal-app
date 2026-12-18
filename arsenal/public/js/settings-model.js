// @ts-check

/**
 * Pure settings state and validation, with no DOM dependency so Node tests
 * import it directly. Saved in the browser's localStorage under STORAGE_KEY.
 * Any missing, unreadable, oversized, malformed or unknown value falls back
 * safely to Mint.
 */

export const STORAGE_KEY = "career-arsenal.settings";
/** Maximum accepted length of the stored JSON string, in UTF-16 code units. */
export const MAX_SETTINGS_LENGTH = 512;

/** @typedef {"mint" | "ice" | "amber" | "silver" | "red" | "blue"} AccentId */
/**
 * @typedef {object} AccentOption
 * @property {AccentId} id
 * @property {string} label
 * @property {string} description
 */
/**
 * @typedef {object} Settings
 * @property {AccentId} accent
 */
/**
 * @typedef {object} StorageLike
 * @property {(key: string) => string | null} getItem
 * @property {(key: string, value: string) => void} setItem
 * @property {(key: string) => void} removeItem
 */

/** @type {readonly Readonly<AccentOption>[]} */
export const ACCENTS = Object.freeze([
  Object.freeze({ id: "mint", label: "Mint", description: "Default War Room green" }),
  Object.freeze({ id: "ice", label: "Ice", description: "Crisp glacial cyan" }),
  Object.freeze({ id: "amber", label: "Amber", description: "Warm signal gold" }),
  Object.freeze({ id: "silver", label: "Silver", description: "Neutral brushed steel" }),
  Object.freeze({ id: "red", label: "Red", description: "Bright crimson coral" }),
  Object.freeze({ id: "blue", label: "Blue", description: "Electric cobalt blue" }),
]);

/** @type {AccentId} */
export const DEFAULT_ACCENT = "mint";

/** @type {Readonly<Settings>} */
export const DEFAULT_SETTINGS = Object.freeze({ accent: DEFAULT_ACCENT });

/** @returns {AccentId[]} */
export function accentIds() {
  return ACCENTS.map((item) => item.id);
}

/**
 * @param {unknown} value
 * @returns {value is AccentId}
 */
export function isAccentId(value) {
  return typeof value === "string" && ACCENTS.some((item) => item.id === value);
}

/**
 * @param {unknown} value
 * @returns {AccentId}
 */
export function normalizeAccent(value) {
  return isAccentId(value) ? value : DEFAULT_ACCENT;
}

/**
 * Parse a raw JSON string from storage. Rejects non-strings, oversized strings,
 * broken JSON, arrays, primitives, prototype-chain properties and unknown accents.
 *
 * @param {unknown} raw
 * @returns {Settings}
 */
export function parseSettings(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_SETTINGS_LENGTH) {
    return { accent: DEFAULT_ACCENT };
  }
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { accent: DEFAULT_ACCENT };
    }
    if (!Object.prototype.hasOwnProperty.call(parsed, "accent")) {
      return { accent: DEFAULT_ACCENT };
    }
    const candidate = /** @type {{ accent?: unknown }} */ (parsed).accent;
    return { accent: normalizeAccent(candidate) };
  } catch {
    return { accent: DEFAULT_ACCENT };
  }
}

/**
 * @param {Settings} settings
 * @returns {string}
 */
export function serializeSettings(settings) {
  return JSON.stringify({ accent: normalizeAccent(settings.accent) });
}

/**
 * @param {Pick<StorageLike, "getItem"> | null | undefined} storage
 * @returns {Settings}
 */
export function loadSettings(storage) {
  if (!storage) return { accent: DEFAULT_ACCENT };
  try {
    return parseSettings(storage.getItem(STORAGE_KEY));
  } catch {
    return { accent: DEFAULT_ACCENT };
  }
}

/**
 * @param {Pick<StorageLike, "setItem"> | null | undefined} storage
 * @param {Settings} settings
 * @returns {{ ok: boolean, settings: Settings }}
 */
export function saveSettings(storage, settings) {
  /** @type {Settings} */
  const clean = { accent: normalizeAccent(settings.accent) };
  if (!storage) return { ok: false, settings: clean };
  try {
    storage.setItem(STORAGE_KEY, serializeSettings(clean));
    return { ok: true, settings: clean };
  } catch {
    return { ok: false, settings: clean };
  }
}

/**
 * @param {Pick<StorageLike, "removeItem"> | null | undefined} storage
 * @returns {boolean}
 */
export function clearSettings(storage) {
  if (!storage) return false;
  try {
    storage.removeItem(STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}
