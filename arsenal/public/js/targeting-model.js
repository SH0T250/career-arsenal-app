// @ts-check

/**
 * Pure helpers and state machine for the Targeting page. No DOM access so
 * Node tests can import this module directly.
 */

/** @typedef {'modes/_profile.md' | 'modes/_brief.md' | 'portals.yml'} ParamFileName */

/**
 * @typedef {object} ParamFileMeta
 * @property {ParamFileName} name
 * @property {string} label
 * @property {string} hint
 */

/** @type {readonly Readonly<ParamFileMeta>[]} */
export const PARAM_FILES = Object.freeze([
  Object.freeze({
    name: "modes/_profile.md",
    label: "Profile (_profile.md)",
    hint: "Archetypes, narrative, and scoring emphasis used during role evaluation.",
  }),
  Object.freeze({
    name: "modes/_brief.md",
    label: "Triage brief (_brief.md)",
    hint: "Scoring rules, location policy, and dealbreakers shown below.",
  }),
  Object.freeze({
    name: "portals.yml",
    label: "Portals (portals.yml)",
    hint: "Search queries, title filters, and tracked company boards.",
  }),
]);

export const MAX_PARAM_FILE_BYTES = 500_000;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Safe-switch and failed-load state machine for the parameter file editor.
 * Selecting the already-loaded file without force is a no-op so unsaved edits
 * are never discarded by clicking the active tab. A failed load clears `loaded`
 * so SAVE cannot overwrite a file with empty or stale editor text.
 *
 * The loader returns the file content together with the concurrency baseline
 * (active preset and revision) read in the same response, or null on failure.
 * The baseline is committed only when the load is not stale, so a late response
 * can never pair one file's text with another response's baseline.
 *
 * @param {{
 *   load: (name: ParamFileName) => Promise<{ content: string, active: string | null, revision: string, generation: number, liveRevision: string } | null>,
 *   confirm: (message: string) => boolean,
 * }} deps
 */
export function createParamsEditor({ load, confirm }) {
  /** @type {ParamFileName | null} */
  let loaded = null;
  let dirty = false;
  let switchSeq = 0;
  let pendingLoads = 0;
  /** @type {{ active: string | null, revision: string, generation: number, liveRevision: string } | null} */
  let baseline = null;

  return {
    get loaded() {
      return loaded;
    },
    get dirty() {
      return dirty;
    },
    /** Baseline of the currently loaded file, or null when nothing valid is loaded. */
    get baseline() {
      return loaded === null ? null : baseline;
    },
    /**
     * Records a new revision after this editor saved the loaded file.
     * @param {string} revision
     */
    setRevision(revision) {
      if (baseline) baseline = { ...baseline, revision };
    },
    /**
     * Records the live-file revision returned by this editor's own save.
     * @param {string} liveRevision
     */
    setLiveRevision(liveRevision) {
      if (baseline) baseline = { ...baseline, liveRevision };
    },
    /**
     * Follows this tab's own preset save, which changes the active preset but not file bytes.
     * @param {string | null} active
     */
    setActive(active) {
      if (baseline) baseline = { ...baseline, active };
    },
    markDirty() {
      if (loaded !== null) dirty = true;
    },
    markSaved() {
      dirty = false;
    },
    /**
     * @param {ParamFileName} name
     * @param {{ force?: boolean }} [options]
     * @returns {Promise<{ switched: boolean, noop?: boolean, stale?: boolean, name: ParamFileName | null, content?: string | null }>}
     */
    /** True while a load started by switchTo is still pending. */
    isSwitchPending() {
      return pendingLoads > 0;
    },
    /**
     * @param {ParamFileName} name
     * @param {{ force?: boolean }} [options]
     * @returns {Promise<{ switched: boolean, noop?: boolean, stale?: boolean, name: ParamFileName | null, content?: string | null }>}
     */
    async switchTo(name, options = {}) {
      const force = options.force === true;
      if (!force && loaded === name) {
        return { switched: false, noop: true, name: loaded };
      }
      if (
        !force &&
        dirty &&
        loaded !== name &&
        !confirm("Discard unsaved edits to the previous file?")
      ) {
        return { switched: false, name: loaded };
      }
      const seq = ++switchSeq;
      pendingLoads += 1;
      let result;
      try {
        result = await load(name);
      } finally {
        pendingLoads -= 1;
      }
      if (seq !== switchSeq) {
        return { switched: false, stale: true, name: loaded };
      }
      loaded = result === null ? null : name;
      baseline =
        result === null
          ? null
          : {
              active: result.active,
              revision: result.revision,
              generation: result.generation,
              liveRevision: result.liveRevision,
            };
      dirty = false;
      return { switched: true, name: loaded, content: result === null ? null : result.content };
    },
    /** File that SAVE is allowed to write, or null when nothing valid is loaded. */
    saveTarget() {
      return loaded;
    },
  };
}

/**
 * Formats an ISO timestamp as a short readable date (for example, Dec 23).
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function formatShortDate(iso) {
  if (!iso) return "Not saved";
  const match = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return String(iso);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const label = MONTHS[month];
  if (!label || !Number.isInteger(day)) return String(iso);
  return label + " " + String(day);
}

/**
 * Strips leading `word:` or `stem:` matching prefixes from search-profile keywords.
 * @param {string} keyword
 * @returns {string}
 */
export function cleanKeyword(keyword) {
  return String(keyword ?? "").replace(/^(word|stem):/, "");
}

/**
 * Formats a preset's saved date for the Presets list (for example, "Saved Dec 23").
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function formatSavedLabel(iso) {
  if (!iso) return "Not saved";
  return "Saved " + formatShortDate(iso);
}

/** Display casing for known acronyms and mixed-case product names typed in lowercase. */
const CHIP_CASING = new Map([
  ["sre", "SRE"],
  ["ai", "AI"],
  ["ml", "ML"],
  ["vp", "VP"],
  ["ui", "UI"],
  ["ux", "UX"],
  ["qa", "QA"],
  ["it", "IT"],
  ["hr", "HR"],
  ["api", "API"],
  ["devops", "DevOps"],
  ["ios", "iOS"],
  ["saas", "SaaS"],
]);

/**
 * Display-only capitalization for Titles and Never chips. Strips word:/stem: prefixes,
 * capitalizes words typed entirely in lowercase, keeps known acronyms uppercase, and
 * leaves any word that already has an uppercase letter (SRE, DevOps, iOS) unchanged.
 * The underlying profile file is never modified.
 * @param {string} keyword
 * @returns {string}
 */
export function formatChipLabel(keyword) {
  return cleanKeyword(keyword).replace(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu, (word) => {
    if (word !== word.toLowerCase()) return word;
    const known = CHIP_CASING.get(word);
    if (known) return known;
    return word.charAt(0).toUpperCase() + word.slice(1);
  });
}

/**
 * UTF-8 byte count for a string, matching the server's 500,000-byte cap.
 * @param {string} text
 * @returns {number}
 */
export function utf8ByteLength(text) {
  return new TextEncoder().encode(String(text ?? "")).byteLength;
}

/**
 * Human-readable decimal size label matching the 500 KB (500,000-byte) cap.
 * @param {number} bytes
 * @returns {string}
 */
export function formatByteSize(bytes) {
  if (bytes < 1000) return String(bytes) + " B";
  return (bytes / 1000).toFixed(1) + " KB";
}
