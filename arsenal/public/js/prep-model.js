// @ts-check
/**
 * Pure model and safe markdown parser for Interview prep packs.
 * No DOM access here so Node unit tests can import it directly.
 */

/**
 * @typedef {{ id: string, label: string, done: boolean }} PrepChecklistItem
 * @typedef {{ level: 2 | 3, id: string, text: string }} PrepTocItem
 * @typedef {{
 *   applicationId: string,
 *   slug: string,
 *   company: string,
 *   role: string,
 *   fileRel: string,
 *   ready: boolean,
 *   builtAt: string | null,
 *   updatedAt: string | null,
 *   checklistDone: number,
 *   checklistTotal: number,
 *   sources: string[],
 *   version: number
 * }} PrepPackSummary
 * @typedef {{
 *   applicationId: string,
 *   slug: string,
 *   company: string,
 *   role: string,
 *   fileRel: string,
 *   ready: boolean,
 *   builtAt: string | null,
 *   updatedAt: string | null,
 *   sources: string[],
 *   checklist: PrepChecklistItem[],
 *   customNotes: string,
 *   markdown: string,
 *   toc: PrepTocItem[],
 *   backupCount: number,
 *   version: number
 * }} PrepPackDetail
 */

/** @param {string} applicationId */
export function prepReaderUrl(applicationId) {
  return `/prep?id=${encodeURIComponent(applicationId)}`;
}

/** @param {string} applicationId */
export function prepDownloadUrl(applicationId) {
  return `/api/prep/download?applicationId=${encodeURIComponent(applicationId)}`;
}

/** @param {string} value */
function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates an external URL strictly to http: or https:.
 * @param {string} raw
 * @returns {string | null}
 */
export function safeExternalHref(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.href;
  } catch {
    return null;
  }
}

/**
 * Formats an ISO timestamp for compact display (e.g. "Dec 24 at 9:15 AM").
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function formatPrepTimestamp(iso) {
  if (typeof iso !== "string" || !iso.trim()) return "Saved on disk";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const datePart = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const timePart = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return `${datePart} at ${timePart}`;
}

/**
 * Formats checklist completion count.
 * @param {number} done
 * @param {number} total
 * @returns {string}
 */
export function formatChecklistProgress(done, total) {
  const safeTotal = Math.max(0, Math.floor(Number(total) || 0));
  const safeDone = Math.max(0, Math.min(safeTotal, Math.floor(Number(done) || 0)));
  if (safeTotal === 0) return "No checklist items";
  return `${safeDone}/${safeTotal} prep checks`;
}

/**
 * Safely parses GET /api/prep response into a map by applicationId.
 * @param {unknown} raw
 * @returns {Record<string, PrepPackSummary>}
 */
export function parsePrepSummaryMap(raw) {
  if (!raw || typeof raw !== "object") return {};
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const byId = obj.byApplicationId;
  if (!byId || typeof byId !== "object") return {};
  /** @type {Record<string, PrepPackSummary>} */
  const out = {};
  for (const [key, val] of Object.entries(/** @type {Record<string, unknown>} */ (byId))) {
    if (!val || typeof val !== "object") continue;
    const item = /** @type {Record<string, unknown>} */ (val);
    if (typeof item.applicationId !== "string" || typeof item.slug !== "string") continue;
    out[key] = {
      applicationId: item.applicationId,
      slug: item.slug,
      company: typeof item.company === "string" ? item.company : "",
      role: typeof item.role === "string" ? item.role : "",
      fileRel: typeof item.fileRel === "string" ? item.fileRel : "",
      ready: item.ready === true,
      builtAt: typeof item.builtAt === "string" ? item.builtAt : null,
      updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : null,
      checklistDone: typeof item.checklistDone === "number" ? item.checklistDone : 0,
      checklistTotal: typeof item.checklistTotal === "number" ? item.checklistTotal : 0,
      sources: Array.isArray(item.sources) ? item.sources.filter((s) => typeof s === "string") : [],
      version: typeof item.version === "number" ? item.version : 0,
    };
  }
  return out;
}

