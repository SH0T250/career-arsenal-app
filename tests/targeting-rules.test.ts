import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  aiSortLanes,
  briefRules,
  profileRules,
  readTargetingRules,
} from "../arsenal/src/targeting/rules.ts";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("briefRules", () => {
  it("extracts allowed scoring sections, formats tables, and omits top-level and nested excluded subsections", () => {
    const md = [
      "# Triage Brief",
      "## Target Archetypes",
      "| # | Archetype | What they buy |",
      "|---|---|---|",
      "| 1 | **Platform Engineer** | Cloud reliability |",
      "### Stackability",
      "- Nested excluded line",
      "### Core Signals",
      "- Distributed systems ownership",
      "## Comp Strategy",
      "- Target $150k+ base",
      "## Stackability",
      "- Should never be included",
      "## Hard DQ",
      "- On-site 5 days/week outside metro",
      "## Unrelated Notes",
      "- Ignored heading",
    ].join("\n");

    const sections = briefRules(md);
    expect(sections.map((s) => s.title)).toEqual([
      "Target Archetypes",
      "Compensation Strategy",
      "Hard Disqualification",
    ]);
    expect(sections[0]?.lines).toEqual([
      "Platform Engineer: Cloud reliability",
      "Core Signals",
      "Distributed systems ownership",
    ]);
    expect(sections[1]?.lines).toEqual(["Target $150k+ base"]);
    expect(sections[2]?.lines).toEqual(["On-site 5 days/week outside metro"]);
  });

  it("keeps deeper child headings inside an excluded subsection hidden", () => {
    const md = [
      "## Target Archetypes",
      "- Platform Engineer",
      "### Stackability",
      "#### Details",
      "- Hidden child bullet",
      "### Signals",
      "- Visible signal",
    ].join("\n");
    const sections = briefRules(md);
    expect(sections).toHaveLength(1);
    expect(sections[0]?.lines).toEqual(["Platform Engineer", "Signals", "Visible signal"]);
  });

  it("removes multiline HTML comments", () => {
    const md = [
      "## Target Archetypes",
      "<!-- Optional note that spans",
      "     a second comment line -->",
      "- Platform Engineer",
    ].join("\n");
    expect(briefRules(md)[0]?.lines).toEqual(["Platform Engineer"]);
  });

  it("hides indented or bold excluded subsections and stops sections at an H1", () => {
    const md = [
      "## Target Archetypes",
      "- Platform Engineer",
      "  ### **Stackability**",
      "- Hidden indented bullet",
      "# Appendix",
      "- Outside any scoring section",
    ].join("\n");
    const sections = briefRules(md);
    expect(sections).toHaveLength(1);
    expect(sections[0]?.lines).toEqual(["Platform Engineer"]);
  });

  it("hides excluded subsections with italic or triple emphasis", () => {
    for (const heading of ["### *Stackability*", "### _Stackability_", "### ***Stackability***"]) {
      const md = ["## Target Archetypes", "- Platform Engineer", heading, "- Hidden bullet"].join(
        "\n",
      );
      expect(briefRules(md)[0]?.lines).toEqual(["Platform Engineer"]);
    }
  });

  it("drops an unclosed HTML comment through the end of the text", () => {
    const md = ["## Hard DQ", "- No unpaid work", "<!-- unclosed", "comment tail"].join("\n");
    expect(briefRules(md)[0]?.lines).toEqual(["No unpaid work"]);
  });
});

