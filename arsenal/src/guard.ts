import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { z } from "zod";

const phraseSchema = z.object({
  text: z.string().min(1),
  caseSensitive: z.boolean(),
});

export const guardConfigSchema = z.object({
  allowlist: z.array(z.string().min(1)).min(1),
  bannedPhrases: z.array(phraseSchema).min(1),
  brandPhrases: z.array(z.string().min(1)).min(1),
  brandAllowTokens: z.array(z.string().min(1)),
  extraPersonalTokens: z.array(z.string().min(1)),
});

export type GuardConfig = z.infer<typeof guardConfigSchema>;

export interface Finding {
  path: string;
  line: number;
  rule: "banned-phrase" | "brand" | "em-dash" | "personal-data";
  detail: string;
}

const PHRASE_DICTIONARY = "arsenal/guard.config.json";

const EMAIL_RE = /\b[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})\b/gi;

const ALLOWED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "example.test",
  "users.noreply.github.com",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function loadGuardConfig(root: string): GuardConfig {
  const raw: unknown = JSON.parse(readFileSync(resolve(root, "arsenal/guard.config.json"), "utf8"));
  return guardConfigSchema.parse(raw);
}

function isBrandAllowlisted(path: string, config: GuardConfig): boolean {
  return config.allowlist.includes(path);
}

function stripBrandAllowances(line: string, tokens: readonly string[]): string {
  let out = line;
  for (const token of tokens) {
    if (token.endsWith("_") || token.endsWith("-")) {
      const tail = token.endsWith("_") ? "[A-Z0-9_]*" : "[A-Za-z0-9_-]*";
      out = out.replace(new RegExp(`${escapeRegExp(token)}${tail}`, "g"), "");
    } else {
      out = out.replaceAll(token, "");
    }
  }
  return out;
}

function decodeNumericEntities(line: string): string {
  return line.replace(/&#(x[0-9a-f]+|\d+);/gi, (whole, body: string) => {
    const codePoint = body.toLowerCase().startsWith("x")
      ? Number.parseInt(body.slice(1), 16)
      : Number.parseInt(body, 10);
    if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return whole;
    return String.fromCodePoint(codePoint);
  });
}

function normalizePhrase(value: string): string {
  return value
    .replace(/\u200b/g, "")
    .replace(/\u200c/g, "")
    .replace(/\u200d/g, "")
    .replace(/\ufeff/g, "")
    .toLowerCase()
    .replace(/[-_]+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasPhrase(line: string, phrase: string): boolean {
  const haystack = ` ${normalizePhrase(line)} `;
  const needle = ` ${normalizePhrase(phrase)} `;
  return needle.trim().length > 0 && haystack.includes(needle);
}

function hasLongDash(line: string): boolean {
  const decoded = decodeNumericEntities(line)
    .replaceAll("&" + "mdash;", "\u2014")
    .replaceAll("&" + "ndash;", "\u2013");
  return (
    decoded.includes(String.fromCharCode(0x2014)) || decoded.includes(String.fromCharCode(0x2013))
  );
}

export function findingsInText(path: string, text: string, config: GuardConfig): Finding[] {
  const findings: Finding[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineNo = index + 1;
    if (hasLongDash(line)) {
      findings.push({
        path,
        line: lineNo,
        rule: "em-dash",
        detail: "em dash or en dash in our copy",
      });
    }

    EMAIL_RE.lastIndex = 0;
    for (const match of line.matchAll(EMAIL_RE)) {
      const domain = (match[1] ?? "").toLowerCase();
      if (!ALLOWED_EMAIL_DOMAINS.has(domain)) {
        findings.push({
          path,
          line: lineNo,
          rule: "personal-data",
          detail: "email address outside the example and noreply domains",
        });
        break;
      }
    }

    if (/(?:^|[\s"'`(])(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\|[A-Za-z]:\/Users\/)/.test(line)) {
      findings.push({
        path,
        line: lineNo,
        rule: "personal-data",
        detail: "home-directory path",
      });
    }

    for (const token of config.extraPersonalTokens) {
      if (line.toLowerCase().includes(token.toLowerCase())) {
        findings.push({
          path,
          line: lineNo,
          rule: "personal-data",
          detail: "configured personal-data marker",
        });
        break;
      }
    }

    if (path !== PHRASE_DICTIONARY) {
      for (const phrase of config.bannedPhrases) {
        if (hasPhrase(line, phrase.text)) {
          findings.push({
            path,
            line: lineNo,
            rule: "banned-phrase",
            detail: "excluded feature name",
          });
          break;
        }
      }
    }

    if (!isBrandAllowlisted(path, config)) {
      const stripped = stripBrandAllowances(line, config.brandAllowTokens);
      for (const phrase of config.brandPhrases) {
        if (hasPhrase(stripped, phrase)) {
          findings.push({
            path,
            line: lineNo,
            rule: "brand",
            detail: "upstream product name outside the credit and sync allowlist",
          });
          break;
        }
      }
    }
  }
  return findings;
}

/** The only folder whose WOFF2 files skip the text scan. Paths here use forward slashes. */
export const FONT_DIRECTORY = "arsenal/public/fonts/";

/** The first four bytes of every WOFF2 file, and the two font kinds it can wrap. */
const WOFF2_SIGNATURE = "wOF2";
const WOFF2_FLAVORS = new Set(["\u0000\u0001\u0000\u0000", "OTTO"]);
const WOFF2_HEADER_BYTES = 48;

/**
 * True only for a shipped font: the file sits under arsenal/public/fonts/, its
 * name ends in .woff2, and its bytes carry a real WOFF2 header. The header
 * check needs the signature, a TrueType or OpenType flavor, and a length field
 * (bytes 8 to 11, big-endian) equal to the file size. Font data is compressed
 * binary, and random bytes can spell the em dash byte pattern, so these files
 * cannot be read as text. Anything else named .woff2, such as a text file with a
 * borrowed signature or a font outside that folder, is scanned like any other file.
 */
export function isWoff2Font(path: string, bytes: Buffer): boolean {
  if (!path.startsWith(FONT_DIRECTORY) || !path.toLowerCase().endsWith(".woff2")) return false;
  if (bytes.length < WOFF2_HEADER_BYTES) return false;
  if (bytes.subarray(0, 4).toString("latin1") !== WOFF2_SIGNATURE) return false;
  if (!WOFF2_FLAVORS.has(bytes.subarray(4, 8).toString("latin1"))) return false;
  return bytes.readUInt32BE(8) === bytes.length;
}

export function scanRepository(root: string, config: GuardConfig): Finding[] {
  const listed = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  const findings: Finding[] = [];
  for (const rel of listed.split("\0")) {
    if (!rel) continue;
    const posix = rel.split(sep).join("/");
    if (
      posix === "package-lock.json" ||
      posix.startsWith("engine/") ||
      posix.startsWith("node_modules/")
    ) {
      continue;
    }
    const buf = readFileSync(resolve(root, rel));
    if (isWoff2Font(posix, buf)) continue;
    const text = buf.toString("utf8").replaceAll("\0", "");
    findings.push(...findingsInText(posix, text, config));
  }
  return findings;
}