/**
 * Safely parses GET /api/prep/pack, POST /api/prep/build, or PATCH /api/prep/pack payload.
 * @param {unknown} raw
 * @returns {PrepPackDetail | null}
 */
export function parsePrepDetailResponse(raw) {
  if (!raw || typeof raw !== "object") return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const pack = obj.pack;
  if (!pack || typeof pack !== "object") return null;
  const p = /** @type {Record<string, unknown>} */ (pack);
  if (typeof p.applicationId !== "string" || typeof p.slug !== "string") return null;
  const checklist = Array.isArray(p.checklist)
    ? p.checklist
        .filter((c) => c && typeof c === "object")
        .map((c) => {
          const item = /** @type {Record<string, unknown>} */ (c);
          return {
            id: typeof item.id === "string" ? item.id : "",
            label: typeof item.label === "string" ? item.label : "",
            done: item.done === true,
          };
        })
        .filter((c) => c.id && c.label)
    : [];
  const toc = Array.isArray(p.toc)
    ? p.toc
        .filter((t) => t && typeof t === "object")
        .map((t) => {
          const item = /** @type {Record<string, unknown>} */ (t);
          return {
            level: /** @type {2 | 3} */ (item.level === 3 ? 3 : 2),
            id: typeof item.id === "string" ? item.id : "",
            text: typeof item.text === "string" ? item.text : "",
          };
        })
        .filter((t) => t.id && t.text)
    : [];

  return {
    applicationId: p.applicationId,
    slug: p.slug,
    company: typeof p.company === "string" ? p.company : "",
    role: typeof p.role === "string" ? p.role : "",
    fileRel: typeof p.fileRel === "string" ? p.fileRel : "",
    ready: p.ready === true,
    builtAt: typeof p.builtAt === "string" ? p.builtAt : null,
    updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : null,
    sources: Array.isArray(p.sources) ? p.sources.filter((s) => typeof s === "string") : [],
    checklist,
    customNotes: typeof p.customNotes === "string" ? p.customNotes : "",
    markdown: typeof p.markdown === "string" ? p.markdown : "",
    toc,
    backupCount: typeof p.backupCount === "number" ? p.backupCount : 0,
    version: typeof p.version === "number" ? p.version : 0,
  };
}

/**
 * Generates a heading anchor id matching the server's extractToc slugger.
 * @param {string} text
 * @returns {string}
 */
export function headingAnchor(text) {
  const cleaned = String(text)
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || "section";
}

/**
 * Tokenizes inline markdown (code, links, bold, italic, plain text) for safe DOM rendering.
 * @param {string} line
 * @returns {Array<{ type: "text" | "code" | "strong" | "em" | "link", text: string, href?: string }>}
 */
export function parseInlineTokens(line) {
  /** @type {Array<{ type: "text" | "code" | "strong" | "em" | "link", text: string, href?: string }>} */
  const tokens = [];
  const pattern = /(`[^`]+`|\[[^\]]+\]\([^\s)]+\)|\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g;
  let lastIndex = 0;
  let match;

  while ((match = pattern.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: "text", text: line.slice(lastIndex, match.index) });
    }
    const raw = match[0];
    if (raw.startsWith("`") && raw.endsWith("`")) {
      tokens.push({ type: "code", text: raw.slice(1, -1) });
    } else if (raw.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\(([^\s)]+)\)$/.exec(raw);
      const label = linkMatch?.[1] ?? raw;
      const href = safeExternalHref(linkMatch?.[2] ?? "");
      if (href) {
        tokens.push({ type: "link", text: label, href });
      } else {
        tokens.push({ type: "text", text: label });
      }
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      tokens.push({ type: "strong", text: raw.slice(2, -2) });
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      tokens.push({ type: "em", text: raw.slice(1, -1) });
    } else {
      tokens.push({ type: "text", text: raw });
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < line.length) {
    tokens.push({ type: "text", text: line.slice(lastIndex) });
  }
  return tokens;
}

/**
 * Reads a CommonMark style fence delimiter (backticks or tildes, three or more).
 * @param {string} line
 * @returns {{ char: string, length: number, rest: string, opens: boolean } | null}
 */
function readFenceDelimiter(line, allowListIndent = false) {
  const match = (allowListIndent ? /^ *(?=`|~)/.exec(line) : null)
    ? /^ *(`{3,}|~{3,})(.*)$/.exec(line)
    : /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const run = match[1] ?? "";
  const char = run[0] ?? "`";
  const rest = match[2] ?? "";
  return { char, length: run.length, rest, opens: !(char === "`" && rest.includes("`")) };
}

