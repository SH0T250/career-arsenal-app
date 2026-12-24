// @ts-check

/**
 * Pure top bar state, formatting, validation, and profile persistence.
 * Zero DOM dependencies so Vitest imports and tests it directly in Node.
 */

export const PROFILE_STORAGE_KEY = "career-arsenal.profile";
export const PROFILE_CHANGE_EVENT = "career-arsenal:profile-change";
export const DEFAULT_PROFILE_ID = "all";
export const MAX_PROFILE_STORAGE_LENGTH = 64;

/**
 * @typedef {object} TopbarProfile
 * @property {string} id
 * @property {string} label
 * @property {string} description
 */

/**
 * @typedef {object} TopbarNextInterview
 * @property {string} id
 * @property {string} company
 * @property {string} role
 * @property {string} date
 * @property {string | null} time
 */

/**
 * @typedef {object} TopbarSummary
 * @property {true} ok
 * @property {number} readyCount
 * @property {number} upcomingInterviewsCount
 * @property {TopbarNextInterview | null} nextInterview
 * @property {string | null} lastScanAt
 * @property {TopbarProfile[]} profiles
 */

/**
 * @typedef {"application" | "lead" | "interview"} SearchResultKind
 */

/**
 * @typedef {object} SearchResultItem
 * @property {SearchResultKind} kind
 * @property {string} id
 * @property {string} title
 * @property {string} subtitle
 * @property {string} meta
 * @property {string} href
 */

/**
 * @typedef {object} SearchResponse
 * @property {true} ok
 * @property {string} query
 * @property {number} total
 * @property {SearchResultItem[]} items
 */

/**
 * @typedef {object} StorageLike
 * @property {(key: string) => string | null} getItem
 * @property {(key: string, value: string) => void} setItem
 */

/** @type {readonly Readonly<TopbarProfile>[]} */
export const DEFAULT_PROFILES = Object.freeze([
  Object.freeze({
    id: "all",
    label: "All",
    description: "Every tracked role across your search.",
  }),
  Object.freeze({
    id: "career",
    label: "Career",
    description: "Primary career search roles.",
  }),
  Object.freeze({
    id: "gigs",
    label: "Gigs",
    description: "Freelance, contract, and platform gigs.",
  }),
  Object.freeze({
    id: "coord",
    label: "Coord + AI",
    description: "Coordinator and entry AI implementation roles.",
  }),
]);

const EXCLUDED_PROFILE_RE = /^stack(?:ing|ability)?(?:[-_\s].*)?$/i;
const VALID_KINDS = new Set(["application", "lead", "interview"]);

/**
 * Returns true for excluded legacy profile ids or labels while allowing
 * legitimate engineering terms such as fullstack.
 *
 * @param {string} value
 * @returns {boolean}
 */
export function isExcludedProfile(value) {
  return typeof value === "string" && EXCLUDED_PROFILE_RE.test(value.trim());
}

/**
 * Normalizes a profile list, guaranteeing "All" is first and excluding legacy profiles.
 *
 * @param {unknown} raw
 * @returns {TopbarProfile[]}
 */
export function sanitizeProfiles(raw) {
  /** @type {Map<string, TopbarProfile>} */
  const byId = new Map();
  for (const item of DEFAULT_PROFILES) {
    byId.set(item.id, { ...item });
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = /** @type {{ id?: unknown, label?: unknown, description?: unknown }} */ (entry);
      const id = typeof obj.id === "string" ? obj.id.trim().toLowerCase() : "";
      const label = typeof obj.label === "string" ? obj.label.trim() : "";
      const description = typeof obj.description === "string" ? obj.description.trim() : "";
      if (!id || !label || id === DEFAULT_PROFILE_ID) continue;
      if (isExcludedProfile(id) || isExcludedProfile(label)) continue;
      const existing = byId.get(id);
      byId.set(id, {
        id: id.slice(0, 32),
        label: label.slice(0, 40),
        description: (description || existing?.description || "").slice(0, 240),
      });
    }
  }
  return [...byId.values()];
}

/**
 * @param {unknown} value
 * @param {readonly string[]} allowedIds
 * @returns {string}
 */
export function normalizeProfileId(value, allowedIds) {
  if (typeof value !== "string") return DEFAULT_PROFILE_ID;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed.length > MAX_PROFILE_STORAGE_LENGTH) return DEFAULT_PROFILE_ID;
  if (isExcludedProfile(trimmed)) return DEFAULT_PROFILE_ID;
  return allowedIds.includes(trimmed) ? trimmed : DEFAULT_PROFILE_ID;
}

/**
 * @param {Pick<StorageLike, "getItem"> | null | undefined} storage
 * @param {readonly string[]} allowedIds
 * @returns {string}
 */
export function loadProfile(storage, allowedIds) {
  if (!storage) return DEFAULT_PROFILE_ID;
  try {
    const raw = storage.getItem(PROFILE_STORAGE_KEY);
    return normalizeProfileId(raw, allowedIds);
  } catch {
    return DEFAULT_PROFILE_ID;
  }
}

