import { describe, expect, it, vi } from "vitest";
import {
  cleanKeyword,
  createParamsEditor,
  formatChipLabel,
  formatProfileIdLabel,
  formatSavedLabel,
  PARAM_FILES,
  formatByteSize,
  formatShortDate,
  utf8ByteLength,
} from "../arsenal/public/js/targeting-model.js";

describe("createParamsEditor", () => {
  it("treats selecting the already-loaded file as a no-op, guards unsaved edits, and disables save after a failed load", async () => {
    const files: Record<string, string> = {
      "modes/_profile.md": "profile text",
      "modes/_brief.md": "brief text",
    };
    const load = vi.fn(async (name: string) => {
      const content = files[name];
      return content === undefined
        ? null
        : {
            content,
            active: null,
            revision: "0".repeat(32),
            generation: 0,
            liveRevision: "0".repeat(32),
          };
    });
    const confirm = vi.fn(() => false);

    const editor = createParamsEditor({ load, confirm });
    expect(editor.saveTarget()).toBeNull();

    const first = await editor.switchTo("modes/_profile.md");
    expect(first).toEqual({ switched: true, name: "modes/_profile.md", content: "profile text" });
    expect(editor.saveTarget()).toBe("modes/_profile.md");

    editor.markDirty();
    expect(editor.dirty).toBe(true);

    // Clicking the already-loaded tab must NOT reload or clear dirty.
    const sameTab = await editor.switchTo("modes/_profile.md");
    expect(sameTab).toEqual({ switched: false, noop: true, name: "modes/_profile.md" });
    expect(editor.dirty).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    // Cancel switch keeps previous file loaded.
    const cancelled = await editor.switchTo("modes/_brief.md");
    expect(cancelled).toEqual({ switched: false, name: "modes/_profile.md" });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(editor.saveTarget()).toBe("modes/_profile.md");
    expect(editor.dirty).toBe(true);

    // Accept switch loads next file and clears dirty.
    confirm.mockReturnValueOnce(true);
    const switched = await editor.switchTo("modes/_brief.md");
    expect(switched).toEqual({ switched: true, name: "modes/_brief.md", content: "brief text" });
    expect(editor.dirty).toBe(false);

    // Failed load clears saveTarget so SAVE cannot overwrite anything.
    const failed = await editor.switchTo("portals.yml");
    expect(failed).toEqual({ switched: true, name: null, content: null });
    expect(editor.saveTarget()).toBeNull();
  });
});

describe("targeting-model formatters", () => {
  it("formats dates, strips keyword prefixes, and measures UTF-8 bytes in decimal KB", () => {
    expect(formatShortDate("2026-12-23T12:00:00Z")).toBe("Dec 23");
    expect(formatShortDate("")).toBe("Not saved");
    expect(cleanKeyword("word:platform")).toBe("platform");
    expect(cleanKeyword("stem:build")).toBe("build");
    expect(utf8ByteLength("abc")).toBe(3);
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(500_000)).toBe("500.0 KB");
  });
});

