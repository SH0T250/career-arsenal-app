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
    hint: "Your background, target roles, and evaluation priorities.",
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
        !confirm("Discard your unsaved edits to the current file?")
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
    const year = Number(bare[1]);
    const month = Number(bare[2]);
    const day = Number(bare[3]);
    const label = MONTHS[month - 1];
    if (!label || day < 1 || day > daysInMonth(year, month)) return raw;
    return label + " " + String(day);
  }
  const stamped = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ]/);
  if (stamped) {
    const year = Number(stamped[1]);
    const month = Number(stamped[2]);
    const day = Number(stamped[3]);
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return raw;
    const date = new Date(raw);
    if (!Number.isNaN(date.getTime())) {
      const label = MONTHS[date.getMonth()];
      if (label) return label + " " + String(date.getDate());
    }
  }
  return raw;
}

/** Number of days in a calendar month, used to reject impossible dates. */
/**
 * @param {number} year
 * @param {number} month
 * @returns {number}
 */
function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Strips leading `word:` or `stem:` matching prefixes from search-profile keywords.
 * @param {string} keyword
 * @returns {string}
 */
export function cleanKeyword(keyword) {
  return String(keyword ?? "").replace(/^\s*(word|stem):/i, "");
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

/** Product names whose canonical casing is restored even when typed with mixed case. */
const CHIP_CANONICAL_MIXED_CASE = new Map(
  Object.entries({
    github: "GitHub",
    gitlab: "GitLab",
    javascript: "JavaScript",
    typescript: "TypeScript",
    devops: "DevOps",
    linkedin: "LinkedIn",
    wordpress: "WordPress",
    postgresql: "PostgreSQL",
    mysql: "MySQL",
    mongodb: "MongoDB",
    graphql: "GraphQL",
    "node.js": "Node.js",
    "asp.net": "ASP.NET",
    ios: "iOS",
    macos: "macOS",
  }),
);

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
    ci: "CI",
    cd: "CD",
    nlp: "NLP",
    llm: "LLM",
    etl: "ETL",
    cto: "CTO",
    ceo: "CEO",
    cfo: "CFO",
    coo: "COO",
    pm: "PM",
    gtm: "GTM",
    crm: "CRM",
    seo: "SEO",
    b2b: "B2B",
    b2c: "B2C",
    mlops: "MLOps",
    ".net": ".NET",
    "asp.net": "ASP.NET",
    "c#": "C#",
    "r&d": "R&D",
    llms: "LLMs",
    apis: "APIs",
    sdks: "SDKs",
    sdet: "SDET",
    php: "PHP",
    ar: "AR",
    vr: "VR",
    genai: "GenAI",
    devrel: "DevRel",
    usa: "USA",
    uk: "UK",
    eu: "EU",
    nyc: "NYC",
    dba: "DBA",
    erp: "ERP",
    bi: "BI",
    kpi: "KPI",
    kpis: "KPIs",
    okr: "OKR",
    okrs: "OKRs",
    ciso: "CISO",
    cio: "CIO",
    sdr: "SDR",
    bdr: "BDR",
    iam: "IAM",
    grpc: "gRPC",
    nosql: "NoSQL",
    html: "HTML",
    css: "CSS",
    xml: "XML",
    json: "JSON",
    rest: "REST",
    sass: "Sass",
    qc: "QC",
    ot: "OT",
    sde: "SDE",
    swe: "SWE",
    tpm: "TPM",
    qe: "QE",
    us: "US",
    ii: "II",
    iii: "III",
    iv: "IV",
    vi: "VI",
    vii: "VII",
    viii: "VIII",
    ix: "IX",
    macos: "macOS",
    devsecops: "DevSecOps",
    finops: "FinOps",
    wordpress: "WordPress",
    linkedin: "LinkedIn",
    pytorch: "PyTorch",
    tensorflow: "TensorFlow",
    openai: "OpenAI",
    chatgpt: "ChatGPT",
    fp: "FP",
    pmp: "PMP",
    osha: "OSHA",
    hvac: "HVAC",
    mep: "MEP",
    bim: "BIM",
    leed: "LEED",
    phd: "PhD",
    mba: "MBA",
    cpa: "CPA",
    rn: "RN",
  }),
);

