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
    expect(sections.map((s) => s.title)).toEqual(["Target Archetypes", "Comp Strategy", "Hard DQ"]);
    expect(sections[0]?.lines).toEqual(["1: Platform Engineer", "Distributed systems ownership"]);
    expect(sections[1]?.lines).toEqual(["Target $150k+ base"]);
    expect(sections[2]?.lines).toEqual(["On-site 5 days/week outside metro"]);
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