describe("targeting display labels", () => {
  it("capitalizes Saved before the preset date and keeps Not saved when missing", () => {
    expect(formatSavedLabel("2026-12-22T09:00:00Z")).toBe("Saved Dec 22");
    expect(formatSavedLabel("2026-12-23")).toBe("Saved Dec 23");
    expect(formatSavedLabel("")).toBe("Not saved");
    expect(formatSavedLabel(null)).toBe("Not saved");
  });

  it("capitalizes lowercase chip words for display and preserves acronyms and mixed case", () => {
    expect(formatChipLabel("platform")).toBe("Platform");
    expect(formatChipLabel("stem:infra")).toBe("Infra");
    expect(formatChipLabel("word:reliability")).toBe("Reliability");
    expect(formatChipLabel("intern")).toBe("Intern");
    expect(formatChipLabel("junior")).toBe("Junior");
    expect(formatChipLabel("staff platform engineer")).toBe("Staff Platform Engineer");
    expect(formatChipLabel("sre")).toBe("SRE");
    expect(formatChipLabel("ai")).toBe("AI");
    expect(formatChipLabel("vp")).toBe("VP");
    expect(formatChipLabel("devops")).toBe("DevOps");
    expect(formatChipLabel("ios")).toBe("iOS");
    expect(formatChipLabel("saas")).toBe("SaaS");
    expect(formatChipLabel("DevOps")).toBe("DevOps");
    expect(formatChipLabel("iOS")).toBe("iOS");
    expect(formatChipLabel("SaaS")).toBe("SaaS");
    expect(formatChipLabel("SRE")).toBe("SRE");
    expect(formatChipLabel("full-stack")).toBe("Full-Stack");
    expect(formatChipLabel("it support")).toBe("IT Support");
    expect(formatChipLabel("ml/ai")).toBe("ML/AI");
    expect(formatChipLabel("ai/ml engineer")).toBe("AI/ML Engineer");
    expect(formatChipLabel("ui/ux designer")).toBe("UI/UX Designer");
    expect(formatChipLabel("(sre)")).toBe("(SRE)");
    expect(formatChipLabel("ai, ml")).toBe("AI, ML");
    expect(formatChipLabel("gitlab")).toBe("GitLab");
    expect(formatChipLabel("mongodb")).toBe("MongoDB");
  });

  it("handles punctuation, slash pairs, hyphenated small words, and more acronyms", () => {
    const cases: [string, string][] = [
      ["head of it", "Head of IT"],
      ["(it) support", "(IT) Support"],
      ["ship it", "Ship It"],
      ["AI/ml", "AI/ML"],
      ["ios/Android", "iOS/Android"],
      ["ci/cd/qa", "CI/CD/QA"],
      ["(sre)/(ml)", "(SRE)/(ML)"],
      ["sre,devops", "SRE, DevOps"],
      ["c#/.net", "C#/.NET"],
      [".net", ".NET"],
      ["r&d", "R&D"],
      ["b2b", "B2B"],
      ["nlp engineer", "NLP Engineer"],
      ["mlops", "MLOps"],
      ["go-to-market", "Go-to-Market"],
      ["design and/or research", "Design and/or Research"],
      ["staff_platform_engineer", "Staff Platform Engineer"],
    ];
    for (const [input, expected] of cases) expect(formatChipLabel(input)).toBe(expected);
  });

  it("formats unlabeled profile ids as friendly names", () => {
    expect(formatProfileIdLabel("platform_ops")).toBe("Platform Ops");
    expect(formatProfileIdLabel("ai-ml-track")).toBe("AI ML Track");
  });
});

describe("targeting copy and local dates", () => {
  it("uses clean Title Case tab labels with no file names or underscores", () => {
    expect(PARAM_FILES.map((item) => item.label)).toEqual(["Profile", "Triage Brief", "Portals"]);
    for (const item of PARAM_FILES) {
      expect(item.label).not.toMatch(/[_.]/);
    }
  });

  it("shows full timestamps in local time and keeps bare dates unchanged", () => {
    const local = new Date(2026, 11, 22, 20, 30);
    expect(formatShortDate(local.toISOString())).toBe("Dec 22");
    expect(formatSavedLabel(local.toISOString())).toBe("Saved Dec 22");
    expect(formatShortDate("2026-12-23")).toBe("Dec 23");
    expect(formatShortDate("2026-01-01")).toBe("Jan 1");
  });

  it("keeps small connecting words lowercase and formats tech names in chips", () => {
    expect(formatChipLabel("head of engineering")).toBe("Head of Engineering");
    expect(formatChipLabel("research and development")).toBe("Research and Development");
    expect(formatChipLabel("of counsel")).toBe("Of Counsel");
    expect(formatChipLabel("node.js")).toBe("Node.js");
    expect(formatChipLabel("next.js developer")).toBe("Next.js Developer");
    expect(formatChipLabel("javascript")).toBe("JavaScript");
    expect(formatChipLabel("typescript")).toBe("TypeScript");
    expect(formatChipLabel("github")).toBe("GitHub");
    expect(formatChipLabel("graphql")).toBe("GraphQL");
    expect(formatChipLabel("postgresql")).toBe("PostgreSQL");
    expect(formatChipLabel("aws")).toBe("AWS");
    expect(formatChipLabel("ci/cd")).toBe("CI/CD");
    expect(formatChipLabel("sql")).toBe("SQL");
    expect(formatChipLabel("it")).toBe("IT");
    expect(formatChipLabel("ship it")).toBe("Ship It");
    expect(formatChipLabel("full-stack")).toBe("Full-Stack");
  });
});