/**
 * Short capitalized connecting words that are lowercased inside a phrase when they were
 * typed in Title Case ("Head Of Sales" reads "Head of Sales"). All-caps forms are kept.
 */
/** @param {string} word */
function minorWordKey(word) {
  if (word === word.toLowerCase()) return word;
  if (/^\p{Lu}\p{Ll}+$/u.test(word)) return word.toLowerCase();
  return "";
}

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
  "from",
  "into",
  "via",
  "vs",
  "per",
  "but",
  "nor",
  "onto",
  "over",
]);

/**
 * Ordinary words that can follow the pronoun "it" at the end of a phrase
 * ("Ship It", "Own It"). Any other word before a final "it" reads as the IT acronym
 * ("Manager IT", "Director, IT").
 */
const PRONOUN_IT_PREVIOUS_WORDS = new Set([
  "ship",
  "own",
  "do",
  "get",
  "make",
  "build",
  "fix",
  "run",
  "love",
  "try",
  "nail",
  "crush",
  "live",
  "work",
  "think",
  "keep",
  "use",
  "see",
  "say",
  "take",
  "win",
  "ace",
  "rock",
  "hack",
  "earn",
  "mean",
  "prove",
  "solve",
  "start",
  "just",
  "can",
  "to",
]);

/** True while formatting a chip whose text mentions API, so "rest api" reads "REST API". */
/** Lowercase word before and after the chip word being capitalized. */
let chipPreviousWord = "";
let chipNextWord = "";

/** Words that make a following "us" the pronoun ("join us", "work with us"). */
const PRONOUN_US_PREVIOUS_WORDS = new Set([
  "with",
  "join",
  "contact",
  "about",
  "for",
  "help",
  "hire",
  "choose",
  "follow",
  "call",
  "email",
  "visit",
  "trust",
  "lets",
  "let",
]);

/**
 * Capitalizes one word typed entirely in lowercase. Words that already contain
 * an uppercase letter (SRE, DevOps, iOS) are left unchanged.
 * @param {string} word
 * @returns {string}
 */
function capitalizeChipWord(word) {
  // Known product names typed with nonstandard casing ("Github") use their canonical form.
  const canonical = CHIP_CANONICAL_MIXED_CASE.get(word.toLowerCase());
  if (canonical && word !== word.toLowerCase() && word !== word.toUpperCase()) return canonical;
  if (!word || word !== word.toLowerCase()) return word;
  // "rest" is an ordinary word ("Rest of World"); it reads REST only directly before API.
  if (word === "rest") return chipNextWord === "api" ? "REST" : "Rest";
  // "stem" is the STEM acronym unless it names stem cells.
  if (word === "stem") return chipNextWord === "cell" || chipNextWord === "cells" ? "Stem" : "STEM";
  // "us" is the country unless it is the pronoun after a verb or preposition ("Work with Us").
  if (word === "us") return PRONOUN_US_PREVIOUS_WORDS.has(chipPreviousWord) ? "Us" : "US";
  const known = CHIP_CASING.get(word);
  if (known) return known;
  const first = word.search(/\p{L}/u);
  if (first === -1) return word;
  return word.slice(0, first) + word.charAt(first).toUpperCase() + word.slice(first + 1);
}

/**
 * Capitalizes a core token: known names first, then slash and ampersand pairs
 * (ml/ai, r&d) and hyphenated words (end-to-end reads End-to-End).
 * @param {string} core
 * @param {boolean} isFirstWord
 * @param {boolean} isLastWord
 * @returns {string}
 */
