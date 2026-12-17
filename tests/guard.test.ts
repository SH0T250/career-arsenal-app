import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  findingsInText,
  isWoff2Font,
  loadGuardConfig,
  scanRepository,
} from "../arsenal/src/guard.ts";
import { findRepoRoot } from "../arsenal/src/paths.ts";

const root = findRepoRoot(fileURLToPath(new URL(".", import.meta.url)));
const config = loadGuardConfig(root);

describe("repository guard", () => {
  it("accepts the files we wrote", () => {
    expect(scanRepository(root, config)).toEqual([]);
  });

  it("flags a configured excluded phrase, including inside a brand allowlist file", () => {
    const phrase = config.bannedPhrases[0];
    expect(phrase).toBeDefined();
    const findings = findingsInText("notes.md", `see ${phrase?.text ?? ""} here`, config);
    expect(findings.some((finding) => finding.rule === "banned-phrase")).toBe(true);
    expect(
      findingsInText("NOTICE", `see ${phrase?.text ?? ""} here`, config).some(
        (finding) => finding.rule === "banned-phrase",
      ),
    ).toBe(true);
    expect(
      findingsInText("arsenal/guard.config.json", phrase?.text ?? "", config).some(
        (finding) => finding.rule === "banned-phrase",
      ),
    ).toBe(false);
  });

  it("folds case and whitespace, and decodes dash entities", () => {
    const left = "sta" + "ck";
    const scorePart = "sco" + "re";
    const lanePart = "la" + "ne";
    const spaced = [left, scorePart].join("  ");
    const underscored = [left, lanePart].join("_");
    const lowerCapacity = ["cap", "acity"].join("");
    expect(findingsInText("n.md", spaced, config).some((f) => f.rule === "banned-phrase")).toBe(
      true,
    );
    expect(
      findingsInText("n.md", underscored, config).some((f) => f.rule === "banned-phrase"),
    ).toBe(true);
    expect(
      findingsInText("n.md", lowerCapacity, config).some((f) => f.rule === "banned-phrase"),
    ).toBe(true);
    const hexEntity = "&#x" + "02014;";
    const decimalEntity = "&#" + "08212;";
    const enDash = String.fromCharCode(0x2013);
    expect(findingsInText("n.md", hexEntity, config).some((f) => f.rule === "em-dash")).toBe(true);
    expect(findingsInText("n.md", decimalEntity, config).some((f) => f.rule === "em-dash")).toBe(
      true,
    );
    expect(findingsInText("n.md", enDash, config).some((f) => f.rule === "em-dash")).toBe(true);
    const dash = String.fromCharCode(0x2014);
    expect(
      findingsInText("LICENSE", `Hello ${dash}`, config).some((f) => f.rule === "em-dash"),
    ).toBe(true);
  });

  it("opens a tracked tsv instead of trusting the extension list", () => {
    const dir = mkdtempSync(join(tmpdir(), "arsenal-guard-"));
    execFileSync("git", ["init"], { cwd: dir });
    const phrase = config.bannedPhrases.find((item) => item.text.includes("score"))?.text ?? "";
    writeFileSync(join(dir, "probe.tsv"), `col\n${phrase}\n`);
    const hidden = Buffer.from(`hidden ${String.fromCharCode(0x2014)}`, "utf8");
    writeFileSync(join(dir, "probe-nul.md"), Buffer.concat([Buffer.from([0]), hidden]));
    execFileSync("git", ["add", "probe.tsv", "probe-nul.md"], { cwd: dir });
    const findings = scanRepository(dir, config);
    expect(
      findings.some((finding) => finding.path === "probe.tsv" && finding.rule === "banned-phrase"),
    ).toBe(true);
    expect(
      findings.some((finding) => finding.path === "probe-nul.md" && finding.rule === "em-dash"),
    ).toBe(true);
  });

  it("flags an em dash and accepts a normal hyphen", () => {
    const dash = String.fromCharCode(0x2014);
    expect(findingsInText("README.md", `Hello ${dash} world`, config).map((f) => f.rule)).toContain(
      "em-dash",
    );
    const entity = "&" + "mdash;";
    expect(
      findingsInText("README.md", `Hello ${entity} world`, config).map((f) => f.rule),
    ).toContain("em-dash");
    expect(findingsInText("README.md", "Hello - world", config)).toEqual([]);
  });

  it("flags a non-example email and a home directory, and allows engine env names", () => {
    const email = ["pat", "gmail.com"].join("@");
    expect(
      findingsInText("a.md", `write ${email}`, config).some((f) => f.rule === "personal-data"),
    ).toBe(true);
    expect(findingsInText("a.md", "write quinn.hale@example.com", config)).toEqual([]);
    const home = ["", "Users", "someone"].join("/");
    expect(
      findingsInText("a.md", `open ${home}`, config).some((f) => f.rule === "personal-data"),
    ).toBe(true);
    expect(findingsInText("README.md", "Set CAREER_OPS_ROOT to a folder.", config)).toEqual([]);
  });

  it("flags the upstream product name and ignores it on the allowlist", () => {
    const phrase = config.brandPhrases[0];
    expect(phrase).toBeDefined();
    expect(
      findingsInText("README.md", `the ${phrase ?? ""} project`, config).some(
        (f) => f.rule === "brand",
      ),
    ).toBe(true);
    const notice = config.allowlist.find((path) => path === "NOTICE");
    expect(notice).toBe("NOTICE");
    expect(findingsInText("NOTICE", `credit the ${phrase ?? ""} project`, config)).toEqual([]);
    const underscoredBrand = ["care", "er_ops"].join("");
    expect(
      findingsInText("README.md", underscoredBrand, config).some(
        (finding) => finding.rule === "brand",
      ),
    ).toBe(true);
  });

  describe("WOFF2 fonts", () => {
    const dash = String.fromCharCode(0x2014);
    const SHIPPED = [
      "arsenal/public/fonts/outfit-latin-wght-normal.woff2",
      "arsenal/public/fonts/jetbrains-mono-latin-wght-normal.woff2",
    ];

    /** A buffer with a valid WOFF2 header whose payload holds an em dash. */
    function fakeFont(overrides: { flavor?: string; length?: number; size?: number } = {}): Buffer {
      const size = overrides.size ?? 64;
      const bytes = Buffer.alloc(size, 0x41);
      bytes.write("wOF2", 0, "latin1");
      bytes.write(overrides.flavor ?? "OTTO", 4, "latin1");
      bytes.writeUInt32BE(overrides.length ?? size, 8);
      if (size >= 51) bytes.write(dash, 48, "utf8");
      return bytes;
    }

    it.each(SHIPPED)("skips the shipped font %s", (path) => {
      expect(isWoff2Font(path, readFileSync(join(root, path)))).toBe(true);
    });

    it("skips a valid header under the font folder, with either flavor and any case", () => {
      expect(isWoff2Font("arsenal/public/fonts/a.woff2", fakeFont())).toBe(true);
      expect(isWoff2Font("arsenal/public/fonts/a.WOFF2", fakeFont())).toBe(true);
      const trueType = fakeFont({ flavor: "\u0000\u0001\u0000\u0000" });
      expect(isWoff2Font("arsenal/public/fonts/a.woff2", trueType)).toBe(true);
    });

    it("rejects a font outside the font folder, whatever its bytes", () => {
      expect(isWoff2Font("elsewhere/a.woff2", fakeFont())).toBe(false);
      expect(isWoff2Font("arsenal/public/other/a.woff2", fakeFont())).toBe(false);
      expect(isWoff2Font("arsenal/public/fonts-extra/a.woff2", fakeFont())).toBe(false);
      expect(isWoff2Font("a.woff2", fakeFont())).toBe(false);
    });

    it("rejects the wrong extension, a missing or wrong signature, and a bad header", () => {
      expect(isWoff2Font("arsenal/public/fonts/a.woff", fakeFont())).toBe(false);
      expect(isWoff2Font("arsenal/public/fonts/a.txt", fakeFont())).toBe(false);
      expect(isWoff2Font("arsenal/public/fonts/a.woff2", Buffer.from(dash, "utf8"))).toBe(false);
      const borrowed = Buffer.concat([Buffer.from("wOF2", "latin1"), Buffer.from(dash, "utf8")]);
      expect(isWoff2Font("arsenal/public/fonts/a.woff2", borrowed)).toBe(false);
      expect(isWoff2Font("arsenal/public/fonts/a.woff2", fakeFont({ flavor: "text" }))).toBe(false);
      expect(isWoff2Font("arsenal/public/fonts/a.woff2", fakeFont({ length: 65 }))).toBe(false);
      expect(isWoff2Font("arsenal/public/fonts/a.woff2", fakeFont({ length: 63 }))).toBe(false);
      expect(isWoff2Font("arsenal/public/fonts/a.woff2", fakeFont({ size: 47 }))).toBe(false);
    });

    it("scans every font-like file that does not qualify", () => {
      const dir = mkdtempSync(join(tmpdir(), "arsenal-guard-font-"));
      execFileSync("git", ["init"], { cwd: dir });
      mkdirSync(join(dir, "arsenal", "public", "fonts"), { recursive: true });
      mkdirSync(join(dir, "elsewhere"), { recursive: true });
      const phrase = config.bannedPhrases.find((item) => item.text.includes("score"))?.text ?? "";
      const listed = "arsenal/public/fonts/real.woff2";
      const outside = "elsewhere/real.woff2";
      const fakeText = "arsenal/public/fonts/fake.woff2";
      writeFileSync(join(dir, listed), fakeFont());
      writeFileSync(join(dir, outside), fakeFont());
      writeFileSync(join(dir, fakeText), `wOF2 ${phrase} ${dash}\n`);
      execFileSync("git", ["add", listed, outside, fakeText], { cwd: dir });
      const findings = scanRepository(dir, config);
      expect(findings.filter((finding) => finding.path === listed)).toEqual([]);
      expect(findings.some((f) => f.path === outside && f.rule === "em-dash")).toBe(true);
      expect(findings.some((f) => f.path === fakeText && f.rule === "banned-phrase")).toBe(true);
      expect(findings.some((f) => f.path === fakeText && f.rule === "em-dash")).toBe(true);
    });
  });
});
