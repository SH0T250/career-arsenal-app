import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { loadMigrations, migrate } from "../arsenal/src/db/migrate.ts";
import { getAwesomeIndex, parseAwesome, safeHttps } from "../arsenal/src/learn/awesome.ts";
import { clearSkillGapCache, extractReportGaps, readSkillGaps } from "../arsenal/src/learn/gaps.ts";
import {
  applyLearnAction,
  buildLearn,
  cleanSteps,
  slugTopicId,
} from "../arsenal/src/learn/store.ts";

const cleanupDirs: string[] = [];
const openDbs: Database[] = [];

function makeDb(): Database {
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations());
  openDbs.push(db);
  return db;
}

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "ca-learn-"));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearSkillGapCache();
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    if (db) closeDatabase(db);
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("awesome parser and safeHttps", () => {
  it("keeps https list links with section, skips Contents, Related, and non-https links", () => {
    const md = [
      "## Contents",
      "- [Platforms](#platforms)",
      "## Platforms",
      "- [Node.js](https://github.com/x/awesome-nodejs#readme) - Runtime [link](https://x.example).",
      "- [Bad](javascript:alert(1)) - nope",
      "- [Http](http://example.com) - insecure",
      "## Related",
      "- [Other](https://github.com/x/other) - skip related",
      "## Learn",
      "	- [Courses](https://github.com/y/awesome-courses#readme)",
    ].join("\n");
    expect(parseAwesome(md)).toEqual([
      {
        section: "Platforms",
        name: "Node.js",
        url: "https://github.com/x/awesome-nodejs#readme",
        desc: "Runtime link.",
      },
      {
        section: "Learn",
        name: "Courses",
        url: "https://github.com/y/awesome-courses#readme",
        desc: "",
      },
    ]);
  });

  it("rejects non-https protocols in safeHttps", () => {
    expect(safeHttps("ftp://example.com")).toBe("");
    expect(safeHttps("http://example.com")).toBe("");
    expect(safeHttps("javascript:alert(1)")).toBe("");
    expect(safeHttps("https://example.com/path")).toBe("https://example.com/path");
  });
});

describe("cleanSteps and slugTopicId", () => {
  it("keeps only https links and known kinds, assigns sequential ids, caps at 12", () => {
    const cleaned = cleanSteps([
      { title: "  Step A  ", url: "http://x.example", kind: "weird" },
      { title: "", url: "https://y.example" },
      { title: "Step B", url: "https://y.example", kind: "exam" },
    ]);
    expect(cleaned).toEqual([
      { id: "s1", title: "Step A", url: "", kind: "course" },
      { id: "s2", title: "Step B", url: "https://y.example/", kind: "exam" },
    ]);
    expect(cleanSteps([])).toBeNull();
    expect(slugTopicId("System Design 101!")).toBe("system-design-101");
  });
});