function capitalizeChipCore(core, isFirstWord, isLastWord) {
  const known = core === core.toLowerCase() ? CHIP_CASING.get(core) : undefined;
  if (known && core !== "rest" && core !== "stem" && core !== "us") return known;
  if (/[/&+]/.test(core)) {
    const parts = core.split(/([/&+])/);
    const isSep = (/** @type {string} */ p) => p === "/" || p === "&" || p === "+";
    const words = parts.filter((p) => !isSep(p) && p !== "");
    return parts
      .map((part, i) => {
        if (isSep(part) || !part) return part;
        const wordIndex = parts.slice(0, i).filter((p) => !isSep(p) && p !== "").length;
        const bare = part.toLowerCase();
        if (part === part.toLowerCase() && bare === "it" && words.length > 1) {
          return "IT";
        }
        if (bare === "rest" && words.some((w) => w.toLowerCase() === "api")) return "REST";
        // "us/canada" names the country.
        if (bare === "us" && part === part.toLowerCase() && words.length > 1) return "US";
        return capitalizeChipCore(
          part,
          isFirstWord && wordIndex === 0,
          isLastWord && wordIndex === words.length - 1,
        );
      })
      .join("");
  }
  if (core.includes("-") && core !== "-") {
    const parts = core.split("-");
    const last = parts.length - 1;
    return parts
      .map((part, i) => {
        if (!part) return part;
        const first = isFirstWord && i === 0;
        const edge = isLastWord && i === last;
        if (
          !first &&
          !edge &&
          (part === part.toLowerCase() || /^\p{Lu}\p{Ll}+$/u.test(part)) &&
          CHIP_MINOR_WORDS.has(part.toLowerCase())
        ) {
          return part.toLowerCase();
        }
        if (part === "it" && isItAcronym(part, parts[i - 1] ?? "", first, edge)) {
          return "IT";
        }
        const savedPrev = chipPreviousWord;
        const savedNext = chipNextWord;
        const prevPart = (parts[i - 1] ?? "").toLowerCase();
        const nextPart = (parts[i + 1] ?? "").toLowerCase();
        if (prevPart) chipPreviousWord = prevPart;
        chipNextWord = nextPart || (i === last ? savedNext : "");
        const cased = capitalizeChipWord(part);
        chipPreviousWord = savedPrev;
        chipNextWord = savedNext;
        return cased;
      })
      .join("-");
  }
  return capitalizeChipWord(core);
}

/**
 * Capitalizes one whitespace-delimited chip token, keeping surrounding
 * punctuation and splitting comma-joined words such as "sre,devops".
 * @param {string} token
 * @param {boolean} isFirstWord
 * @param {boolean} isLastWord
 * @returns {string}
 */
