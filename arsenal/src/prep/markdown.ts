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
 * Extracts h2 and h3 table-of-contents entries from markdown with deduplicated anchor ids.
 */
export function extractToc(markdown: string): PrepTocItem[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const toc: PrepTocItem[] = [];
  const used = new Map<string, number>();
  let inCodeFence = false;

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    const match = /^(#{2,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const level = match[1]?.length === 2 ? 2 : 3;
    const rawText = (match[2] ?? "").replace(/\*\*([^*]+)\*\*/g, "$1").trim();
    if (!rawText) continue;
    const base = headingSlug(rawText);
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    const id = count === 0 ? base : `${base}-${count + 1}`;
    toc.push({ level, id, text: rawText.slice(0, 200) });
  }

  return toc;
}

/**
 * Validates that a URL is strictly http or https, rejecting javascript:, data:, or malformed URLs.
 */
function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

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
    .slice(0, 72)
    .replace(/-+$/g, "");
  if (raw.length >= 2) return raw;
  const fallback = fallbackId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `pack-${fallback || "role"}`;
}