/**
 * @param {Pick<StorageLike, "setItem"> | null | undefined} storage
 * @param {string} profileId
 * @param {readonly string[]} allowedIds
 * @returns {{ ok: boolean, profileId: string }}
 */
export function saveProfile(storage, profileId, allowedIds) {
  const normalized = normalizeProfileId(profileId, allowedIds);
  if (!storage) return { ok: false, profileId: normalized };
  try {
    storage.setItem(PROFILE_STORAGE_KEY, normalized);
    return { ok: true, profileId: normalized };
  } catch {
    return { ok: false, profileId: normalized };
  }
}

/**
 * Formats a count badge (empty at 0, capped at 99+ for display).
 *
 * @param {number} count
 * @returns {string}
 */
export function formatBadgeCount(count) {
  if (!Number.isFinite(count) || count <= 0) return "";
  const whole = Math.trunc(count);
  return whole > 99 ? "99+" : String(whole);
}

/**
 * Formats the short calendar date shown in the top bar (e.g., "Thu, Dec 24").
 *
 * @param {Date} [now]
 * @returns {string}
 */
export function formatTopbarDate(now = new Date()) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(now);
  } catch {
    return "";
  }
}

/**
 * Formats the last-scan timestamp into a compact, scannable label.
 *
 * @param {string | null | undefined} isoOrDate
 * @param {Date} [now]
 * @returns {string}
 */
export function formatLastScanLabel(isoOrDate, now = new Date()) {
  if (typeof isoOrDate !== "string") return "";
  const trimmed = isoOrDate.trim();
  if (!trimmed) return "";

  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const dt = new Date(year, month - 1, day);
    if (Number.isNaN(dt.getTime())) return "";
    const shortDate = new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
    }).format(dt);
    return `Scanned ${shortDate}`;
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return "";

  const diffMs = now.getTime() - parsedMs;
  if (diffMs >= 0 && diffMs < 60_000) return "Scanned just now";
  if (diffMs >= 60_000 && diffMs < 3_600_000) {
    const mins = Math.floor(diffMs / 60_000);
    return `Scanned ${mins}m ago`;
  }
  if (diffMs >= 3_600_000 && diffMs < 86_400_000) {
    const hours = Math.floor(diffMs / 3_600_000);
    return `Scanned ${hours}h ago`;
  }
  const shortDate = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
  }).format(new Date(parsedMs));
  return `Scanned ${shortDate}`;
}

/**
 * Formats the upcoming interviews pill text.
 *
 * @param {number} count
 * @returns {string}
 */
export function formatInterviewsLabel(count) {
  if (!Number.isFinite(count) || count <= 0) return "";
  const whole = Math.trunc(count);
  if (whole === 1) return "1 Interview";
  return `${formatBadgeCount(whole)} Interviews`;
}

/**
 * Returns a clean human label for a search result kind.
 *
 * @param {SearchResultKind} kind
 * @returns {string}
 */
export function searchKindLabel(kind) {
  if (kind === "application") return "Application";
  if (kind === "interview") return "Interview";
  return "Job Lead";
}

/**
 * Ensures a search result link is a safe same-page hash link.
 *
 * @param {unknown} href
 * @returns {string}
 */
export function safeInternalHash(href) {
  if (typeof href !== "string") return "#overview";
  const trimmed = href.trim();
  if (!trimmed.startsWith("#") || trimmed.length > 256) return "#overview";
  return trimmed;
}

/**
 * Runtime guard for GET /api/topbar JSON responses.
 *
 * @param {unknown} raw
 * @returns {raw is TopbarSummary}
 */
export function isValidTopbarResponse(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (obj.ok !== true) return false;
  if (
    typeof obj.readyCount !== "number" ||
    !Number.isInteger(obj.readyCount) ||
    obj.readyCount < 0
  ) {
    return false;
  }
  if (
    typeof obj.upcomingInterviewsCount !== "number" ||
    !Number.isInteger(obj.upcomingInterviewsCount) ||
    obj.upcomingInterviewsCount < 0
  ) {
    return false;
  }
  if (obj.lastScanAt !== null && typeof obj.lastScanAt !== "string") return false;
  if (!Array.isArray(obj.profiles)) return false;
  return true;
}

/**
 * Runtime guard for GET /api/search JSON responses.
 *
 * @param {unknown} raw
 * @returns {raw is SearchResponse}
 */
export function isValidSearchResponse(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (obj.ok !== true) return false;
  if (typeof obj.query !== "string") return false;
  if (typeof obj.total !== "number" || !Number.isInteger(obj.total) || obj.total < 0) return false;
  if (!Array.isArray(obj.items)) return false;
  for (const item of obj.items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const row = /** @type {Record<string, unknown>} */ (item);
    if (typeof row.kind !== "string" || !VALID_KINDS.has(row.kind)) return false;
    if (
      typeof row.id !== "string" ||
      typeof row.title !== "string" ||
      typeof row.subtitle !== "string" ||
      typeof row.meta !== "string" ||
      typeof row.href !== "string"
    ) {
      return false;
    }
  }
  return true;
}
