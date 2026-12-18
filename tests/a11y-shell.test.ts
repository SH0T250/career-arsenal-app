import { describe, expect, it } from "vitest";
import { contrastRatio, customProperties, readPublic } from "./shell-paths.ts";

const html = readPublic("index.html");
const shellCss = readPublic("css/shell.css");
const settingsCss = readPublic("css/settings.css");
const tokens = readPublic("css/tokens.css");
const root = customProperties(tokens, ":root");

const ACCENT_SELECTORS: readonly [string, string][] = [
  ["mint", ':root, [data-accent="mint"]'],
  ["ice", '[data-accent="ice"]'],
  ["amber", '[data-accent="amber"]'],
  ["silver", '[data-accent="silver"]'],
  ["red", '[data-accent="red"]'],
  ["blue", '[data-accent="blue"]'],
];

function token(map: Map<string, string>, name: string): string {
  const value = map.get(name);
  if (!value) throw new Error(`Missing token ${name}`);
  return value;
}

describe("design shell accessibility", () => {
  it("sets the page language, viewport and color scheme", () => {
    expect(html).toMatch(/<html lang="en"/);
    expect(html).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    );
    expect(html).toContain('<meta name="color-scheme" content="dark" />');
  });

  it("starts with a skip link to the main content", () => {
    const body = html.slice(html.indexOf("<body>"));
    const firstLink = /<a\b[^>]*>/.exec(body)?.[0] ?? "";
    expect(firstLink).toContain('class="skip-link"');
    expect(firstLink).toContain('href="#main"');
    expect(html).toContain('<main class="content" id="main" tabindex="-1">');
  });

  it("has header, named nav and main landmarks", () => {
    expect(html).toMatch(/<header class="topbar">/);
    expect(html).toMatch(/<nav class="rail" id="rail" aria-label="Main">/);
    expect(html.match(/<main\b/g)).toHaveLength(1);
  });

  it("names the brand link and marks the decorative logo image", () => {
    expect(html).toContain('aria-label="Career Arsenal, go to Overview"');
    for (const img of html.match(/<img\b[^>]*>/g) ?? []) {
      expect(img).toMatch(/\salt="[^"]*"/);
      expect(img).toMatch(/\swidth="\d+"/);
      expect(img).toMatch(/\sheight="\d+"/);
    }
  });

  it("shows a visible focus ring and honors reduced motion", () => {
    expect(shellCss).toMatch(/:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\)/);
    expect(settingsCss).toMatch(
      /\.accent-option:has\(\.accent-radio:focus-visible\)\s*\{[^}]*outline:\s*2px solid var\(--accent\)/,
    );
    const start = shellCss.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(start).toBeGreaterThan(-1);
    const block = shellCss.slice(start);
    expect(block).toMatch(/transition-duration:\s*0\.01ms\s*!important/);
    expect(block).toMatch(/animation-duration:\s*0\.01ms\s*!important/);
    expect(block).toMatch(/scroll-behavior:\s*auto\s*!important/);
  });

  it("has no safe-area code that the viewport settings would leave inert", () => {
    expect(html).not.toContain("viewport-fit=cover");
    expect(shellCss).not.toContain("env(safe-area-inset");
    expect(settingsCss).not.toContain("env(safe-area-inset");
  });

  it("switches to the bottom dock at 900 px and under, and keeps the main focus ring", () => {
    expect(shellCss).toMatch(/\.content:focus-visible\s*\{[^}]*outline-offset:\s*-2px/);
    expect(shellCss).not.toMatch(/\.content:focus\s*\{/);
    expect(shellCss).toContain("@media (max-width: 900px)");
    expect(token(root, "--rail-width")).toBe("84px");
  });

  it("uses no text size under 11.5 px", () => {
    for (const [name, value] of root) {
      if (!name.startsWith("--text-")) continue;
      expect(Number.parseFloat(value) * 16, name).toBeGreaterThanOrEqual(11.5);
    }
    for (const cssText of [shellCss, settingsCss]) {
      for (const match of cssText.matchAll(/font-size:\s*([\d.]+)(px|rem)/g)) {
        const px = Number(match[1]) * (match[2] === "rem" ? 16 : 1);
        expect(px).toBeGreaterThanOrEqual(11.5);
      }
    }
  });

  it("keeps every text color and every accent at 4.5:1 or better on every ground", () => {
    const grounds = ["--ground", "--surface", "--surface-raised"];
    const texts = ["--ink", "--muted", "--faint", "--violet", "--gold"];
    for (const ground of grounds) {
      for (const text of texts) {
        const ratio = contrastRatio(token(root, text), token(root, ground));
        expect(ratio, `${text} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const [name, selector] of ACCENT_SELECTORS) {
        const map = customProperties(tokens, selector);
        const ratio = contrastRatio(token(map, "--accent"), token(root, ground));
        expect(ratio, `${name} --accent on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps every accent ink readable on its accent, and the ink on the main ground", () => {
    for (const [name, selector] of ACCENT_SELECTORS) {
      const map = customProperties(tokens, selector);
      const ratio = contrastRatio(token(map, "--accent-ink"), token(map, "--accent"));
      expect(ratio, `${name} --accent-ink on --accent`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio(token(root, "--ink"), "#0a0f11")).toBeGreaterThan(4.5);
  });

  it("keeps text and accents at 4.5:1 or better on blended --accent-soft tints", () => {
    const blend = (rgba: string, bgHex: string): string => {
      const m = /^rgb\((\d+)\s+(\d+)\s+(\d+)\s*\/\s*(\d+)%\)$/.exec(rgba);
      if (!m) throw new Error(`Unexpected rgb/alpha token: ${rgba}`);
      const alpha = Number(m[4]) / 100;
      const bg = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(bgHex);
      if (!bg) throw new Error(`Unexpected hex: ${bgHex}`);
      const ch = [0, 1, 2].map((i) => {
        const fgC = Number(m[i + 1]);
        const bgC = Number.parseInt(bg[i + 1] ?? "0", 16);
        return Math.round(alpha * fgC + (1 - alpha) * bgC)
          .toString(16)
          .padStart(2, "0");
      });
      return `#${ch.join("")}`;
    };
    const surface = token(root, "--surface");
    const ink = token(root, "--ink");
    const muted = token(root, "--muted");
    for (const [name, selector] of ACCENT_SELECTORS) {
      const map = customProperties(tokens, selector);
      const tinted = blend(token(map, "--accent-soft"), surface);
      expect(
        contrastRatio(token(map, "--accent"), tinted),
        `${name} --accent on tinted surface`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(ink, tinted), `${name} --ink on tinted surface`).toBeGreaterThanOrEqual(
        4.5,
      );
      expect(
        contrastRatio(muted, tinted),
        `${name} --muted on tinted surface`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("includes forced-colors styling for settings and nav, swatch color-adjust, and a 44 px Reset target", () => {
    expect(settingsCss).toContain("@media (forced-colors: active)");
    expect(settingsCss).toContain("forced-color-adjust: none");
    expect(shellCss).toContain("@media (forced-colors: active)");
    expect(settingsCss).toMatch(/\.settings-reset\s*\{[^}]*min-height:\s*44px/);
  });

  it("checks contrast with the WCAG formula", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  });
});
