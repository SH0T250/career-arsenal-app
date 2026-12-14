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

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".yml",
  ".yaml",
  ".json",
  ".svg",
  ".html",
  ".css",
  ".txt",
  ".example",
]);

const TEXT_BASENAMES = new Set([
  "LICENSE",
  "NOTICE",
  ".gitignore",
  ".prettierignore",
  ".nvmrc",
  "CODEOWNERS",
  "UPSTREAM_VERSION",
]);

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

function isAllowlisted(path: string, config: GuardConfig): boolean {
  return config.allowlist.includes(path);
}

function shouldScan(posixPath: string): boolean {
  const base = posixPath.slice(posixPath.lastIndexOf("/") + 1);
  if (TEXT_BASENAMES.has(base)) return true;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return TEXT_EXTENSIONS.has(base.slice(dot).toLowerCase());
}

function stripBrandAllowances(line: string, tokens: readonly string[]): string {
  let out = line;
  for (const token of tokens) {
    if (token.endsWith("_")) {
      out = out.replace(new RegExp(`${escapeRegExp(token)}[A-Z0-9_]*`, "g"), "");
    } else {
      out = out.replaceAll(token, "");
    }
  }
  return out;
}

function phrasePattern(phrase: { text: string; caseSensitive: boolean }): RegExp {
  const flags = phrase.caseSensitive ? "" : "i";
  return new RegExp(`\\b${escapeRegExp(phrase.text)}\\b`, flags);
}

function hasEmDash(line: string): boolean {
  if (line.includes(String.fromCharCode(0x2014))) return true;
  const entities = ["&" + "mdash;", "&#" + "8212;", "&#x" + "2014;"];
  const lower = line.toLowerCase();
  return entities.some((entity) => lower.includes(entity));
}

export function findingsInText(path: string, text: string, config: GuardConfig): Finding[] {
  if (isAllowlisted(path, config)) return [];
  const findings: Finding[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineNo = index + 1;
    if (hasEmDash(line)) {
      findings.push({ path, line: lineNo, rule: "em-dash", detail: "em dash in our copy" });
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

    for (const phrase of config.bannedPhrases) {
      if (phrasePattern(phrase).test(line)) {
        findings.push({
          path,
          line: lineNo,
          rule: "banned-phrase",
          detail: "excluded feature name",
        });
        break;
      }
    }

    const stripped = stripBrandAllowances(line, config.brandAllowTokens);
    for (const phrase of config.brandPhrases) {
      if (new RegExp(`\\b${escapeRegExp(phrase)}\\b`, "i").test(stripped)) {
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
  return findings;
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
    if (!shouldScan(posix)) continue;
    const buf = readFileSync(resolve(root, rel));
    if (buf.includes(0)) continue;
    findings.push(...findingsInText(posix, buf.toString("utf8"), config));
  }
  return findings;
}