describe("Learn store CRUD and legacy import", () => {
  it("adds topics, rejects duplicates, sets path, toggles steps, sets cert status, and removes topic", () => {
    const db = makeDb();
    const root = makeTempRoot();
    const now = () => new Date("2026-12-20T15:00:00.000Z");

    expect(applyLearnAction(db, { action: "addTopic", name: "System Design" }, { now }).ok).toBe(
      true,
    );
    expect(applyLearnAction(db, { action: "addTopic", name: "system design" }, { now }).ok).toBe(
      false,
    );

    expect(
      applyLearnAction(
        db,
        {
          action: "setPath",
          topic: "system-design",
          steps: [
            { title: "Read primer", url: "https://example.com/primer", kind: "reading" },
            { title: "Build cache lab", url: "http://insecure.example", kind: "project" },
          ],
        },
        { now },
      ).ok,
    ).toBe(true);

    expect(
      applyLearnAction(
        db,
        { action: "toggleStep", topic: "system-design", step: "s1", done: true },
        { now },
      ).ok,
    ).toBe(true);

    expect(
      applyLearnAction(db, { action: "certStatus", id: "aws-saa-c03", status: "studying" }, { now })
        .ok,
    ).toBe(true);

    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(
      join(root, "data", "certifications.json"),
      JSON.stringify({
        checked: "2026-12-15",
        certs: [
          {
            id: "aws-saa-c03",
            name: "AWS Solutions Architect Associate",
            issuer: "AWS",
            kind: "proctored",
            cost: "$150",
            format: "Online proctored",
            fit: "Strong match for cloud architecture postings",
            plan: "Practice exams + labs",
            url: "https://aws.amazon.com/certification/",
          },
        ],
      }),
    );
    writeFileSync(
      join(root, "data", "study-plan.json"),
      JSON.stringify({ blocks: [{ start: "19:30", end: "20:30" }] }),
    );

    const view = buildLearn(db, root);
    expect(view.topics).toHaveLength(1);
    expect(view.topics[0]?.doneCount).toBe(1);
    expect(view.topics[0]?.steps[0]?.done).toBe("2026-12-20");
    expect(view.topics[0]?.steps[1]?.url).toBe("");
    expect(view.next?.id).toBe("s2");
    expect(view.next?.topic).toBe("system-design");
    expect(view.certs[0]?.status).toBe("studying");
    expect(view.certsChecked).toBe("2026-12-15");
    expect(view.study).toEqual({ start: "19:30", end: "20:30" });

    // Remove topic also cleans up its steps.
    expect(
      applyLearnAction(db, { action: "removeTopic", topic: "system-design" }, { now }).ok,
    ).toBe(true);
    const afterRemove = buildLearn(db, root);
    expect(afterRemove.topics).toHaveLength(0);
    expect(afterRemove.next).toBeNull();
    // Cert status persists independently.
    expect(afterRemove.certs[0]?.status).toBe("studying");

    // Clearing cert status resets to "".
    expect(
      applyLearnAction(db, { action: "certStatus", id: "aws-saa-c03", status: "" }, { now }).ok,
    ).toBe(true);
    expect(buildLearn(db, root).certs[0]?.status).toBe("");
  });

  it("imports legacy data/learning-path.json once when SQLite starts empty", () => {
    const db = makeDb();
    const root = makeTempRoot();
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(
      join(root, "data", "learning-path.json"),
      JSON.stringify({
        topics: [
          {
            id: "terraform",
            name: "Terraform",
            why: "In 4 postings",
            steps: [
              {
                id: "s1",
                title: "Basics",
                url: "https://developer.hashicorp.com/terraform",
                kind: "course",
              },
            ],
          },
        ],
        done: { "terraform/s1": "2026-12-10" },
        certs: { "tf-assoc": { status: "planned", at: "2026-12-11" } },
      }),
    );

    const first = buildLearn(db, root);
    expect(first.topics).toHaveLength(1);
    expect(first.topics[0]?.doneCount).toBe(1);

    // Removing the imported topic does NOT re-import it on subsequent builds.
    expect(applyLearnAction(db, { action: "removeTopic", topic: "terraform" }).ok).toBe(true);
    expect(buildLearn(db, root).topics).toHaveLength(0);
  });
});

describe("Skill gap extraction", () => {
  it("extracts gaps from Machine Summary YAML and markdown Gaps sections and filters CV skills", () => {
    const md = [
      "# Report",
      "",
      "## Machine Summary",
      "```yaml",
      "hard_stops:",
      "  - Kubernetes",
      "soft_gaps:",
      "  - Terraform",
      "  - TypeScript",
      "```",
      "",
      "## Skill Gaps",
      "- **Grafana**: observability dashboards",
    ].join("\n");
    expect(extractReportGaps(md)).toEqual(["Kubernetes", "Terraform", "TypeScript", "Grafana"]);

    const root = makeTempRoot();
    mkdirSync(join(root, "reports"), { recursive: true });
    writeFileSync(join(root, "cv.md"), "# Quinn Hale\n\nSkills: TypeScript, Node.js, SQL\n");
    writeFileSync(join(root, "reports", "001-a.md"), md);
    writeFileSync(
      join(root, "reports", "002-b.md"),
      "## Gaps\n| Gap | Notes |\n| --- | --- |\n| Kubernetes | required |\n",
    );

    const gaps = readSkillGaps(root);
    // TypeScript is in cv.md so it is excluded; Kubernetes appears in 2 reports.
    expect(gaps.map((g) => [g.skill, g.postings])).toEqual([
      ["Kubernetes", 2],
      ["Grafana", 1],
      ["Terraform", 1],
    ]);
  });
});

