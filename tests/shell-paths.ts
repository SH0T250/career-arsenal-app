import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { findRepoRoot } from "../arsenal/src/paths.ts";

/** Shared paths and readers for the design shell tests. */
export const repoRoot = findRepoRoot(fileURLToPath(new URL(".", import.meta.url)));
export const publicDir = join(repoRoot, "arsenal", "public");

/** Every file under arsenal/public, as forward-slash paths relative to it. */
export function publicFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relative(publicDir, full).split(sep).join("/"));
    }
  };
  walk(publicDir);
  return out.sort();
}

/** The app's own code and markup: HTML, CSS and JS. License texts and fonts are not code. */
export function publicCodeFiles(): string[] {
  return publicFiles().filter((file) => [".html", ".css", ".js"].includes(extname(file)));
}

export function readPublic(file: string): string {
  return readFileSync(join(publicDir, file), "utf8");
}

/** Custom properties declared inside the first rule whose selector list is exactly selector. */
export function customProperties(css: string, selector: string): Map<string, string> {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const rule = rules.find((match) => (match[1] ?? "").replace(/\s+/g, " ").trim() === selector);
  const props = new Map<string, string>();
  for (const decl of (rule?.[2] ?? "").split(";")) {
    const at = decl.indexOf(":");
    if (at === -1) continue;
    const name = decl.slice(0, at).trim();
    if (name.startsWith("--"))
      props.set(
        name,
        decl
          .slice(at + 1)
          .replace(/\s+/g, " ")
          .trim(),
      );
  }
  return props;
}

/** WCAG 2 relative luminance of a #rrggbb color. */
export function luminance(hex: string): number {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!match) throw new Error(`Not a #rrggbb color: ${hex}`);
  const [r, g, b] = [match[1], match[2], match[3]].map((part) => {
    const channel = Number.parseInt(part ?? "0", 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

/** WCAG 2 contrast ratio between two #rrggbb colors, from 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}
