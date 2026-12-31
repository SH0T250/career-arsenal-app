import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import {
  MAX_PROFILE_DOC_BYTES,
  MAX_PROFILE_YAML_BYTES,
  parseMarkdownBlocks,
  readWorkspaceProfile,
  sanitizeExternalUrl,
  stripInlineMarkdown,
} from "../arsenal/src/profile/reader.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const demoDir = join(repoRoot, "demo");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("profile reader helpers", () => {
  it("sanitizes external URLs and blocks unsafe schemes", () => {
    expect(sanitizeExternalUrl("https://example.com/profile")).toBe("https://example.com/profile");
    expect(sanitizeExternalUrl("http://example.com/a")).toBe("http://example.com/a");
    expect(sanitizeExternalUrl("github.com/example-user")).toBe("https://github.com/example-user");
    expect(sanitizeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeExternalUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeExternalUrl("file:///etc/passwd")).toBeNull();
    expect(sanitizeExternalUrl("mailto:test@example.com")).toBeNull();
    expect(sanitizeExternalUrl("https://user:secret@example.com/demo")).toBeNull();
    expect(sanitizeExternalUrl("https://token@example.com/demo")).toBeNull();
    expect(sanitizeExternalUrl("https://example.com/demo?password=123")).toBeNull();
    expect(sanitizeExternalUrl("https://example.com/demo#token=abc")).toBeNull();
    expect(sanitizeExternalUrl("not a url")).toBeNull();
    expect(sanitizeExternalUrl("")).toBeNull();
    expect(sanitizeExternalUrl(null)).toBeNull();
  });

  it("strips inline markdown cleanly for textContent rendering", () => {
    expect(stripInlineMarkdown("Built **fast** `pipelines` with [docs](https://example.com)")).toBe(
      "Built fast pipelines with docs",
    );
    expect(stripInlineMarkdown("*Italic* and _underlined_ text")).toBe(
      "Italic and underlined text",
    );
  });

  it("parses adversarial 256 KB markdown with unclosed tokens and huge tables in linear time", () => {
    const start = performance.now();
    const evil =
      "[".repeat(40_000) +
      "\n" +
      "# Same\n".repeat(1_000) +
      "| A | B |\n| --- | --- |\n" +
      "| x\\|y | z |\n".repeat(1_500) +
      "\n<!-- ".repeat(5_000);
    const parsed = parseMarkdownBlocks(evil);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(1500);
    const table = parsed.blocks.find((b) => b.type === "table");
    expect(table?.type).toBe("table");
    if (table?.type === "table") {
      expect(table.rows[0]).toEqual(["x|y", "z"]);
      expect(table.rows.length).toBeLessThanOrEqual(1000);
    }
  });

  it("parses markdown blocks, headings, lists, quotes, code fences, and strips HTML comments", () => {
    const md = [
      "<!-- hidden comment -->",
      "# Main Title",
      "",
      "First paragraph line one",
      "line two.",
      "",
      "## Experience",
      "- Item one",
      "- Item two",
      "",
      "1. First step",
      "2. Second step",
      "",
      "> A helpful quote.",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "---",
      "",
      "## Experience",
      "",
      "## Experience 2",
      "",
      "| Role | Fit |",
      "| --- | --- |",
      "| Platform Engineer | Primary |",
      "",
      "<!-- unfinished secret comment password=12345",
    ].join("\n");

    const parsed = parseMarkdownBlocks(md);
    expect(parsed.headings).toEqual([
      { level: 1, text: "Main Title", id: "main-title" },
      { level: 2, text: "Experience", id: "experience" },
      { level: 2, text: "Experience", id: "experience-2" },
      { level: 2, text: "Experience 2", id: "experience-2-2" },
    ]);
    expect(parsed.sectionCount).toBe(4);
    expect(parsed.wordCount).toBeGreaterThan(15);
    expect(parsed.blocks.map((b) => b.type)).toEqual([
      "heading",
      "paragraph",
      "heading",
      "list",
      "list",
      "quote",
      "code",
      "rule",
      "heading",
      "heading",
      "table",
    ]);
    expect(JSON.stringify(parsed)).not.toContain("password=12345");
  });
});