describe("targeting chip edge cases from review round 13", () => {
  it("cases slash parts wrapped in punctuation independently", () => {
    expect(formatChipLabel("(SRE)/(ml)")).toBe("(SRE)/(ML)");
    expect(formatChipLabel("AI/(ml)")).toBe("AI/(ML)");
    expect(formatChipLabel("(ios)/(Android)")).toBe("(iOS)/(Android)");
    expect(formatChipLabel("it/ai engineer")).toBe("IT/AI Engineer");
    expect(formatChipLabel("it/ops")).toBe("IT/Ops");
  });

  it("reads IT as the acronym in titles while keeping the pronoun in Ship It", () => {
    expect(formatChipLabel("senior it manager")).toBe("Senior IT Manager");
    expect(formatChipLabel("director, it")).toBe("Director, IT");
    expect(formatChipLabel("manager it")).toBe("Manager IT");
    expect(formatChipLabel("head-of-it")).toBe("Head-of-IT");
    expect(formatChipLabel("ship it")).toBe("Ship It");
    expect(formatChipLabel("own it")).toBe("Own It");
  });

  it("keeps thousands separators and adds common acronyms and small words", () => {
    expect(formatChipLabel("$100,000")).toBe("$100,000");
    expect(formatChipLabel("sre,devops")).toBe("SRE, DevOps");
    expect(formatChipLabel("llms and apis")).toBe("LLMs and APIs");
    expect(formatChipLabel("php/python")).toBe("PHP/Python");
    expect(formatChipLabel("work from home")).toBe("Work from Home");
  });

  it("keeps dotted technology names in profile ids", () => {
    expect(formatProfileIdLabel("node.js_engineers")).toBe("Node.js Engineers");
    expect(formatProfileIdLabel("platform_ops")).toBe("Platform Ops");
  });
});

describe("targeting chip and date edge cases from review round 14", () => {
  it("lowercases Title Case connecting words and cases separated acronyms", () => {
    expect(formatChipLabel("Head Of Sales")).toBe("Head of Sales");
    expect(formatChipLabel("Sales And Marketing")).toBe("Sales and Marketing");
    expect(formatChipLabel("director,it")).toBe("Director, IT");
    expect(formatChipLabel("it&ops")).toBe("IT&Ops");
    expect(formatChipLabel("ai+ml")).toBe("AI+ML");
    expect(formatChipLabel("us/uk")).toBe("US/UK");
    expect(formatChipLabel("ios/macos")).toBe("iOS/macOS");
    expect(formatChipLabel("openai/chatgpt")).toBe("OpenAI/ChatGPT");
    expect(formatChipLabel("design (and)/(or) research")).toBe("Design (and)/(or) Research");
    expect(formatChipLabel("engineer ii")).toBe("Engineer II");
    expect(formatChipLabel("qa/qc")).toBe("QA/QC");
    expect(formatChipLabel("fp&a")).toBe("FP&A");
    expect(formatChipLabel("Rest of World")).toBe("Rest of World");
    expect(formatChipLabel("ship it")).toBe("Ship It");
  });

  it("strips matching prefixes and drops chips without letters or digits", () => {
    expect(formatChipLabel("STEM:devops")).toBe("DevOps");
    expect(formatChipLabel("word:___")).toBe("");
    expect(formatProfileIdLabel("___")).toBe("");
    expect(formatProfileIdLabel("platform.ops")).toBe("Platform Ops");
    expect(formatProfileIdLabel("node.js_engineers")).toBe("Node.js Engineers");
  });

  it("shows impossible dates as written", () => {
    expect(formatShortDate("2026-12-00")).toBe("2026-12-00");
    expect(formatShortDate("2026-01-42")).toBe("2026-01-42");
    expect(formatShortDate("2026-02-31")).toBe("2026-02-31");
    expect(formatShortDate("2026-02-28")).toBe("Feb 28");
  });
});

