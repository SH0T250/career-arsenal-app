import { describe, expect, it } from "vitest";
import { accentIds } from "../arsenal/public/js/settings-model.js";
import { customProperties, readPublic } from "./shell-paths.ts";

/**
 * The committed record of the War Room design values. Changing a token means
 * changing it here too, on purpose.
 */
const ROOT_TOKENS: Readonly<Record<string, string>> = {
  "--ground": "#0a0f11",
  "--surface": "#11181b",
  "--surface-raised": "#172125",
  "--line": "#22303a",
  "--line-strong": "#2e404b",
  "--ink": "#e8f0f1",
  "--muted": "#a3b3b8",
  "--faint": "#80939a",
  "--violet": "#8b84ff",
  "--gold": "#e4b65a",
  "--radius-2xl": "22px",
  "--radius-xl": "18px",
  "--radius-lg": "14px",
  "--radius-md": "12px",
  "--radius-sm": "10px",
  "--radius-xs": "6px",
  "--radius-pill": "999px",
  "--space-1": "4px",
  "--space-2": "8px",
  "--space-3": "12px",
  "--space-4": "16px",
  "--space-6": "24px",
  "--space-8": "32px",
  "--space-12": "48px",
  "--text-small": "0.75rem",
  "--text-body": "0.9375rem",
  "--text-title": "1.125rem",
  "--text-display": "1.75rem",
  "--rail-width": "84px",
  "--dock-height": "71px",
  "--topbar-height": "72px",
};

const ACCENTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  mint: {
    "--accent": "#2ee59d",
    "--accent-ink": "#04140d",
    "--accent-soft": "rgb(46 229 157 / 14%)",
  },
  ice: {
    "--accent": "#66d9f7",
    "--accent-ink": "#04141b",
    "--accent-soft": "rgb(102 217 247 / 14%)",
  },
  amber: {
    "--accent": "#f2b84b",
    "--accent-ink": "#1a1102",
    "--accent-soft": "rgb(242 184 75 / 14%)",
  },
  silver: {
    "--accent": "#c4d1d6",
    "--accent-ink": "#0b1114",
    "--accent-soft": "rgb(196 209 214 / 14%)",
  },
  red: {
    "--accent": "#ff6b81",
    "--accent-ink": "#1c0408",
    "--accent-soft": "rgb(255 107 129 / 14%)",
  },
  blue: {
    "--accent": "#66aaff",
    "--accent-ink": "#041021",
    "--accent-soft": "rgb(102 170 255 / 14%)",
  },
};

const css = readPublic("css/tokens.css");

describe("War Room design tokens", () => {
  it("defines every War Room value on :root", () => {
    const root = customProperties(css, ":root");
    for (const [name, value] of Object.entries(ROOT_TOKENS)) {
      expect(root.get(name), name).toBe(value);
    }
  });

  it("uses the radii 22, 18, 14, 12, 10, 6 and 999", () => {
    const root = customProperties(css, ":root");
    const radii = [...root.entries()]
      .filter(([name]) => name.startsWith("--radius-"))
      .map(([, value]) => Number.parseInt(value, 10));
    expect(radii).toEqual([22, 18, 14, 12, 10, 6, 999]);
  });

  it("makes Mint the default accent, on :root and on [data-accent=mint]", () => {
    const mint = customProperties(css, ':root, [data-accent="mint"]');
    expect(Object.fromEntries(mint)).toEqual(ACCENTS.mint);
  });

  it("defines every accent in settings-model.js and no extra orphan [data-accent] blocks", () => {
    for (const id of ["ice", "amber", "silver", "red", "blue"]) {
      const props = customProperties(css, `[data-accent="${id}"]`);
      expect(Object.fromEntries(props), id).toEqual(ACCENTS[id]);
    }
    const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const cssAccents = [
      ...new Set(
        [
          ...withoutComments.matchAll(/\[data-accent\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\]\s]+))\]/g),
        ].map((m) => m[1] ?? m[2] ?? m[3] ?? ""),
      ),
    ].sort();
    expect(cssAccents).toEqual([...accentIds()].sort());
  });

  it("puts Outfit first in the sans stack and JetBrains Mono first in the mono stack", () => {
    const root = customProperties(css, ":root");
    expect(root.get("--font-sans")?.startsWith('"Outfit",')).toBe(true);
    expect(root.get("--font-mono")?.startsWith('"JetBrains Mono",')).toBe(true);
  });

  it("starts the page on the War Room ground with Mint", () => {
    const html = readPublic("index.html");
    expect(html).toContain('<html lang="en" data-accent="mint">');
    expect(html).not.toContain("data-look");
  });

  it("keeps every color in shell.css and settings.css a token, not a literal", () => {
    for (const file of ["css/shell.css", "css/settings.css"]) {
      const source = readPublic(file).replace(/\/\*[\s\S]*?\*\//g, "");
      expect(source, file).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
  });
});