describe("profileRules", () => {
  it("extracts keywords, excludes legacy stack ids, and keeps legitimate fullstack profiles", () => {
    const rules = profileRules({
      fullstack: {
        label: "Full-Stack Engineering",
        description: "End-to-end web product roles",
        title_keywords: ["word:fullstack", "stem:typescript"],
        title_exclude: ["intern"],
        company_keywords: ["Northwind"],
      },
      stack_focus: {
        label: "Excluded",
        title_keywords: ["ignored"],
      },
    });

    expect(rules).toEqual([
      {
        id: "fullstack",
        label: "Full-Stack Engineering",
        description: "End-to-end web product roles",
        title_keywords: ["word:fullstack", "stem:typescript"],
        title_exclude: ["intern"],
        company_keywords: ["Northwind"],
      },
    ]);
  });

  it("keeps full-stack style profile ids while excluding legacy stack ids", () => {
    const rules = profileRules({
      "full-stack": { label: "Full stack" },
      full_stack: { label: "Full stack underscore" },
      "frontend-stack": { label: "Frontend" },
      stack: { label: "Legacy" },
      "stack-legacy": { label: "Legacy" },
    });
    expect(rules.map((r) => r.id)).toEqual(["full-stack", "full_stack", "frontend-stack"]);
  });
});

describe("aiSortLanes & readTargetingRules", () => {
  it("returns the three clean AI sort lanes and reads workspace files safely", async () => {
    const lanes = aiSortLanes();
    expect(lanes.map((l) => l.id)).toEqual(["career_track", "off_target", "unsorted"]);

    const root = mkdtempSync(join(tmpdir(), "arsenal-rules-"));
    dirs.push(root);
    mkdirSync(join(root, "modes"), { recursive: true });
    mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(join(root, "modes", "_brief.md"), "## Hard DQ\n- No travel over 25%\n", "utf8");
    writeFileSync(
      join(root, "config", "search-profiles.yml"),
      "core:\n  label: Core\n  title_keywords:\n    - engineer\n",
      "utf8",
    );

    const result = await readTargetingRules(root);
    expect(result.brief).toHaveLength(1);
    expect(result.profiles.map((p) => p.id)).toEqual(["core"]);
    expect(result.lanes).toHaveLength(3);
  });
});

describe("grading rules display cleanup from review round 13", () => {
  it("keeps the last table cell when the trailing pipe is omitted", () => {
    const sections = briefRules("## Comp Strategy\n| $145k | Remote only\n");
    expect(sections[0]?.lines).toEqual(["$145k: Remote only"]);
  });

  it("joins wrapped paragraph lines into one line", () => {
    const sections = briefRules("## Hard DQ\nScore low if any apply. These are the\nhard gaps.\n");
    expect(sections[0]?.lines).toEqual(["Score low if any apply. These are the hard gaps."]);
  });

  it("shows engine template wording without internal identifiers or file paths", () => {
    const md = [
      "## Quick Scoring Guide",
      "Bands are relative to " +
        String.fromCharCode(96) +
        "triage_threshold" +
        String.fromCharCode(96) +
        " (" +
        String.fromCharCode(96) +
        "config/profile.yml" +
        String.fromCharCode(96) +
        " x " +
        String.fromCharCode(96) +
        "pipeline.triage_threshold" +
        String.fromCharCode(96) +
        ",",
      "default 3.5), matching the verdict table in " +
        String.fromCharCode(96) +
        "modes/triage.md" +
        String.fromCharCode(96) +
        ".",
      "",
    ].join("\n");
    const line = briefRules(md)[0]?.lines[0] ?? "";
    expect(line).not.toMatch(/triage_threshold|profile\.yml|triage\.md|pipeline/);
    expect(line).toContain("the triage guide");
  });

  it("excludes nested legacy subsections and legacy profile ids", () => {
    const legacy = "Stack" + "ing";
    const legacyScore = "stack" + "ability";
    const sections = briefRules("## Hard DQ\n- No unpaid work\n### " + legacy + "\n- hidden\n");
    expect(sections[0]?.lines).toEqual(["No unpaid work"]);
    const profiles = profileRules({
      [legacy.toLowerCase()]: { label: legacy },
      [legacyScore]: { label: legacyScore },
      fullstack: { label: "Full-Stack Engineering" },
    });
    expect(profiles.map((p) => p.id)).toEqual(["fullstack"]);
  });

  it("drops non-string and prefix-only keywords", () => {
    const profiles = profileRules({
      core: { title_keywords: [{ x: 1 }, null, "word:", "platform"] },
    });
    expect(profiles[0]?.title_keywords).toEqual(["platform"]);
  });
});

