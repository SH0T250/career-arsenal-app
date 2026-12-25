import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  findingsInText,
  isShippedFont,
  loadGuardConfig,
  scanRepository,
  SHIPPED_FONT_HASHES,
} from "../arsenal/src/guard.ts";
import { findRepoRoot } from "../arsenal/src/paths.ts";

const root = findRepoRoot(fileURLToPath(new URL(".", import.meta.url)));
const config = loadGuardConfig(root);

describe("repository guard", () => {
  it(
    "accepts the files we wrote",
    () => {
      expect(scanRepository(root, config)).toEqual([]);
    },
    // Scanning the whole repository can take longer than the 5 s default on slow CI runners.
    20_000,
  );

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

  describe("shipped fonts", () => {
    const dash = String.fromCharCode(0x2014);
    const SHIPPED = [
      "arsenal/public/fonts/outfit-latin-wght-normal.woff2",
      "arsenal/public/fonts/jetbrains-mono-latin-wght-normal.woff2",
    ];

    /** A full-size file with a valid WOFF2 header whose payload holds an em dash. */
    function fakeFont(): Buffer {
      const bytes = Buffer.alloc(64, 0x41);
      bytes.write("wOF2", 0, "latin1");
      bytes.write("OTTO", 4, "latin1");
      bytes.writeUInt32BE(64, 8);
      bytes.write(dash, 48, "utf8");
      return bytes;
    }

    it("lists exactly the two shipped fonts", () => {
      expect(Object.keys(SHIPPED_FONT_HASHES).sort()).toEqual([...SHIPPED].sort());
    });

    it.each(SHIPPED)("skips the real file %s, which matches its pinned digest", (path) => {
      expect(isShippedFont(path, readFileSync(join(root, path)))).toBe(true);
    });

    it.each(SHIPPED)("scans %s after any one byte changes", (path) => {
      const real = readFileSync(join(root, path));
      for (const index of [0, 4, 11, Math.floor(real.length / 2), real.length - 1]) {
        const changed = Buffer.from(real);
        changed[index] = (changed[index] ?? 0) ^ 0xff;
        expect(isShippedFont(path, changed), `byte ${index}`).toBe(false);
      }
      expect(isShippedFont(path, Buffer.concat([real, Buffer.from("x")]))).toBe(false);
      expect(isShippedFont(path, real.subarray(0, real.length - 1))).toBe(false);
    });

    it("does not skip real font bytes under another name or folder", () => {
      const real = readFileSync(join(root, SHIPPED[0] ?? ""));
      expect(isShippedFont("arsenal/public/fonts/copy.woff2", real)).toBe(false);
      expect(isShippedFont("elsewhere/outfit-latin-wght-normal.woff2", real)).toBe(false);
      expect(isShippedFont("arsenal/public/fonts/OUTFIT-LATIN-WGHT-NORMAL.WOFF2", real)).toBe(
        false,
      );
      // Each digest belongs to its own file.
      expect(isShippedFont(SHIPPED[1] ?? "", real)).toBe(false);
    });

    it("does not skip names that only look like list entries", () => {
      const real = readFileSync(join(root, SHIPPED[0] ?? ""));
      for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty", ""]) {
        expect(isShippedFont(name, real), name).toBe(false);
      }
    });

    it("scans a full-size file with a valid header in the font folder that is not listed", () => {
      const dir = mkdtempSync(join(tmpdir(), "arsenal-guard-font-"));
      execFileSync("git", ["init"], { cwd: dir });
      mkdirSync(join(dir, "arsenal", "public", "fonts"), { recursive: true });
      const phrase = config.bannedPhrases.find((item) => item.text.includes("score"))?.text ?? "";
      const unlisted = "arsenal/public/fonts/extra.woff2";
      const tampered = SHIPPED[0] ?? "";
      const fakeText = "arsenal/public/fonts/fake.woff2";
      writeFileSync(join(dir, unlisted), fakeFont());
      writeFileSync(
        join(dir, tampered),
        Buffer.concat([readFileSync(join(root, tampered)), Buffer.from(dash, "utf8")]),
      );
      writeFileSync(join(dir, fakeText), `wOF2 ${phrase} ${dash}\n`);
      writeFileSync(join(dir, SHIPPED[1] ?? ""), readFileSync(join(root, SHIPPED[1] ?? "")));
      execFileSync("git", ["add", unlisted, tampered, fakeText, SHIPPED[1] ?? ""], { cwd: dir });
      const findings = scanRepository(dir, config);
      expect(findings.some((f) => f.path === unlisted && f.rule === "em-dash")).toBe(true);
      expect(findings.some((f) => f.path === tampered && f.rule === "em-dash")).toBe(true);
      expect(findings.some((f) => f.path === fakeText && f.rule === "banned-phrase")).toBe(true);
      expect(findings.some((f) => f.path === fakeText && f.rule === "em-dash")).toBe(true);
      // The untouched shipped font is skipped.
      expect(findings.filter((f) => f.path === SHIPPED[1])).toEqual([]);
      // Positive control: a plain tracked file with a banned phrase is still caught in the same scan.
      writeFileSync(join(dir, "note.md"), `Bad ${phrase} ${dash}\n`);
      execFileSync("git", ["add", "note.md"], { cwd: dir });
      const withNote = scanRepository(dir, config);
      expect(withNote.some((f) => f.path === "note.md" && f.rule === "banned-phrase")).toBe(true);
      expect(withNote.some((f) => f.path === "note.md" && f.rule === "em-dash")).toBe(true);
    });
  });
});