describe("readWorkspaceProfile", () => {
  it("reads the fictional demo workspace cleanly", () => {
    const profile = readWorkspaceProfile(demoDir);
    expect(profile.filesLoaded).toBe(4);
    expect(profile.filesTotal).toBe(4);
    expect(profile.hasAnyFile).toBe(true);
    expect(profile.config.present).toBe(true);
    expect(profile.config.readable).toBe(true);
    expect(profile.config.parseError).toBeNull();
    expect(profile.config.identity.name).toBe("Quinn Hale");
    expect(profile.config.identity.email).toBe("quinn.hale@example.com");
    expect(profile.config.identity.location).toBe("Riverton, Exampleland");
    expect(profile.config.identity.timezone).toBe("Etc/UTC");
    expect(profile.config.targetRoles.primary).toEqual([
      "Platform Engineer",
      "Product Analyst",
      "Data Engineer",
    ]);
    expect(profile.config.compensation).toEqual({
      targetRange: null,
      min: 90000,
      max: 120000,
      currency: "USD",
      minimum: null,
      locationFlexibility: null,
    });
    expect(profile.config.narrative.summary).toContain("Fictional candidate");
    expect(profile.documents.cv.present).toBe(true);
    expect(profile.documents.cv.readable).toBe(true);
    expect(profile.documents.cv.headings[0]?.text).toBe("Quinn Hale");
    expect(profile.documents.narrative.present).toBe(true);
    expect(profile.documents.brief.present).toBe(true);
  });

  it("supports the nested upstream profile.yml schema and never exposes secret fields", () => {
    const root = makeTempDir("ca-profile-nested-");
    mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(
      join(root, "config", "profile.yml"),
      [
        "candidate:",
        '  full_name: "Jordan Vale"',
        '  title: "Staff Platform Engineer"',
        '  email: "jordan@example.com"',
        '  phone: "+1-555-0199"',
        '  location: "Riverdale, Exampleland"',
        '  github: "github.com/jordan-vale"',
        '  linkedin: "https://linkedin.com/in/jordan-vale"',
        '  portfolio_url: "javascript:alert(1)"',
        "  years_of_experience: 8",
        "target_roles:",
        "  primary:",
        '    - "Staff Platform Engineer"',
        "  archetypes:",
        '    - name: "Platform Engineer"',
        '      level: "Staff"',
        '      fit: "primary"',
        "compensation:",
        '  target_range: "$150K - $180K"',
        '  currency: "USD"',
        '  minimum: "$135K"',
        '  location_flexibility: "Remote preferred"',
        "location:",
        '  timezone: "UTC"',
        '  visa_status: "No sponsorship needed"',
        '  authorized_in: ["Exampleland"]',
        "  needs_sponsorship: false",
        "language:",
        '  output: "en"',
        "narrative:",
        '  headline: "Builder of reliable local-first systems"',
        '  exit_story: "Led platform migrations across three teams."',
        "  superpowers:",
        '    - "Observability"',
        '    - "SQLite indexing"',
        "  proof_points:",
        '    - name: "Deploy Engine"',
        '      url: "https://example.com/deploy"',
        '      hero_metric: "Cut build times 50%"',
        "  dashboard:",
        '    url: "https://example.com/demo"',
        '    password: "super-secret-password"',
      ].join("\n"),
    );

    const profile = readWorkspaceProfile(root);
    expect(profile.filesLoaded).toBe(1);
    expect(profile.config.identity.name).toBe("Jordan Vale");
    expect(profile.config.identity.title).toBe("Staff Platform Engineer");
    expect(profile.config.identity.yearsOfExperience).toBe(8);
    expect(profile.config.identity.links).toEqual([
      { label: "LinkedIn", url: "https://linkedin.com/in/jordan-vale" },
      { label: "GitHub", url: "https://github.com/jordan-vale" },
    ]);
    expect(profile.config.targetRoles.archetypes).toEqual([
      { name: "Platform Engineer", level: "Staff", fit: "primary" },
    ]);
    expect(profile.config.compensation.targetRange).toBe("$150K - $180K");
    expect(profile.config.narrative.headline).toBe("Builder of reliable local-first systems");
    expect(profile.config.narrative.proofPoints).toEqual([
      {
        name: "Deploy Engine",
        url: "https://example.com/deploy",
        heroMetric: "Cut build times 50%",
      },
    ]);
    expect(JSON.stringify(profile)).not.toContain("super-secret-password");
  });

  it("handles an empty or missing workspace gracefully", () => {
    const emptyRoot = makeTempDir("ca-profile-empty-");
    const empty = readWorkspaceProfile(emptyRoot);
    expect(empty.filesLoaded).toBe(0);
    expect(empty.hasAnyFile).toBe(false);
    expect(empty.config.present).toBe(false);
    expect(empty.documents.cv.present).toBe(false);

    const missing = readWorkspaceProfile(join(emptyRoot, "does-not-exist"));
    expect(missing.filesLoaded).toBe(0);
    expect(missing.hasAnyFile).toBe(false);
  });

  it("reports parseError on invalid YAML and non-object YAML without throwing", () => {
    const root = makeTempDir("ca-profile-bad-yaml-");
    mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(join(root, "config", "profile.yml"), "name: [unclosed");
    const bad = readWorkspaceProfile(root);
    expect(bad.config.present).toBe(true);
    expect(bad.config.readable).toBe(false);
    expect(bad.config.parseError).toContain("valid YAML");

    writeFileSync(join(root, "config", "profile.yml"), "- just\n- a list\n");
    const listRoot = readWorkspaceProfile(root);
    expect(listRoot.config.readable).toBe(false);
    expect(listRoot.config.parseError).toContain("key-value");
  });

  it("refuses directories, oversized YAML, and truncates oversized markdown", () => {
    const root = makeTempDir("ca-profile-limits-");
    mkdirSync(join(root, "config"), { recursive: true });
    mkdirSync(join(root, "cv.md"));
    writeFileSync(
      join(root, "config", "profile.yml"),
      "name: " + "a".repeat(MAX_PROFILE_YAML_BYTES + 10),
    );
    mkdirSync(join(root, "modes"), { recursive: true });
    writeFileSync(
      join(root, "modes", "_brief.md"),
      "# Brief\n\n" + "word ".repeat(MAX_PROFILE_DOC_BYTES / 3),
    );

    const profile = readWorkspaceProfile(root);
    expect(profile.config.readable).toBe(false);
    expect(profile.config.parseError).toContain("256 KB");
    expect(profile.documents.cv.readable).toBe(false);
    expect(profile.documents.cv.error).toContain("regular file");
    expect(profile.documents.brief.readable).toBe(true);
    expect(profile.documents.brief.truncated).toBe(true);
  });

  it.runIf(process.platform === "win32")(
    "refuses Windows directory junctions escaping the workspace root",
    () => {
      const root = makeTempDir("ca-profile-win-escape-");
      const outside = makeTempDir("ca-profile-win-outside-");
      writeFileSync(join(outside, "_profile.md"), "# Secret\n\nNever expose this.");
      symlinkSync(outside, join(root, "modes"), "junction");

      const profile = readWorkspaceProfile(root);
      expect(profile.documents.narrative.present).toBe(true);
      expect(profile.documents.narrative.readable).toBe(false);
      expect(profile.documents.narrative.error).toBe("File is outside the workspace.");
      expect(profile.filesLoaded).toBe(0);
      expect(JSON.stringify(profile)).not.toContain("Never expose this.");
    },
  );

  it.skipIf(process.platform === "win32")("refuses symlinks escaping the workspace root", () => {
    const root = makeTempDir("ca-profile-escape-");
    const outside = makeTempDir("ca-profile-outside-");
    const secretFile = join(outside, "secret.md");
    writeFileSync(secretFile, "# Secret\n\nNever expose this.");
    symlinkSync(secretFile, join(root, "cv.md"));

    const profile = readWorkspaceProfile(root);
    expect(profile.documents.cv.present).toBe(true);
    expect(profile.documents.cv.readable).toBe(false);
    expect(profile.documents.cv.error).toBe("File is outside the workspace.");
    expect(JSON.stringify(profile)).not.toContain("Never expose this.");
  });
});