describe("targeting chip and profile id fixes from review round 15", () => {
  it("keeps REST next to API, and treats stem and us as ordinary words inside a phrase", () => {
    expect(formatChipLabel("rest api engineer")).toBe("REST API Engineer");
    expect(formatChipLabel("rest-api developer")).toBe("REST-API Developer");
    expect(formatChipLabel("rest of world")).toBe("Rest of World");
    expect(formatChipLabel("stem cell scientist")).toBe("Stem Cell Scientist");
    expect(formatChipLabel("stem")).toBe("STEM");
    expect(formatChipLabel("work with us")).toBe("Work with Us");
    expect(formatChipLabel("us")).toBe("US");
    expect(formatChipLabel("us/canada")).toBe("US/Canada");
  });

  it("uppercases common construction, finance, and healthcare acronyms", () => {
    expect(formatChipLabel("pmp certified")).toBe("PMP Certified");
    expect(formatChipLabel("osha trainer")).toBe("OSHA Trainer");
    expect(formatChipLabel("hvac technician")).toBe("HVAC Technician");
    expect(formatChipLabel("mep engineer")).toBe("MEP Engineer");
    expect(formatChipLabel("bim coordinator")).toBe("BIM Coordinator");
    expect(formatChipLabel("leed consultant")).toBe("LEED Consultant");
    expect(formatChipLabel("phd researcher")).toBe("PhD Researcher");
    expect(formatChipLabel("mba graduate")).toBe("MBA Graduate");
    expect(formatChipLabel("cpa")).toBe("CPA");
    expect(formatChipLabel("rn")).toBe("RN");
  });

  it("strips only word and stem matching prefixes and cases compounds consistently", () => {
    expect(formatChipLabel("Remote: Senior PM")).toBe("Remote: Senior PM");
    expect(formatChipLabel("Security: Cloud Engineering")).toBe("Security: Cloud Engineering");
    expect(formatChipLabel("STEM: data")).toBe("Data");
    expect(formatChipLabel("stem:data")).toBe("Data");
    expect(formatChipLabel("research and/development lead")).toBe("Research and/Development Lead");
    expect(formatChipLabel("end-To-end developer")).toBe("End-to-End Developer");
    expect(formatChipLabel("Github")).toBe("GitHub");
  });

  it("keeps .NET in profile ids", () => {
    expect(formatProfileIdLabel(".net_devs")).toBe(".NET Devs");
    expect(formatProfileIdLabel("asp.net")).toBe("ASP.NET");
    expect(formatProfileIdLabel("platform.ops")).toBe("Platform Ops");
    expect(formatProfileIdLabel("node.js_engineers")).toBe("Node.js Engineers");
  });
});

describe("targeting chip fixes from review round 16", () => {
  it("reads US and STEM as the country and acronym unless they are ordinary words", () => {
    expect(formatChipLabel("remote us")).toBe("Remote US");
    expect(formatChipLabel("us citizen")).toBe("US Citizen");
    expect(formatChipLabel("us-based analyst")).toBe("US-Based Analyst");
    expect(formatChipLabel("stem education")).toBe("STEM Education");
    expect(formatChipLabel("stem cell scientist")).toBe("Stem Cell Scientist");
    expect(formatChipLabel("work with us")).toBe("Work with Us");
    expect(formatChipLabel("join us")).toBe("Join Us");
  });

  it("reads rest as REST only directly before API", () => {
    expect(formatChipLabel("rest api engineer")).toBe("REST API Engineer");
    expect(formatChipLabel("rest of the api team")).toBe("Rest of the API Team");
  });
});

describe("targeting chip fixes from review round 17", () => {
  it("reads rest apis as REST APIs and keeps US as the country after for", () => {
    expect(formatChipLabel("rest apis")).toBe("REST APIs");
    expect(formatChipLabel("remote for us")).toBe("Remote for US");
    expect(formatChipLabel("about us page")).toBe("About Us Page");
  });
});