function capitalizeChipToken(token, isFirstWord, isLastWord) {
  if (token.includes(",") && !/^,+$/.test(token) && !/\d,\d/.test(token)) {
    const parts = token.split(",");
    return parts
      .map((part, i) => {
        if (!part) return part;
        if (part === "it") return "IT";
        return capitalizeChipToken(
          part,
          isFirstWord && i === 0,
          isLastWord && i === parts.length - 1,
        );
      })
      .join(",")
      .replace(/(?<!\d),(?=\S)|,(?!\d)(?=\S)/g, ", ");
  }
  if (token.includes("/") && token !== "/") {
    // Slash pairs are cased one part at a time, including parts wrapped in punctuation
    // such as "(SRE)/(ml)", "AI/(ml)", or "(ios)/(Android)".
    const parts = token.split("/");
    return parts
      .map((part, i) => {
        if (!part) return part;
        const bare = part.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
        if (bare === "it" && part === part.toLowerCase()) return part.replace(/it/i, "IT");
        // "us/canada" names the country.
        if (
          bare === "us" &&
          part === part.toLowerCase() &&
          parts.filter((q) => q !== "").length > 1
        )
          return part.replace(/us/i, "US");
        const slashFirst = isFirstWord && i === 0;
        const slashLast = isLastWord && i === parts.length - 1;
        if (
          !slashFirst &&
          !slashLast &&
          (bare === part.toLowerCase() || /^\p{Lu}\p{Ll}+$/u.test(bare)) &&
          CHIP_MINOR_WORDS.has(bare)
        ) {
          return part.toLowerCase();
        }
        return capitalizeChipToken(
          part,
          isFirstWord && i === 0,
          isLastWord && i === parts.length - 1,
        );
      })
      .join("/");
  }
  // A leading dot belongs to names such as .NET; other edge punctuation is kept as typed.
  const match = token.match(/^([^\p{L}\p{N}.]*)(\.?.*?)([^\p{L}\p{N}+#]*)$/u);
  if (!match) return token;
  const lead = match[1] ?? "";
  const core = match[2] ?? "";
  const tail = match[3] ?? "";
  if (!core) return token;
  return lead + capitalizeChipCore(core, isFirstWord, isLastWord) + tail;
}

/**
 * Decides whether a lowercase whole-word "it" is the IT acronym rather than the pronoun.
 * @param {string} bare
 * @param {string} previousWord
 * @param {boolean} isFirst
 * @param {boolean} isLast
 * @returns {boolean}
 */
function isItAcronym(bare, previousWord, isFirst, isLast) {
  if (bare !== "it") return false;
  if (isFirst) return true;
  if (isLast) return !PRONOUN_IT_PREVIOUS_WORDS.has(previousWord);
  // Inside a phrase "it" is the acronym unless it follows a verb, as in "ship it now".
  return !PRONOUN_IT_PREVIOUS_WORDS.has(previousWord) || previousWord === "to";
}

/**
 * Display-only capitalization for Titles, Never, company, and target role
 * chips. Strips word:/stem: prefixes, capitalizes words typed entirely in
 * lowercase, keeps known acronyms and product names (SRE, IT, DevOps, Node.js,
 * GitHub, CI/CD, .NET), keeps small connecting words lowercase inside a phrase,
 * handles punctuation, slash pairs, and hyphenated words, and leaves words that
 * already have an uppercase letter unchanged. The underlying files are never modified.
 * @param {string} keyword
 * @returns {string}
 */
export function formatChipLabel(keyword) {
  const cleaned = cleanKeyword(keyword).trim().replace(/_+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned || !/[\p{L}\p{N}]/u.test(cleaned)) return "";
  // "it" alone is the IT acronym; inside a phrase it may be an ordinary word.
  if (cleaned === "it") return "IT";
  if (cleaned === "stem") return "STEM";
  if (cleaned === "us") return "US";
  const pieces = cleaned.split(/(\s+)/);
  const tokens = pieces.filter((piece) => piece.trim() !== "");
  const tokenCount = tokens.length;
  let index = -1;
  const out = pieces.map((piece) => {
    if (piece.trim() === "") return piece;
    index += 1;
    return { piece, index };
  });
  let previousWord = "";
  return out
    .map((item) => {
      if (typeof item === "string") return item;
      const { piece, index: i } = item;
      const bare = piece.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase();
      const isFirst = i === 0;
      chipPreviousWord = previousWord;
      chipNextWord =
        i + 1 < tokenCount
          ? (tokens[i + 1] ?? "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").toLowerCase()
          : "";
      const isLast = i === tokenCount - 1;
      let result;
      const slashHasIt = bare.includes("/") && bare.split("/").includes("it");
      // Slash parts without surrounding punctuation, for connecting-word checks.
      const slashParts = piece
        .split("/")
        .map((part) => part.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
        .filter((part) => part !== "");
      if (
        piece === piece.toLowerCase() &&
        (bare === "it" || slashHasIt) &&
        (slashHasIt || isItAcronym(bare, previousWord, isFirst, isLast))
      ) {
        // "IT Support", "Head of IT", "Senior IT Manager", "IT/AI Engineer".
        result = slashHasIt
          ? capitalizeChipToken(piece, isFirst, isLast)
          : piece.replace(/it/i, "IT");
      } else if (
        !isFirst &&
        !isLast &&
        bare !== "" &&
        slashParts.every((part) =>
          CHIP_MINOR_WORDS.has(minorWordKey(part) || part.toLowerCase()),
        ) &&
        slashParts.every((part) => minorWordKey(part) !== "")
      ) {
        // Small connecting words, including "(and", "and/or" and Title Case "Of", stay lowercase inside a phrase.
        result = piece.toLowerCase();
      } else {
        result = capitalizeChipToken(piece, isFirst, isLast);
      }
      previousWord = bare;
      return result;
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
  // Dots inside known technology names such as node.js and .net stay; other dots separate
  // words, so platform.ops reads "Platform Ops" and asp.net reads "ASP.NET".
  const words = String(id ?? "")
    .replace(/\.net(?![a-z])/gi, "\uE000")
    .replace(/[_-]+/g, " ")
    .replace(/\.(?!js\b)/gi, " ")
    .replace(/\uE000/g, ".net")
    .replace(/\s+/g, " ")
    .trim();
  return words ? formatChipLabel(words) : "";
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
