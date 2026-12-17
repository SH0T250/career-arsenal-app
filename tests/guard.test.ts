import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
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

  it("skips only real WOFF2 fonts, so a renamed text file is still scanned", () => {
    const dash = String.fromCharCode(0x2014);
    const font = Buffer.concat([Buffer.from("wOF2", "latin1"), Buffer.from(dash, "utf8")]);
    expect(isWoff2Font("arsenal/public/fonts/a.woff2", font)).toBe(true);
    expect(isWoff2Font("arsenal/public/fonts/A.WOFF2", font)).toBe(true);
    expect(isWoff2Font("arsenal/public/fonts/a.woff", font)).toBe(false);
    expect(isWoff2Font("arsenal/public/fonts/a.woff2", Buffer.from(dash, "utf8"))).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "arsenal-guard-font-"));
    execFileSync("git", ["init"], { cwd: dir });
    const phrase = config.bannedPhrases.find((item) => item.text.includes("score"))?.text ?? "";
    writeFileSync(join(dir, "real.woff2"), font);
    writeFileSync(join(dir, "fake.woff2"), `${phrase} ${dash}\n`);
    execFileSync("git", ["add", "real.woff2", "fake.woff2"], { cwd: dir });
    const findings = scanRepository(dir, config);
    expect(findings.filter((finding) => finding.path === "real.woff2")).toEqual([]);
    expect(findings.some((f) => f.path === "fake.woff2" && f.rule === "banned-phrase")).toBe(true);
    expect(findings.some((f) => f.path === "fake.woff2" && f.rule === "em-dash")).toBe(true);
  });
});