describe("grading rules display from review round 14", () => {
  it("keeps bare file names friendly and never doubles words", () => {
    const lines =
      briefRules(
        "## Hard DQ\n- Use _profile.md and _brief.md.\n- See the modes/_profile.md file.\n- See config/profile.yml -> pipeline.triage_threshold for details.",
      )[0]?.lines ?? [];
    expect(lines).toEqual([
      "Use the Profile file and the Triage Brief.",
      "See the Profile file.",
      "See the triage threshold for details.",
    ]);
  });

  it("starts a new rule after nested headings and keeps ordinary stack headings", () => {
    const nested = briefRules(
      "## Hard DQ\n- No travel\n### Compensation\nMinimum base applies.\n### Location\nRemote only.",
    );
    expect(nested[0]?.lines).toEqual([
      "No travel",
      "Compensation",
      "Minimum base applies.",
      "Location",
      "Remote only.",
    ]);
    const stack = briefRules("## Hard DQ\n- No travel\n### Stack requirements\n- Python required");
    expect(stack[0]?.lines).toEqual(["No travel", "Stack requirements", "Python required"]);
  });

  it("keeps every table column and drops the leading row number", () => {
    const sections = briefRules(
      "## Target Archetypes\n| # | Archetype | What they buy |\n|---|---|---|\n| 1 | Platform Engineer | Cloud reliability |",
    );
    expect(sections[0]?.lines).toEqual(["Platform Engineer: Cloud reliability"]);
  });

  it("uses the Job Leads lane vocabulary in Title Case", () => {
    expect(aiSortLanes().map((lane) => lane.label)).toEqual([
      "Career Track",
      "Off-Target",
      "Not Sorted",
    ]);
  });
});
describe("targeting fixes from review round 16", () => {
  it("keeps a numeric first cell unless the table header starts with a row-number column", () => {
    const scored = briefRules(
      "## Quick Scoring Guide\n| Score | Verdict | What it means |\n|---|---|---|\n| 5 | PASS | Strong fit |",
    );
    expect(scored[0]?.lines).toEqual(["5: PASS - Strong fit"]);
    const headerless = briefRules(
      "## Target Archetypes\n| 1 | Platform Engineer | Cloud reliability |",
    );
    expect(headerless[0]?.lines).toEqual(["1: Platform Engineer - Cloud reliability"]);
  });

  it("uses plain words for shorthand without breaking plurals or hyphenated terms", () => {
    const lines =
      briefRules(
        "## Soft Red Flags\n- Required certs are missing\n- auto-DQ applies\n- 3+ certs",
      )[0]?.lines ?? [];
    expect(lines).toEqual([
      "Required certifications are missing",
      "auto-disqualification applies",
      "3+ certifications",
    ]);
  });
});

describe("targeting grading table fixes from review round 17", () => {
  it("recognizes the displayed Compensation Strategy and Hard Disqualification headings", () => {
    const sections = briefRules(
      "## Compensation Strategy\n- Target $150k\n## Hard Disqualification\n- No travel",
    );
    expect(sections.map((s) => s.title)).toEqual([
      "Compensation Strategy",
      "Hard Disqualification",
    ]);
  });

  it("detects header rows by the delimiter row and strips the number column by position", () => {
    const custom = briefRules(
      "## Target Archetypes\n| # | Role | Proof |\n|---|---|---|\n| 1 | Platform Engineer | Cloud |",
    );
    expect(custom[0]?.lines).toEqual(["Platform Engineer: Cloud"]);
    const blank = briefRules(
      "## Quick Scoring Guide\n| # | Score | Meaning |\n|---|---|---|\n|  | 5 | Strong fit |",
    );
    expect(blank[0]?.lines).toEqual(["5: Strong fit"]);
    const nested = briefRules(
      "## Quick Scoring Guide\n| # | Score | Meaning |\n|---|---|---|\n| 1 | 5 | Strong fit |\n### Remote roles\n| 5 | PASS | ok |",
    );
    expect(nested[0]?.lines).toEqual(["5: Strong fit", "Remote roles", "5: PASS - ok"]);
  });
});