describe("Awesome index cache and offline fallback", () => {
  it("fetches, caches for 7 days, and falls back to stale cache on network error", async () => {
    const db = makeDb();
    const root = makeTempRoot();
    const manyItems = Array.from(
      { length: 105 },
      (_, i) => `- [List ${i}](https://github.com/example/list-${i}) - Description ${i}`,
    ).join("\n");
    const sampleMd = `## Learn\n${manyItems}\n`;

    let calls = 0;
    const okFetch = (async () => {
      calls += 1;
      return new Response(sampleMd, { status: 200 });
    }) as typeof fetch;

    const t0 = () => new Date("2026-12-01T00:00:00.000Z");
    const first = await getAwesomeIndex(db, root, { fetchImpl: okFetch, now: t0 });
    expect(first.lists).toHaveLength(105);
    expect(first.stale).toBeUndefined();
    expect(calls).toBe(1);

    // Within 7 days, uses cache without fetching again.
    const t1 = () => new Date("2026-12-05T00:00:00.000Z");
    const second = await getAwesomeIndex(db, root, { fetchImpl: okFetch, now: t1 });
    expect(second.lists).toHaveLength(105);
    expect(calls).toBe(1);

    // After 7 days, a failing fetch falls back to stale cache cleanly.
    const failFetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    const t2 = () => new Date("2026-12-15T00:00:00.000Z");
    const third = await getAwesomeIndex(db, root, { fetchImpl: failFetch, now: t2 });
    expect(third.lists).toHaveLength(105);
    expect(third.stale).toBe(true);
  });
});

describe("Review regression tests", () => {
  it("preserves letter 's' skills (CSS, S3, SAS, SSIS, JS) and keeps Sales distinct from Ales", () => {
    const md = [
      "## Gaps",
      "- CSS",
      "- S3",
      "- SAS",
      "- SSIS",
      "- JS",
      "- Sales",
      "- Ales",
      "- Interview risk",
      "- This is a full prose sentence that should never be treated as a skill gap.",
    ].join("\n");
    const extracted = extractReportGaps(md);
    expect(extracted).toEqual(["CSS", "S3", "SAS", "SSIS", "JS", "Sales", "Ales"]);
  });

  it("preserves original step done dates when legacy learning-path.json has an invalid step", () => {
    const db = makeDb();
    const root = makeTempRoot();
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(
      join(root, "data", "learning-path.json"),
      JSON.stringify({
        topics: [
          {
            id: "k8s",
            name: "Kubernetes",
            why: "Gaps",
            steps: [
              { id: "s1", title: "", kind: "course" },
              { id: "s2", title: "Deployments", url: "https://kubernetes.io/", kind: "reading" },
            ],
          },
        ],
        done: { "k8s/s1": "2026-12-01", "k8s/s2": "2026-12-05" },
      }),
    );

    const view = buildLearn(db, root);
    expect(view.topics[0]?.steps).toHaveLength(1);
    expect(view.topics[0]?.steps[0]?.title).toBe("Deployments");
    expect(view.topics[0]?.steps[0]?.done).toBe("2026-12-05");
  });

  it("skips one malformed certification item without dropping valid ones", () => {
    const db = makeDb();
    const root = makeTempRoot();
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(
      join(root, "data", "certifications.json"),
      JSON.stringify({
        checked: "2026-12-20",
        certs: [
          { id: "BAD ID WITH SPACES", name: "Broken" },
          { id: "valid-cert", name: "Valid Cert", issuer: "CNCF", kind: "free", cost: "Free" },
        ],
      }),
    );

    const view = buildLearn(db, root);
    expect(view.certs).toHaveLength(1);
    expect(view.certs[0]?.id).toBe("valid-cert");
  });

  it("rejects normalized URLs over 2048 chars and coalesces concurrent awesome index fetches", async () => {
    expect(safeHttps("https://example.com/" + "a".repeat(2050))).toBe("");

    const db = makeDb();
    const root = makeTempRoot();
    const manyItems = Array.from(
      { length: 105 },
      (_, i) => `- [List ${i}](https://github.com/example/list-${i}) - Desc ${i}`,
    ).join("\n");
    const sampleMd = `## Learn\n${manyItems}\n`;

    let fetchCount = 0;
    const slowFetch = (async () => {
      fetchCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(sampleMd, { status: 200 });
    }) as typeof fetch;

    const [r1, r2] = await Promise.all([
      getAwesomeIndex(db, root, { fetchImpl: slowFetch }),
      getAwesomeIndex(db, root, { fetchImpl: slowFetch }),
    ]);
    expect(fetchCount).toBe(1);
    expect(r1.lists).toHaveLength(105);
    expect(r2.lists).toHaveLength(105);
  });
});

