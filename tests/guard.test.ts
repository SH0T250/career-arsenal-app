import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findingsInText, loadGuardConfig, scanRepository } from "../arsenal/src/guard.ts";
import { findRepoRoot } from "../arsenal/src/paths.ts";

const root = findRepoRoot(fileURLToPath(new URL(".", import.meta.url)));
const config = loadGuardConfig(root);

describe("repository guard", () => {
  it("accepts the files we wrote", () => {
    expect(scanRepository(root, config)).toEqual([]);
  });

  it("flags a configured excluded phrase outside the allowlist", () => {
    const phrase = config.bannedPhrases[0];
    expect(phrase).toBeDefined();
    const findings = findingsInText("notes.md", `see ${phrase?.text ?? ""} here`, config);
    expect(findings.some((finding) => finding.rule === "banned-phrase")).toBe(true);
    const allowed = config.allowlist[0];
    expect(allowed).toBeDefined();
    expect(findingsInText(allowed ?? "", `see ${phrase?.text ?? ""} here`, config)).toEqual([]);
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
  });
});
