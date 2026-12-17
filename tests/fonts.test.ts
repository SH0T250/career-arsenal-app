import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { publicDir, publicFiles, readPublic } from "./shell-paths.ts";

const FONTS = [
  {
    family: "Outfit",
    file: "fonts/outfit-latin-wght-normal.woff2",
    license: "fonts/OFL-Outfit.txt",
    copyright: "The Outfit Project Authors",
  },
  {
    family: "JetBrains Mono",
    file: "fonts/jetbrains-mono-latin-wght-normal.woff2",
    license: "fonts/OFL-JetBrainsMono.txt",
    copyright: "The JetBrains Mono Project Authors",
  },
] as const;

describe("self-hosted fonts", () => {
  it("bundles exactly the two font files", () => {
    expect(publicFiles().filter((file) => file.endsWith(".woff2"))).toEqual(
      FONTS.map((font) => font.file).sort(),
    );
  });

  it.each(FONTS)("ships $family as a real WOFF2 file of sane size", (font) => {
    const bytes = readFileSync(join(publicDir, font.file));
    expect(bytes.subarray(0, 4).toString("latin1")).toBe("wOF2");
    expect(statSync(join(publicDir, font.file)).size).toBeLessThan(200 * 1024);
  });

  it.each(FONTS)("ships the SIL Open Font License 1.1 next to $family", (font) => {
    const text = readPublic(font.license);
    expect(text).toContain(font.copyright);
    expect(text).toContain("SIL Open Font License, Version 1.1");
    expect(text).toContain("PERMISSION & CONDITIONS");
  });

  it.each(FONTS)("declares $family in fonts.css from the local file", (font) => {
    const css = readPublic("css/fonts.css");
    const face = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)]
      .map((match) => match[1] ?? "")
      .find((body) => body.includes(`font-family: "${font.family}";`));
    expect(face).toBeDefined();
    expect(face).toContain(`src: url("/${font.file}") format("woff2");`);
    expect(face).toContain("font-display: swap;");
  });
});