/**
 * Parses markdown into structured blocks for safe, pure DOM rendering.
 * @param {string} markdown
 */
export function parseMarkdownBlocks(markdown) {
  const lines = String(markdown).replace(/\r\n/g, "\n").split("\n");
  /** @type {Array<Record<string, unknown>>} */
  const blocks = [];
  /** @type {Set<string>} */
  const emittedIds = new Set();
  /** @type {Map<string, number>} */
  const nextSuffix = new Map();
  /** @type {string[]} */
  let para = [];
  /** @type {{ ordered: boolean, items: Array<{ text: string, checked?: boolean }> } | null} */
  let list = null;
  // True while the previous block is a list, so fences indented under a list item are recognized.
  let listContext = false;

  const flushPara = () => {
    if (para.length === 0) return;
    blocks.push({ type: "paragraph", lines: [...para] });
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    blocks.push({ type: "list", ordered: list.ordered, items: list.items });
    list = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (!trimmed) {
      flushPara();
      flushList();
      continue;
    }

    // Skip markdown HTML comments such as the notes end marker, including
    // comments that span several lines.
    if (trimmed.startsWith("<!--")) {
      const openAt = (lines[i] ?? "").indexOf("<!--");
      let closeAt = (lines[i] ?? "").indexOf("-->", openAt + 4);
      let closeLine = i;
      while (closeAt === -1 && closeLine + 1 < lines.length) {
        closeLine += 1;
        closeAt = (lines[closeLine] ?? "").indexOf("-->");
      }
      const tail = closeAt === -1 ? "" : (lines[closeLine] ?? "").slice(closeAt + 3).trim();
      // Keep visible text that follows the closing marker on the same line.
      if (tail === "") {
        flushPara();
        flushList();
        i = closeLine;
        continue;
      }
      if (closeLine === i) {
        lines[i] = tail;
        i -= 1;
        continue;
      }
      flushPara();
      flushList();
      lines[closeLine] = tail;
      i = closeLine - 1;
      continue;
    }

    const openFence = readFenceDelimiter(line, listContext || list !== null);
    if (openFence && openFence.opens) {
      flushPara();
      flushList();
      const codeLines = [];
      const openIndent = line.length - line.trimStart().length;
      i += 1;
      while (i < lines.length) {
        const closeLine = lines[i] ?? "";
        const closeFence = readFenceDelimiter(closeLine, listContext || list !== null);
        const closeIndent = closeLine.length - closeLine.trimStart().length;
        if (
          closeFence &&
          closeFence.char === openFence.char &&
          closeFence.length >= openFence.length &&
          closeFence.rest.trim() === "" &&
          // A closing fence may be indented up to 3 spaces, or up to 3 spaces more
          // than its opener when the opener is indented under a list item. A
          // delimiter indented 4 or more spaces after a top-level fence is code.
          closeIndent <= Math.max(3, openIndent + 3)
        ) {
          break;
        }
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      blocks.push({ type: "codeblock", text: codeLines.join("\n") });
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      flushPara();
      flushList();
      if (!/^\s/.test(line)) listContext = false;
      const level = (headingMatch[1] ?? "#").length;
      const text = (headingMatch[2] ?? "").trim();
      let id = "";
      if (level === 2 || level === 3) {
        const cleanForId = text.replace(/\*\*([^*]+)\*\*/g, "$1").trim();
        const base = headingAnchor(cleanForId);
        if (!emittedIds.has(base)) {
          id = base;
        } else {
          let suffix = nextSuffix.get(base) ?? 2;
          while (emittedIds.has(`${base}-${suffix}`)) suffix += 1;
          id = `${base}-${suffix}`;
          nextSuffix.set(base, suffix + 1);
        }
        emittedIds.add(id);
      }
      blocks.push({ type: "heading", level, id, text });
      continue;
    }

    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      flushPara();
      flushList();
      // A horizontal rule ends a list, so a later indented fence is not a list fence.
      if (line.length - line.trimStart().length <= 3) listContext = false;
      blocks.push({ type: "hr" });
      continue;
    }

    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushPara();
      flushList();
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i] ?? "")) {
        rows.push(lines[i] ?? "");
        i += 1;
      }
      i -= 1;
      const splitRow = (/** @type {string} */ r) => {
        const trimmedRow = r.trim();
        let inner = trimmedRow.startsWith("|") ? trimmedRow.slice(1) : trimmedRow;
        if (inner.endsWith("|")) {
          let backslashes = 0;
          for (let b = inner.length - 2; b >= 0 && inner[b] === "\\"; b -= 1) backslashes += 1;
          if (backslashes % 2 === 0) inner = inner.slice(0, -1);
        }
        /** @type {string[]} */
        const cells = [];
        let cell = "";
        for (let k = 0; k < inner.length; k += 1) {
          const ch = inner[k] ?? "";
          if (ch === "|") {
            // A pipe is escaped only after an odd run of backslashes, so "\\|" is a literal
            // backslash followed by a cell separator.
            let backslashes = 0;
            for (let b = k - 1; b >= 0 && inner[b] === "\\"; b -= 1) backslashes += 1;
            if (backslashes % 2 === 1) {
              cell = cell.slice(0, -1) + "|";
            } else {
              cells.push(cell.trim());
              cell = "";
            }
          } else {
            cell += ch;
          }
        }
        cells.push(cell.trim());
        return cells;
      };
      const isSep = (/** @type {string} */ r) => /^\s*\|?\s*:?-{2,}/.test(r);
      const headers = rows.length > 1 && isSep(rows[1] ?? "") ? splitRow(rows[0] ?? "") : null;
      const bodyRows = (headers ? rows.slice(2) : rows).filter((r) => !isSep(r)).map(splitRow);
      blocks.push({ type: "table", headers, rows: bodyRows });
      continue;
    }

    const quoteMatch = /^\s*>\s?(.*)$/.exec(line);
    if (quoteMatch) {
      flushPara();
      flushList();
      blocks.push({ type: "blockquote", text: quoteMatch[1] ?? "" });
      continue;
    }

    const listMatch = /^\s*([-*]|\d+[.)])\s+(.*)$/.exec(line);

    if (listMatch) {
      listContext = true;
      flushPara();
      const ordered = /\d/.test(listMatch[1] ?? "");
      if (!list || list.ordered !== ordered) {
        flushList();
        list = { ordered, items: [] };
      }
      const rawText = listMatch[2] ?? "";
      const checkMatch = /^\[( |x|X)\]\s+(.*)$/.exec(rawText);
      if (checkMatch) {
        list.items.push({ text: checkMatch[2] ?? "", checked: checkMatch[1] !== " " });
      } else {
        list.items.push({ text: rawText });
      }
      continue;
    }

    flushList();
    if (!/^\s/.test(line)) listContext = false;
    para.push(trimmed);
  }

  flushPara();
  flushList();
  return blocks;
}