describe("Round 2 review regression tests", () => {
  it("does not inherit done date from skipped invalid s1 onto unfinished s2", () => {
    const db = makeDb();
    const root = makeTempRoot();
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(
      join(root, "data", "learning-path.json"),
      JSON.stringify({
        topics: [
          {
            id: "k8s",
            name: "Kubernetes",
            steps: [
              { id: "s1", title: "", kind: "course" },
              { id: "s2", title: "Deployments", url: "https://kubernetes.io/", kind: "reading" },
            ],
          },
        ],
        done: { "k8s/s1": "2026-12-01" },
      }),
    );

    const view = buildLearn(db, root);
    expect(view.topics[0]?.steps).toHaveLength(1);
    expect(view.topics[0]?.steps[0]?.done).toBeNull();
    expect(view.topics[0]?.doneCount).toBe(0);
  });

  it("allows retry of legacy import after fixing a malformed learning-path.json", () => {
    const db = makeDb();
    const root = makeTempRoot();
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(join(root, "data", "learning-path.json"), JSON.stringify({ topics: [{}] }));

    expect(buildLearn(db, root).topics).toHaveLength(0);

    writeFileSync(
      join(root, "data", "learning-path.json"),
      JSON.stringify({
        topics: [{ id: "docker", name: "Docker", steps: [] }],
      }),
    );
    expect(buildLearn(db, root).topics.map((t) => t.id)).toEqual(["docker"]);
  });

  it("treats YAML skills map keys as known and uses word boundaries for onPath", () => {
    const db = makeDb();
    const root = makeTempRoot();
    mkdirSync(join(root, "config"), { recursive: true });
    mkdirSync(join(root, "reports"), { recursive: true });
    writeFileSync(join(root, "config", "profile.yml"), "skills:\n  Python: expert\n");
    writeFileSync(join(root, "reports", "001-role.md"), "## Gaps\n- Python\n- Ales\n- JS\n");

    applyLearnAction(db, { action: "addTopic", name: "Sales" });
    applyLearnAction(db, { action: "addTopic", name: "JSON" });

    const view = buildLearn(db, root);
    expect(view.gaps.map((g) => g.skill)).toEqual(["Ales", "JS"]);
    expect(view.gaps.find((g) => g.skill === "Ales")?.onPath).toBe(false);
    expect(view.gaps.find((g) => g.skill === "JS")?.onPath).toBe(false);
  });
});

describe("Round 3 review regression tests", () => {
  it("finds skills in prose gap entries and bold Gaps lead-ins from shipped report formats", () => {
    const sample = readFileSync(
      new URL("../engine/examples/sample-report.md", import.meta.url),
      "utf8",
    );
    const sampleGaps = extractReportGaps(sample);
    expect(sampleGaps).toContain("LLMs");
    expect(sampleGaps).toContain("Mentoring");

    const acme = readFileSync(
      new URL(
        "../engine/test-fixtures/upgrade/state-v1.18/reports/001-acme-2026-06-20.md",
        import.meta.url,
      ),
      "utf8",
    );
    expect(extractReportGaps(acme)).toEqual([]);
  });

  it("pulls the skill out of short prose gap bullets and keeps labels with a trailing period", () => {
    const md = [
      "## Gaps",
      "- Kubernetes: no production use.",
      "- No direct AWS experience",
      "- Docker.",
    ].join("\n");
    expect(extractReportGaps(md)).toEqual(["Kubernetes", "AWS", "Docker"]);
  });

  it("does not shift a done date onto a step without an id after an invalid earlier step", () => {
    const db = makeDb();
    const root = makeTempRoot();
    mkdirSync(join(root, "data"), { recursive: true });
    writeFileSync(
      join(root, "data", "learning-path.json"),
      JSON.stringify({
        topics: [
          {
            id: "k8s",
            name: "Kubernetes",
            steps: [{ id: "s1", title: "" }, { title: "Deployments" }],
          },
        ],
        done: { "k8s/s1": "2026-12-01" },
      }),
    );

    const view = buildLearn(db, root);
    expect(view.topics[0]?.steps).toHaveLength(1);
    expect(view.topics[0]?.steps[0]?.title).toBe("Deployments");
    expect(view.topics[0]?.steps[0]?.done).toBeFalsy();
  });
});
