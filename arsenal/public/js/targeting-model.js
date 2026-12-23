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
    label: "Profile",
    hint: "Your target roles, background, and the priorities used to evaluate roles.",
  }),
  Object.freeze({
    name: "modes/_brief.md",
    label: "Triage Brief",
    hint: "Scoring rules, location preferences, and deal breakers.",
  }),
  Object.freeze({
    name: "portals.yml",
    label: "Portals",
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
        !confirm("Discard your unsaved edits to the previous file?")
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
 * Formats a date as a short readable label (for example, Dec 23).
 * A bare YYYY-MM-DD date is shown as written. A full timestamp is shown in the
 * viewer's local time zone, so an evening save never shows the next day.
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function formatShortDate(iso) {
  if (!iso) return "Not saved";
  const raw = String(iso).trim();
  const bare = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (bare) {
    const label = MONTHS[Number(bare[2]) - 1];
    const day = Number(bare[3]);
    if (!label || !Number.isInteger(day)) return raw;
    return label + " " + String(day);
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]/.test(raw)) {
    const date = new Date(raw);
    if (!Number.isNaN(date.getTime())) {
      const label = MONTHS[date.getMonth()];
      if (label) return label + " " + String(date.getDate());
    }
  }
  return raw;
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

/** Display casing for known acronyms and product names typed in lowercase. */
const CHIP_CASING = new Map(
  Object.entries({
    sre: "SRE",
    ai: "AI",
    ml: "ML",
    vp: "VP",
    ui: "UI",
    ux: "UX",
    qa: "QA",
    hr: "HR",
    api: "API",
    sdk: "SDK",
    sql: "SQL",
    aws: "AWS",
    gcp: "GCP",
    "ci/cd": "CI/CD",
    devops: "DevOps",
    ios: "iOS",
    saas: "SaaS",
    "node.js": "Node.js",
    "next.js": "Next.js",
    "vue.js": "Vue.js",
    "react.js": "React.js",
    nodejs: "Node.js",
    javascript: "JavaScript",
    typescript: "TypeScript",
    github: "GitHub",
    gitlab: "GitLab",
    graphql: "GraphQL",
    postgresql: "PostgreSQL",
    mysql: "MySQL",
    mongodb: "MongoDB",
  }),
);

/** Small connecting words that stay lowercase inside a multi-word chip unless first or last. */
const CHIP_MINOR_WORDS = new Set([
  "of",
  "and",
  "or",
  "the",
  "in",
  "to",
  "for",
  "by",
  "at",
  "on",
  "with",
  "a",
  "an",
  "as",
]);

/**
 * Capitalizes one chip token typed entirely in lowercase, ignoring surrounding
 * punctuation such as parentheses or commas, and handling slash pairs.
 * @param {string} token
 * @returns {string}
 */
function capitalizeChipToken(token) {
  const match = token.match(/^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/u);
  if (!match) return token;
  const lead = match[1] ?? "";
  const core = match[2] ?? "";
  const tail = match[3] ?? "";
  if (!core) return token;
  return lead + capitalizeChipCore(core) + tail;
}

/**
 * @param {string} core
 * @returns {string}
 */
function capitalizeChipCore(core) {
  if (core !== core.toLowerCase()) return core;
  const known = CHIP_CASING.get(core);
  if (known) return known;
  if (core.includes("/")) {
    return core
      .split("/")
      .map((part) => (part ? capitalizeChipCore(part) : part))
      .join("/");
  }
  // Hyphenated words capitalize each part: full-stack -> Full-Stack.
  if (core.includes("-")) {
    return core
      .split("-")
      .map((part) => (part ? capitalizeChipCore(part) : part))
      .join("-");
  }
  return core.charAt(0).toUpperCase() + core.slice(1);
}

/**
 * Display-only capitalization for Titles, Never, company, target role, and
 * search query chips. Strips word:/stem: prefixes, capitalizes words typed
 * entirely in lowercase, keeps known acronyms and product names (SRE, IT,
 * DevOps, Node.js, GitHub, CI/CD), keeps small connecting words lowercase
 * inside a phrase, ignores surrounding punctuation, and leaves words that
 * already have an uppercase letter unchanged. The underlying files are never modified.
 * @param {string} keyword
 * @returns {string}
 */
export function formatChipLabel(keyword) {
  const cleaned = cleanKeyword(keyword).trim();
  if (!cleaned) return "";
  // "it" alone is the IT acronym; inside a phrase it may be an ordinary word.
  if (cleaned.toLowerCase() === "it" && cleaned === cleaned.toLowerCase()) return "IT";
  // Tokens keep dotted names (node.js) and slash pairs (ci/cd) together.
  const pieces = cleaned.split(/(\s+)/);
  const tokenCount = pieces.filter((piece) => piece.trim() !== "").length;
  let index = -1;
  return pieces
    .map((piece) => {
      if (piece.trim() === "") return piece;
      index += 1;
      const lower = piece.toLowerCase();
      const isEdge = index === 0 || index === tokenCount - 1;
      // A leading "it" in a phrase is the IT acronym ("it support"); elsewhere it may be a word.
      if (index === 0 && tokenCount > 1 && piece === "it") return "IT";
      if (!isEdge && piece === lower && CHIP_MINOR_WORDS.has(lower)) return piece;
      return capitalizeChipToken(piece);
    })
    .join("");
}

/**
 * Friendly display label for a profile id used when a search profile has no
 * label (for example, platform_ops reads "Platform Ops"). Display only.
 * @param {string} id
 * @returns {string}
 */
export function formatProfileIdLabel(id) {
  const words = String(id ?? "")
    .replace(/[_\-.]+/g, " ")
    .trim();
  return words ? formatChipLabel(words) : String(id ?? "");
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

/**
 * Exact size for a file over the limit, so 500,010 bytes never reads "500.0 KB / 500 KB".
 * @param {number} bytes
 */
export function formatExactByteSize(bytes) {
  if (bytes < 1000) return String(bytes) + " B";
  const kb = bytes / 1000;
  const rounded = Math.ceil(kb * 100) / 100;
  return String(rounded) + " KB";
}
