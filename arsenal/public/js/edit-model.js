// @ts-check

/**
 * Pure helpers for the Edit mode drawer, shared by edit-mode.js, overview.js,
 * and unit tests.
 */

export const MAX_PANEL_TITLE_LENGTH = 60;
export const MAX_TOOL_NOTE_LENGTH = 200;

export const DRAWER_WIDTH = Object.freeze({
  min: 340,
  def: 440,
  max: 960,
  step: 20,
  maxVw: 0.85,
  sheetMaxVw: 960,
  railWidth: 84,
  contentGap: 28,
  reservedPage: 320,
  key: "career-arsenal.editDrawerWidth",
});

/** @typedef {"hero" | "kpis" | "attention" | "breakdown" | "activity"} WarroomPanelId */
/** @typedef {"hero" | "kpis" | "main" | "side"} WarroomPanelGroup */

/**
 * @typedef {object} WarroomPanelMeta
 * @property {WarroomPanelId} id
 * @property {string} name
 * @property {WarroomPanelGroup} group
 * @property {string | null} defaultTitle
 */

/**
 * @typedef {object} ResolvedWarroomPanel
 * @property {WarroomPanelId} id
 * @property {string} name
 * @property {WarroomPanelGroup} group
 * @property {number} order
 * @property {boolean} hidden
 * @property {string | null} title
 * @property {string | null} defaultTitle
 */

/**
 * @typedef {object} EditHistoryItem
 * @property {string} id
 * @property {string} at
 * @property {string} file
 * @property {string} label
 * @property {boolean} undone
 */

/**
 * @typedef {object} EditStatePayload
 * @property {true} ok
 * @property {{ version: 1, panels: Record<string, { title?: string, hidden?: boolean, order?: number }> }} layout
 * @property {Record<string, string>} followups
 * @property {EditHistoryItem[]} history
 * @property {{ id: string, label: string } | null} [nextUndo]
 */

/** @type {readonly WarroomPanelMeta[]} */
export const WARROOM_PANELS = Object.freeze([
  { id: "hero", name: "Overview header", group: "hero", defaultTitle: null },
  { id: "kpis", name: "Key numbers", group: "kpis", defaultTitle: null },
  { id: "attention", name: "Needs attention", group: "main", defaultTitle: "Needs attention" },
  {
    id: "breakdown",
    name: "Pipeline breakdown",
    group: "side",
    defaultTitle: "Pipeline breakdown",
  },
  { id: "activity", name: "Recent activity", group: "side", defaultTitle: "Recent activity" },
]);

/** @type {Readonly<Record<WarroomPanelGroup, string>>} */
export const PANEL_GROUP_LABELS = Object.freeze({
  hero: "Top of the page",
  kpis: "Key numbers row",
  main: "Main column",
  side: "Side column",
});

/** @type {ReadonlyArray<readonly [string, string]>} */
export const EDIT_TABS = Object.freeze([
  ["panels", "Panels"],
  ["tools", "Tools"],
  ["row", "Job row"],
  ["history", "Recent edits"],
]);

/**
 * Clamps a drawer width in pixels to [min, min(max, floor(vw * maxVw))].
 * @param {unknown} raw
 * @param {number} [vw]
 * @returns {number}
 */
export function clampDrawerWidth(
  raw,
  vw = typeof window !== "undefined" && typeof window.innerWidth === "number"
    ? window.innerWidth
    : 1440,
) {
  const maxByVw = Math.max(DRAWER_WIDTH.min, Math.floor(vw * DRAWER_WIDTH.maxVw));
  // On desktop the drawer sits beside the rail, so also leave a usable page column.
  const maxBesidePage =
    vw > DRAWER_WIDTH.sheetMaxVw
      ? vw - DRAWER_WIDTH.railWidth - DRAWER_WIDTH.contentGap - DRAWER_WIDTH.reservedPage
      : Number.POSITIVE_INFINITY;
  const max = Math.max(DRAWER_WIDTH.min, Math.min(DRAWER_WIDTH.max, maxByVw, maxBesidePage));
  const n = Number(raw);
  if (!Number.isFinite(n)) return Math.min(DRAWER_WIDTH.def, max);
  return Math.round(Math.min(max, Math.max(Math.min(DRAWER_WIDTH.min, max), n)));
}

/**
 * Snaps a drawer width to the nearest 20 px CSS step so the drawer needs zero
 * inline styles under strict CSP.
 * @param {unknown} raw
 * @param {number} [vw]
 * @returns {number}
 */
export function snapDrawerWidth(raw, vw) {
  const clamped = clampDrawerWidth(raw, vw);
  const snapped = Math.round(clamped / DRAWER_WIDTH.step) * DRAWER_WIDTH.step;
  const result = clampDrawerWidth(snapped, vw);
  if (result !== snapped) {
    // The viewport cap is not on a 20 px step; use the largest supported step
    // at or below it so a matching data-ed-w CSS rule always exists.
    const floored = Math.floor(result / DRAWER_WIDTH.step) * DRAWER_WIDTH.step;
    return Math.max(Math.min(DRAWER_WIDTH.min, result), floored);
  }
  return result;
}

