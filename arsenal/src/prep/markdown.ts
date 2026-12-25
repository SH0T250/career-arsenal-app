import type { PrepTocItem } from "./schema.ts";

/**
 * Turns a heading into a safe, stable URL anchor id.
 */
export function headingSlug(text: string): string {
  const cleaned = text
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || "section";
}

/**
 * Allocates a unique heading anchor id across all already-emitted ids.
 */
export function allocateHeadingId(
  rawText: string,
  emitted: Set<string>,
  nextSuffix: Map<string, number> = new Map(),
): string {
  const base = headingSlug(rawText);
  if (!emitted.has(base)) {
    emitted.add(base);
    return base;
  }
  let suffix = nextSuffix.get(base) ?? 2;
  while (emitted.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  const unique = `${base}-${suffix}`;
  emitted.add(unique);
  nextSuffix.set(base, suffix + 1);
  return unique;
}

/**
 * Extracts h2 and h3 table-of-contents entries from markdown with unique anchor ids.
 */
export function extractToc(markdown: string): PrepTocItem[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const toc: PrepTocItem[] = [];
  const emitted = new Set<string>();
  const nextSuffix = new Map<string, number>();
  let openFence: { char: string; length: number } | null = null;
  let inComment = false;
  let listContext = false;

  for (const rawLine of lines) {
    let line = rawLine;
    if (openFence === null) {
      if (inComment) {
        const end = line.indexOf("-->");
        if (end === -1) continue;
        inComment = false;
        line = line.slice(end + 3).trim();
        // Visible text after the closing marker is read like any other line.
        if (line.trim() === "") continue;
      } else {
        const commentAt = line.indexOf("<!--");
        if (commentAt !== -1 && line.trim().startsWith("<!--")) {
          const end = line.indexOf("-->", commentAt + 4);
          if (end === -1) {
            inComment = true;
            continue;
          }
          line = line.slice(end + 3).trim();
          if (line === "") continue;
        }
      }
    }
    if (openFence === null && /^\s*([-*]|\d+[.)])\s+/.test(line)) listContext = true;
    else if (openFence === null && line.trim() !== "" && !/^\s/.test(line)) listContext = false;
    const fenceMatch = (listContext ? /^ *(`{3,}|~{3,})(.*)$/ : /^ {0,3}(`{3,}|~{3,})(.*)$/).exec(
      line,
    );
    if (fenceMatch) {
      const run = fenceMatch[1] ?? "";
      const char = run[0] ?? "`";
      const rest = fenceMatch[2] ?? "";
      if (openFence === null) {
        if (!(char === "`" && rest.includes("`"))) {
          openFence = { char, length: run.length };
          continue;
        }
      } else if (char === openFence.char && run.length >= openFence.length && rest.trim() === "") {
        openFence = null;
        continue;
      }
    }
    if (openFence !== null) continue;
    const match = /^(#{2,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const level = match[1]?.length === 2 ? 2 : 3;
    const rawText = (match[2] ?? "").replace(/\*\*([^*]+)\*\*/g, "$1").trim();
    if (!rawText) continue;
    const id = allocateHeadingId(rawText, emitted, nextSuffix);
    toc.push({ level, id, text: rawText.slice(0, 200) });
  }

  return toc;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates that a URL is strictly http or https, rejecting javascript:, data:, or malformed URLs.
 */
export function safeExternalUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Redacts personal email addresses and US phone numbers from free-text workspace excerpts.
 */
export function redactContacts(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email omitted]")
    .replace(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, "[phone omitted]");
}

/**
 * Creates a safe lowercase filename slug for interview-prep/<slug>.md.
 */
export function makePrepSlug(company: string, role: string, fallbackId: string): string {
  const raw = `${company} ${role}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  if (raw.length >= 2 && raw !== "story-bank") return raw;
  const fallback = fallbackId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `pack-${fallback || "role"}`;
}