/**
 * Resolves a saved War Room layout into one entry per known panel.
 * @param {unknown} saved
 * @returns {Record<WarroomPanelId, ResolvedWarroomPanel>}
 */
export function resolveWarroomLayout(saved) {
  const rec =
    saved && typeof saved === "object" && !Array.isArray(saved)
      ? /** @type {Record<string, unknown>} */ (saved)
      : null;
  const rawPanels =
    rec && rec.panels && typeof rec.panels === "object" && !Array.isArray(rec.panels)
      ? /** @type {Record<string, unknown>} */ (rec.panels)
      : {};

  /** @type {Record<string, ResolvedWarroomPanel>} */
  const out = {};
  /** @type {Map<WarroomPanelGroup, WarroomPanelMeta[]>} */
  const groups = new Map();
  for (const p of WARROOM_PANELS) {
    const arr = groups.get(p.group) ?? [];
    arr.push(p);
    groups.set(p.group, arr);
  }

  for (const [group, list] of groups.entries()) {
    const ranked = list
      .map((meta, idx) => {
        const entry =
          rawPanels[meta.id] &&
          typeof rawPanels[meta.id] === "object" &&
          !Array.isArray(rawPanels[meta.id])
            ? /** @type {Record<string, unknown>} */ (rawPanels[meta.id])
            : null;
        const order =
          entry && typeof entry.order === "number" && Number.isInteger(entry.order)
            ? entry.order
            : idx;
        return { meta, idx, order, entry };
      })
      .sort((a, b) => a.order - b.order || a.idx - b.idx);

    ranked.forEach((item, pos) => {
      const rawTitle =
        item.entry && typeof item.entry.title === "string"
          ? item.entry.title.trim().slice(0, MAX_PANEL_TITLE_LENGTH)
          : "";
      const title =
        item.meta.defaultTitle !== null &&
        rawTitle &&
        rawTitle !== item.meta.defaultTitle &&
        !/[\r\n<>]/.test(rawTitle)
          ? rawTitle
          : null;
      out[item.meta.id] = {
        id: item.meta.id,
        name: item.meta.name,
        group,
        order: pos,
        hidden: item.entry?.hidden === true,
        title,
        defaultTitle: item.meta.defaultTitle,
      };
    });
  }

  return /** @type {Record<WarroomPanelId, ResolvedWarroomPanel>} */ (out);
}

/**
 * Validates a panel title before submitting.
 * @param {string} value
 * @returns {{ ok: true, value: string } | { ok: false, error: string }}
 */
export function validatePanelTitle(value) {
  const trimmed = String(value ?? "").trim();
  if (trimmed.length > MAX_PANEL_TITLE_LENGTH) {
    return { ok: false, error: `Keep the title under ${MAX_PANEL_TITLE_LENGTH} characters.` };
  }
  if (/[\r\n<>]/.test(trimmed)) {
    return { ok: false, error: "The title cannot contain line breaks or < > signs." };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates a tool note before submitting.
 * @param {string} value
 * @returns {{ ok: true, value: string } | { ok: false, error: string }}
 */
export function validateToolNote(value) {
  const trimmed = String(value ?? "").trim();
  if (trimmed.length > MAX_TOOL_NOTE_LENGTH) {
    return { ok: false, error: `Keep the note under ${MAX_TOOL_NOTE_LENGTH} characters.` };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates a YYYY-MM-DD follow-up date (empty string clears it).
 * @param {string} value
 * @returns {{ ok: true, value: string | null } | { ok: false, error: string }}
 */
export function validateIsoDate(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return { ok: true, value: null };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return { ok: false, error: "Use YYYY-MM-DD format for the follow-up date." };
  }
  const parts = trimmed.split("-");
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) {
    return { ok: false, error: "Enter a real calendar date." };
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return { ok: false, error: "Enter a real calendar date." };
  }
  return { ok: true, value: trimmed };
}

/**
 * Formats an ISO timestamp for the Recent edits list.
 * @param {string} iso
 * @returns {string}
 */
export function formatEditTimestamp(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * Runtime guard for GET /api/edit/state responses.
 * @param {unknown} raw
 * @returns {raw is EditStatePayload}
 */
export function isValidEditStateResponse(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = /** @type {Record<string, unknown>} */ (raw);
  if (r.ok !== true) return false;
  if (!r.layout || typeof r.layout !== "object" || Array.isArray(r.layout)) return false;
  const lay = /** @type {Record<string, unknown>} */ (r.layout);
  if (
    lay.version !== 1 ||
    !lay.panels ||
    typeof lay.panels !== "object" ||
    Array.isArray(lay.panels)
  ) {
    return false;
  }
  if (!r.followups || typeof r.followups !== "object" || Array.isArray(r.followups)) return false;
  if (!Array.isArray(r.history)) return false;
  return true;
}
