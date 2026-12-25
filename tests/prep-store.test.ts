import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import {
  buildPrepMarkdown,
  PREP_CHECKLIST_START_MARKER,
  PREP_NOTES_END_MARKER,
  PREP_NOTES_START_MARKER,
  syncChecklistAndNotesInMarkdown,
} from "../arsenal/src/prep/builder.ts";
import {
  extractToc,
  makePrepSlug,
  redactContacts,
  safeExternalUrl,
} from "../arsenal/src/prep/markdown.ts";
import { DEFAULT_CHECKLIST } from "../arsenal/src/prep/schema.ts";
import { createPrepStore, PrepStoreError } from "../arsenal/src/prep/store.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function createFixture() {
  const base = mkdtempSync(join(tmpdir(), "ca-prep-store-"));
  const dataRoot = join(base, "workspace");
  const engineDir = join(base, "engine");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "jds"), { recursive: true });
  mkdirSync(join(dataRoot, "interview-prep"), { recursive: true });
  mkdirSync(join(dataRoot, "config"), { recursive: true });
  mkdirSync(engineDir, { recursive: true });

  const ws = openWorkspaceDatabase({ dataRoot, engineDir });
  cleanups.push(() => {
    ws.close();
    rmSync(base, { recursive: true, force: true });
  });

  ws.db
    .prepare(
      `INSERT INTO applications (
         id, alias, num, line_no, date, company, via, role, location, url,
         score_text, score, status_raw, status_id, pdf_ready, report_numbers,
         report_file, report_link, report_target, report_text, notes,
         applied_date, applied_date_approx, duplicate_num, search_doc_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "42",
      "42~abc",
      42,
      5,
      "2026-12-20",
      "Northstar Systems",
      "Direct",
      "Principal Systems Engineer",
      "Remote (US)",
      "https://example.com/jobs/42",
      "4.6/5",
      4.6,
      "Interview",
      "interview",
      1,
      '["42"]',
      "042-northstar-systems-principal-systems-engineer.md",
      null,
      null,
      "## Fit summary\n- Strong match on distributed SQLite systems\n- Gap: enterprise SOC2 audit lead",
      "Referred by engineering director. Reach out via recruiter@example.com or 555-234-5678.",
      "2026-12-21",
      0,
      0,
      "app:42",
    );

  ws.db
    .prepare(
      `INSERT INTO interviews (
         id, version, application_id, company, role, round, interview_date,
         interview_time, duration_minutes, location, calendar_url, meeting_url,
         outcome, follow_up_date, notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "iv-1",
      1,
      "42",
      "Northstar Systems",
      "Principal Systems Engineer",
      "Architecture panel",
      "2026-12-28",
      "10:30",
      60,
      "Video call",
      null,
      "https://meet.example.com/arch-42",
      "scheduled",
      null,
      "Bring SQLite concurrency diagram.",
      "2026-12-22T10:00:00.000Z",
      "2026-12-22T10:00:00.000Z",
    );

  ws.db
    .prepare(
      `INSERT INTO answer_entries (
         id, question, topic, answer, status, source, where_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "ans-1",
      "Why local-first architecture?",
      "Architecture",
      "Users keep full ownership of their data with sub-millisecond reads.",
      "saved",
      "user",
      "[]",
      "2026-12-20T00:00:00.000Z",
      "2026-12-20T00:00:00.000Z",
    );

  writeFileSync(
    join(dataRoot, "jds", "northstar-systems-principal-systems-engineer.md"),
    "Lead local-first reliability engineering and mentor senior engineers.",
    "utf8",
  );
  writeFileSync(
    join(dataRoot, "interview-prep", "story-bank.md"),
    "### Migration under load\nZero-downtime SQLite schema upgrade across 40k records.",
    "utf8",
  );
  writeFileSync(
    join(dataRoot, "config", "profile.yml"),
    "target_roles: Principal Systems Engineer\nwork_mode: Remote\n",
    "utf8",
  );

  return { dataRoot, engineDir, db: ws.db, ws };
}

describe("prep markdown helpers", () => {
  it("extracts deduplicated h2/h3 TOC anchors and ignores code fences", () => {
    const md = [
      "# Title",
      "## Overview",
      "```md",
      "## Not a heading",
      "```",
      "### Details",
      "### Details",
      "### Details 2",
    ].join("\n");
    expect(extractToc(md)).toEqual([
      { level: 2, id: "overview", text: "Overview" },
      { level: 3, id: "details", text: "Details" },
      { level: 3, id: "details-2", text: "Details" },
      { level: 3, id: "details-2-2", text: "Details 2" },
    ]);
  });

  it("redacts contacts and allows only http/https URLs", () => {
    expect(redactContacts("Contact test@example.com or (555) 123-4567")).toBe(
      "Contact [email omitted] or [phone omitted]",
    );
    expect(safeExternalUrl("https://example.com/job")).toBe("https://example.com/job");
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("data:text/html,hi")).toBeNull();
    expect(makePrepSlug("Northstar Systems", "Staff Engineer", "42")).toBe(
      "northstar-systems-staff-engineer",
    );
  });
});

describe("buildPrepMarkdown", () => {
  it("compiles all local sources and strips unsafe links and personal contacts", () => {
    const built = buildPrepMarkdown({
      application: {
        id: "42",
        num: 42,
        company: "Northstar Systems",
        role: "Principal Systems Engineer",
        location: "Remote",
        url: "javascript:alert(1)",
        scoreText: "4.6/5",
        statusRaw: "Interview",
        appliedDate: "2026-12-21",
        notes: "Email jane@example.com",
        reportFile: null,
        reportText: "- Strong distributed systems background",
      },
      interviews: [],
      answers: [{ question: "Strengths?", topic: "Core", answer: "Reliable execution." }],
      jdText: "Build resilient local tools.",
      storyBankText: "Story 1",
      profileHighlights: ["Work mode: Remote"],
      checklist: DEFAULT_CHECKLIST,
      customNotes: "Ask about on-call rotation.",
      builtAtIso: "2026-12-24T12:00:00.000Z",
    });

    expect(built.markdown).toContain("# Interview prep pack: Northstar Systems");
    expect(built.markdown).not.toContain("javascript:");
    expect(built.markdown).not.toContain("jane@example.com");
    expect(built.markdown).toContain("[email omitted]");
    expect(built.markdown).toContain("Ask about on-call rotation.");
    expect(built.sources).toEqual([
      "Application tracker",
      "Evaluation report",
      "Profile configuration",
      "Archived job description",
      "Story bank",
      "Answer bank",
    ]);
  });
});

describe("createPrepStore", () => {
  it("builds, lists, backs up on rebuild, preserves notes, and patches with version checks", async () => {
    const { dataRoot, engineDir, db } = createFixture();
    let tick = 0;
    const store = createPrepStore({
      db,
      dataRoot,
      engineDir,
      now: () => new Date(Date.UTC(2026, 11, 24, 10, tick++, 0)),
    });

    expect(store.listSummaries()).toEqual([]);
    expect(store.getPack("42")).toBeNull();

    const built = await store.buildPack({ applicationId: "42" });
    expect(built.ready).toBe(true);
    expect(built.version).toBe(1);
    expect(built.slug).toBe("northstar-systems-principal-systems-engineer");
    expect(built.sources).toContain("Interviews schedule");
    expect(built.sources).toContain("Archived job description");
    expect(built.sources).toContain("Story bank");
    expect(built.sources).toContain("Answer bank");
    expect(existsSync(join(dataRoot, built.fileRel))).toBe(true);

    const updatedChecklist = built.checklist.map((item, idx) =>
      idx === 0 ? { ...item, done: true } : item,
    );
    const patched = await store.patchPack({
      applicationId: "42",
      expectedVersion: 1,
      checklist: updatedChecklist,
      customNotes: "Ask about release cadence.",
    });
    expect(patched.version).toBe(2);
    expect(patched.checklist[0]?.done).toBe(true);
    expect(patched.customNotes).toBe("Ask about release cadence.");
    // Checklist and notes sync immediately into the markdown file and download
    expect(patched.markdown).toContain("- [x] Review job description");
    expect(patched.markdown).toContain("Ask about release cadence.");

    // Stale expectedVersion on rebuild returns 409
    await expect(
      store.buildPack({ applicationId: "42", expectedVersion: 1 }),
    ).rejects.toMatchObject({ status: 409, code: "version_conflict" });

    // Stale version conflict
    await expect(
      store.patchPack({
        applicationId: "42",
        expectedVersion: 1,
        customNotes: "Stale write",
      }),
    ).rejects.toMatchObject({ status: 409, code: "version_conflict" });

    // Rebuild creates a backup and preserves custom notes + checklist
    const rebuilt = await store.buildPack({
      applicationId: "42",
      preserveNotes: true,
      expectedVersion: 2,
    });
    expect(rebuilt.version).toBe(3);
    expect(rebuilt.backupCount).toBe(1);
    expect(rebuilt.customNotes).toBe("Ask about release cadence.");
    expect(rebuilt.checklist[0]?.done).toBe(true);
    expect(rebuilt.markdown).toContain("Ask about release cadence.");
    expect(readdirSync(join(dataRoot, "data", "prep-backups")).length).toBe(1);

    // Direct markdown edit also creates a backup
    const edited = await store.patchPack({
      applicationId: "42",
      expectedVersion: 3,
      markdown: "# Custom Pack\n\n## Key Points\n- Ready to roll\n",
    });
    expect(edited.version).toBe(4);
    expect(edited.backupCount).toBe(2);
    expect(readFileSync(join(dataRoot, edited.fileRel), "utf8")).toContain("Ready to roll");

    const dl = store.getDownload("42");
    expect(dl?.fileName).toBe("interview-prep-northstar-systems-principal-systems-engineer.md");
    expect(dl?.markdown).toContain("Ready to roll");
  });

  it("discovers pre-existing workspace markdown files before any DB row exists", () => {
    const { dataRoot, engineDir, db } = createFixture();
    writeFileSync(
      join(dataRoot, "interview-prep", "northstar-systems-principal-systems-engineer.md"),
      "# Existing Pack\n\n## Notes\n- Prepared manually\n",
      "utf8",
    );
    const store = createPrepStore({ db, dataRoot, engineDir });
    const summaries = store.listSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.ready).toBe(true);
    expect(summaries[0]?.version).toBe(0);
    const pack = store.getPack("42");
    expect(pack?.markdown).toContain("Prepared manually");
  });

  it("refuses writes inside engine/ and rejects symlinked prep directory", async () => {
    const { dataRoot, engineDir, db } = createFixture();
    const engineStore = createPrepStore({ db, dataRoot: engineDir, engineDir });
    await expect(engineStore.buildPack({ applicationId: "42" })).rejects.toBeInstanceOf(
      PrepStoreError,
    );

    if (process.platform !== "win32") {
      rmSync(join(dataRoot, "interview-prep"), { recursive: true, force: true });
      const outside = mkdtempSync(join(tmpdir(), "ca-prep-outside-"));
      cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
      symlinkSync(outside, join(dataRoot, "interview-prep"));
      const symStore = createPrepStore({ db, dataRoot, engineDir });
      await expect(symStore.buildPack({ applicationId: "42" })).rejects.toMatchObject({
        status: 403,
      });
    }
  });

  it("returns 503 when the database is closed", () => {
    const { dataRoot, engineDir, db, ws } = createFixture();
    const store = createPrepStore({ db, dataRoot, engineDir });
    ws.close();
    expect(() => store.listSummaries()).toThrowError(/Database is not open/);
  });

  it("syncs checklist and notes without duplicating ## headings in notes or corrupting fenced code", () => {
    const md = [
      "# Interview prep pack: Acme",
      "",
      "```md",
      "## 7. Prep checklist",
      "- [ ] Example inside code fence",
      "```",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Review job description and core requirements",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
    ].join("\n");

    const updatedChecklist = [
      { id: "review-jd", label: "Review job description and core requirements", done: true },
    ];
    const notesWithHeading = "## Interviewer: Jordan\nAsk about scaling.";
    const once = syncChecklistAndNotesInMarkdown(md, updatedChecklist, notesWithHeading);
    const twice = syncChecklistAndNotesInMarkdown(once, updatedChecklist, notesWithHeading);

    expect(once).toBe(twice);
    expect(once).toContain("- [ ] Example inside code fence");
    expect(once).toContain("- [x] Review job description and core requirements");
    expect(once.match(/## Interviewer: Jordan/g)?.length).toBe(1);

    const cleared = syncChecklistAndNotesInMarkdown(twice, updatedChecklist, "");
    expect(cleared).not.toContain("Interviewer: Jordan");
  });

  it("isolates backup counts between prefix-overlapping slugs and rolls back DB on 403 write failure", async () => {
    const { dataRoot, engineDir, db } = createFixture();
    const store = createPrepStore({ db, dataRoot, engineDir });
    const built = await store.buildPack({ applicationId: "42" });

    // Create a fake backup for a longer slug that shares the prefix
    mkdirSync(join(dataRoot, "data", "prep-backups"), { recursive: true });
    writeFileSync(
      join(dataRoot, "data", "prep-backups", `${built.slug}-extra-20261224T100000Z-abcdef.md`),
      "other pack backup",
      "utf8",
    );
    expect(store.getPack("42")?.backupCount).toBe(0);

    // If a build fails inside engine/, DB must roll back and leave no orphaned row
    const engineStore = createPrepStore({ db, dataRoot: engineDir, engineDir });
    await expect(
      engineStore.buildPack({ applicationId: "42", expectedVersion: 1 }),
    ).rejects.toMatchObject({
      status: 403,
    });
    expect(store.getPack("42")?.version).toBe(1);
  });
  it("keeps content a user adds below the notes end marker and preserves blank lines in code", () => {
    const checklist = [
      { id: "review-jd", label: "Review job description and core requirements", done: true },
    ];
    const md = [
      "# Interview prep pack: Acme",
      "",
      "```txt",
      "line one",
      "",
      "",
      "",
      "line two",
      "```",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Review job description and core requirements",
      "",
      "## 8. Personal prep notes",
      "",
      "## Interviewer: Jordan",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 9. Day-of logistics",
      "",
      "Bring a printed copy.",
      "",
    ].join("\n");
    const once = syncChecklistAndNotesInMarkdown(
      md,
      checklist,
      "## Interviewer: Jordan\nAsk about scaling.",
    );
    const twice = syncChecklistAndNotesInMarkdown(
      once,
      checklist,
      "## Interviewer: Jordan\nAsk about scaling.",
    );
    expect(once).toBe(twice);
    expect(once).toContain("## 9. Day-of logistics");
    expect(once).toContain("Bring a printed copy.");
    expect(once).toContain("line one\n\n\n\nline two");
    expect(once.match(/## Interviewer: Jordan/g)?.length).toBe(1);

    const cleared = syncChecklistAndNotesInMarkdown(twice, checklist, "");
    expect(cleared).not.toContain("Interviewer: Jordan");
    expect(cleared).toContain("## 9. Day-of logistics");
  });

  it("ignores managed headings inside tilde fences and longer backtick fences", () => {
    const checklist = [
      { id: "review-jd", label: "Review job description and core requirements", done: false },
    ];
    for (const fence of ["~~~", "````"]) {
      const md = [
        "# Interview prep pack: Acme",
        "",
        fence,
        "## 8. Personal prep notes",
        "Example notes inside a fence",
        fence,
        "",
        "## 7. Prep checklist",
        "",
        "- [ ] Review job description and core requirements",
        "",
        "## 8. Personal prep notes",
        "",
        "Real notes",
        "",
        PREP_NOTES_END_MARKER,
        "",
      ].join("\n");
      const out = syncChecklistAndNotesInMarkdown(md, checklist, "Updated notes");
      expect(out).toContain("Example notes inside a fence");
      expect(out).toContain("Updated notes");
      expect(out).not.toContain("Real notes");
    }
  });

  it("restores managed sections that a direct markdown edit removed", () => {
    const checklist = [
      { id: "review-jd", label: "Review job description and core requirements", done: true },
    ];
    const md = "# Interview prep pack: Acme\n\n## 1. Role and logistics cheat sheet\n\nDetails\n";
    const out = syncChecklistAndNotesInMarkdown(md, checklist, "My notes");
    expect(out).toContain("## 7. Prep checklist");
    expect(out).toContain("- [x] Review job description and core requirements");
    expect(out).toContain("## 8. Personal prep notes");
    expect(out).toContain("My notes");
    expect(out).toContain("Details");
    expect(syncChecklistAndNotesInMarkdown(out, checklist, "My notes")).toBe(out);
  });

  it("rejects rebuilding an existing pack without expectedVersion", async () => {
    const { dataRoot, engineDir, db } = createFixture();
    const store = createPrepStore({ db, dataRoot, engineDir });
    await store.buildPack({ applicationId: "42" });
    await expect(store.buildPack({ applicationId: "42" })).rejects.toMatchObject({
      status: 409,
      code: "version_required",
    });
    expect(store.getPack("42")?.version).toBe(1);
  });

  it("does not adopt a hand-written pack file that two applications could both claim", async () => {
    const { dataRoot, engineDir, db } = createFixture();
    const store = createPrepStore({ db, dataRoot, engineDir });
    db.prepare(
      `INSERT INTO applications (
         id, alias, num, line_no, date, company, via, role, location, url,
         score_text, score, status_raw, status_id, pdf_ready, report_numbers,
         report_file, report_link, report_target, report_text, notes,
         applied_date, applied_date_approx, duplicate_num, search_doc_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "43",
      "43~def",
      43,
      6,
      "2026-12-20",
      "Northstar Systems",
      "Direct",
      "Principal Systems Engineer",
      "Remote (US)",
      "https://example.com/jobs/43",
      "4.2/5",
      4.2,
      "Interview",
      "interview",
      1,
      '["43"]',
      "043-northstar-systems-principal-systems-engineer.md",
      null,
      null,
      "## Fit summary\n- Second application to the same team",
      "",
      "2026-12-21",
      0,
      0,
      43,
    );
    const slug = "northstar-systems-principal-systems-engineer";
    const handwritten = "# Hand-written prep\n\nKeep this text.\n";
    writeFileSync(join(dataRoot, "interview-prep", `${slug}.md`), handwritten, "utf8");

    const built = await store.buildPack({ applicationId: "42" });
    expect(built.slug).not.toBe(slug);
    expect(readFileSync(join(dataRoot, "interview-prep", `${slug}.md`), "utf8")).toBe(handwritten);

    // Building the second matching application must not claim the ambiguous file either.
    const second = await store.buildPack({ applicationId: "43" });
    expect(second.slug).not.toBe(slug);
    expect(second.slug).not.toBe(built.slug);
    expect(readFileSync(join(dataRoot, "interview-prep", `${slug}.md`), "utf8")).toBe(handwritten);
    expect(store.listSummaries().some((summary) => summary.slug === slug)).toBe(false);
    expect(store.getPack("43")?.slug).toBe(second.slug);
  });
  it("stays stable when the pack or the notes contain an unclosed code fence", () => {
    const checklist = [
      { id: "review-jd", label: "Review job description and core requirements", done: true },
    ];
    const unclosed = [
      "# Interview prep pack: Acme",
      "",
      "```",
      "pasted code without a closing fence",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Review job description and core requirements",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
    ].join("\n");
    const once = syncChecklistAndNotesInMarkdown(unclosed, checklist, "New notes");
    const twice = syncChecklistAndNotesInMarkdown(once, checklist, "New notes");
    const thrice = syncChecklistAndNotesInMarkdown(twice, checklist, "New notes");
    expect(twice).toBe(thrice);
    expect((thrice.match(/## 7\. Prep checklist/g) ?? []).length).toBeLessThanOrEqual(2);

    const normal = [
      "# Interview prep pack: Acme",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Review job description and core requirements",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 9. Day-of logistics",
      "",
      "Bring a printed copy.",
      "",
    ].join("\n");
    const openNotes = "```\nnotes with an unclosed fence";
    const a = syncChecklistAndNotesInMarkdown(normal, checklist, openNotes);
    const b = syncChecklistAndNotesInMarkdown(a, checklist, openNotes);
    expect(a).toBe(b);
    expect(a).toContain("Bring a printed copy.");

    const markerNotes = `before\n${PREP_NOTES_END_MARKER}\nafter`;
    const c = syncChecklistAndNotesInMarkdown(normal, checklist, markerNotes);
    const d = syncChecklistAndNotesInMarkdown(c, checklist, markerNotes);
    expect(c).toBe(d);
    expect(c).toContain("Bring a printed copy.");
    expect(c.match(/after/g)?.length).toBe(1);
  });
  it("keeps content below the notes when an unclosed fence hides the notes heading", () => {
    const checklist = [
      { id: "review-jd", label: "Review job description and core requirements", done: true },
    ];
    const md = [
      "# Interview prep pack: Acme",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Review job description and core requirements",
      "",
      "```",
      "stray open fence",
      "",
      "## 8. Personal prep notes",
      "",
      "My notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 9. Day-of logistics",
      "",
      "Bring a printed copy.",
      "",
    ].join("\n");
    const once = syncChecklistAndNotesInMarkdown(md, checklist, "My notes");
    const twice = syncChecklistAndNotesInMarkdown(once, checklist, "My notes");
    expect(once).toContain("Bring a printed copy.");
    expect(once).toContain("## 9. Day-of logistics");
    expect(once).toBe(twice);
  });

  it("keeps sections 4 to 7 when a source excerpt repeats the notes or checklist heading", async () => {
    const { dataRoot, engineDir, db } = createFixture();
    const store = createPrepStore({ db, dataRoot, engineDir });
    db.prepare("UPDATE applications SET report_text = ? WHERE id = ?").run(
      "## Fit summary\n- Strong match\n## 7. Prep checklist\n- Bring references\n## 8. Personal prep notes\n- Call the recruiter",
      "42",
    );
    const built = await store.buildPack({ applicationId: "42" });
    expect(built.markdown).toContain("## 4. Job description snapshot");
    const file = join(dataRoot, built.fileRel);
    const toggled = built.checklist.map((item, idx) =>
      idx === 0 ? { ...item, done: true } : item,
    );
    const patched = await store.patchPack({
      applicationId: "42",
      expectedVersion: built.version,
      checklist: toggled,
    });
    const saved = readFileSync(file, "utf8");
    for (const heading of [
      "## 4. Job description snapshot",
      "## 5. Story bank and saved answers",
      "## 6. Likely questions and questions to ask",
      "## 7. Prep checklist",
    ]) {
      expect(saved).toContain(heading);
    }
    expect(saved).toContain("- Bring references");
    expect(saved).toContain("- [x] Review job description and core requirements");
    expect(saved.match(/^## 8\. Personal prep notes$/gm)?.length).toBe(2);
    expect(patched.markdown).toBe(saved);
    const again = await store.patchPack({
      applicationId: "42",
      expectedVersion: patched.version,
      customNotes: "Ask about on-call.",
    });
    expect(again.markdown).toContain("## 4. Job description snapshot");
    expect(again.markdown).toContain("Ask about on-call.");
    expect(syncChecklistAndNotesInMarkdown(again.markdown, toggled, "Ask about on-call.")).toBe(
      again.markdown,
    );
  });

  it("does not claim an ambiguous hand-written pack when the prep directory cannot be listed", async () => {
    const { dataRoot, engineDir, db } = createFixture();
    const store = createPrepStore({ db, dataRoot, engineDir });
    db.prepare(
      `INSERT INTO applications (
         id, alias, num, line_no, date, company, via, role, location, url,
         score_text, score, status_raw, status_id, pdf_ready, report_numbers,
         report_file, report_link, report_target, report_text, notes,
         applied_date, applied_date_approx, duplicate_num, search_doc_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "43",
      "43~def",
      43,
      6,
      "2026-12-20",
      "Northstar Systems",
      "Direct",
      "Principal Systems Engineer",
      "Remote (US)",
      "https://example.com/jobs/43",
      "4.2/5",
      4.2,
      "Interview",
      "interview",
      1,
      '["43"]',
      "043-northstar-systems-principal-systems-engineer.md",
      null,
      null,
      "## Fit summary\n- Second application to the same team",
      "",
      "2026-12-21",
      0,
      0,
      43,
    );
    const slug = "northstar-systems-principal-systems-engineer";
    const prepDir = join(dataRoot, "interview-prep");
    const handwritten = "# Hand-written prep\n\nKeep this text.\n";
    writeFileSync(join(prepDir, `${slug}.md`), handwritten, "utf8");
    chmodSync(prepDir, 0o311);
    let listingDenied = false;
    try {
      readdirSync(prepDir);
    } catch {
      listingDenied = true;
    }
    try {
      if (!listingDenied) return;
      const built = await store.buildPack({ applicationId: "42" });
      expect(built.slug).not.toBe(slug);
      expect(readFileSync(join(prepDir, `${slug}.md`), "utf8")).toBe(handwritten);
    } finally {
      chmodSync(prepDir, 0o755);
    }
  });

  it("keeps a UTF-8 byte order mark when a failed commit restores the previous file", async () => {
    const { dataRoot, engineDir, db } = createFixture();
    const store = createPrepStore({ db, dataRoot, engineDir });
    const built = await store.buildPack({ applicationId: "42" });
    const file = join(dataRoot, built.fileRel);
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), readFileSync(file)]);
    writeFileSync(file, withBom);
    const original = db.exec.bind(db);
    const spy = vi.spyOn(db, "exec").mockImplementation((sql: string) => {
      if (sql === "COMMIT") throw new Error("injected commit failure");
      return original(sql);
    });
    try {
      await expect(
        store.patchPack({
          applicationId: "42",
          expectedVersion: built.version,
          markdown: `${built.markdown}\n## Extra section\n\nAdded text.\n`,
        }),
      ).rejects.toThrow("injected commit failure");
    } finally {
      spy.mockRestore();
    }
    expect(readFileSync(file).equals(withBom)).toBe(true);
    expect(store.getPack("42")?.version).toBe(built.version);
    const backups = readdirSync(join(dataRoot, "data", "prep-backups"));
    expect(backups.length).toBeGreaterThan(0);
    const backup = readFileSync(join(dataRoot, "data", "prep-backups", backups[0] ?? ""));
    expect(backup.equals(withBom)).toBe(true);
  });

  it("replaces notes cleanly when the notes repeat a managed heading", () => {
    const built = buildPrepMarkdown({
      application: {
        id: "42",
        num: 42,
        company: "Northstar Systems",
        role: "Engineer",
        location: "Remote",
        url: "",
        scoreText: "",
        statusRaw: "Interview",
        appliedDate: null,
        notes: "",
        reportFile: null,
        reportText: null,
      },
      interviews: [],
      answers: [],
      jdText: null,
      storyBankText: null,
      profileHighlights: [],
      checklist: DEFAULT_CHECKLIST,
      customNotes: "",
      builtAtIso: "2026-12-24T12:00:00.000Z",
    });
    const stripStartMarkers = (md: string): string =>
      md
        .split("\n")
        .filter((line) => line !== PREP_CHECKLIST_START_MARKER && line !== PREP_NOTES_START_MARKER)
        .join("\n");
    for (const start of [built.markdown, stripStartMarkers(built.markdown)]) {
      let md = start;
      const sequence = [
        "Intro line\n## 8. Personal prep notes\nSecond part",
        "Intro line changed\n## 8. Personal prep notes\nSecond part",
        "Final line\n## 7. Prep checklist\nTail",
      ];
      for (const notes of sequence) {
        md = syncChecklistAndNotesInMarkdown(md, DEFAULT_CHECKLIST, notes);
        expect(syncChecklistAndNotesInMarkdown(md, DEFAULT_CHECKLIST, notes)).toBe(md);
      }
      expect(md).not.toContain("Intro line");
      expect(md).not.toContain("Second part");
      expect(md).toContain("Final line\n## 7. Prep checklist\nTail");
      expect(md.match(/^## 7\. Prep checklist$/gm)?.length).toBe(2);
      const cleared = syncChecklistAndNotesInMarkdown(md, DEFAULT_CHECKLIST, "");
      expect(cleared).not.toContain("Final line");
      expect(cleared).not.toContain("Tail");
    }
  });

  it("keeps every section when excerpts repeat a managed heading and the notes end marker", () => {
    const built = buildPrepMarkdown({
      application: {
        id: "42",
        num: 42,
        company: "Northstar Systems",
        role: "Engineer",
        location: "Remote",
        url: "",
        scoreText: "",
        statusRaw: "Interview",
        appliedDate: null,
        notes: "",
        reportFile: "r.md",
        reportText: "## Summary\n- Strong match\n## 8. Personal prep notes\n- Call the recruiter",
      },
      interviews: [],
      answers: [],
      jdText: "JD body",
      storyBankText: `Story text\n${PREP_NOTES_END_MARKER}\nMore story text`,
      profileHighlights: [],
      checklist: DEFAULT_CHECKLIST,
      customNotes: "Notes",
      builtAtIso: "2026-12-24T12:00:00.000Z",
    });
    expect(built.markdown).toContain("More story text");
    expect(built.markdown.split("\n").filter((line) => line === PREP_NOTES_END_MARKER).length).toBe(
      1,
    );
    // Also cover a pack built before the start markers existed, with the marker copied in by hand.
    const older = built.markdown
      .split("\n")
      .filter((line) => line !== PREP_CHECKLIST_START_MARKER && line !== PREP_NOTES_START_MARKER)
      .join("\n")
      .replace("Story text", `Story text\n${PREP_NOTES_END_MARKER}`);
    for (const start of [built.markdown, older]) {
      const saved = syncChecklistAndNotesInMarkdown(start, DEFAULT_CHECKLIST, "Notes changed");
      for (const heading of [
        "## 4. Job description snapshot",
        "## 5. Story bank and saved answers",
        "## 6. Likely questions and questions to ask",
        "## 7. Prep checklist",
      ]) {
        expect(saved).toContain(heading);
      }
      expect(saved).toContain("More story text");
      expect(saved).toContain("Notes changed");
      expect(syncChecklistAndNotesInMarkdown(saved, DEFAULT_CHECKLIST, "Notes changed")).toBe(
        saved,
      );
    }
  });

  it("keeps an intentionally empty checklist empty after a PATCH", async () => {
    const { dataRoot, engineDir, db } = createFixture();
    const store = createPrepStore({ db, dataRoot, engineDir });
    const built = await store.buildPack({ applicationId: "42" });
    expect(built.checklist.length).toBeGreaterThan(0);

    const patched = await store.patchPack({
      applicationId: "42",
      expectedVersion: built.version,
      checklist: [],
    });
    expect(patched.checklist).toEqual([]);
    expect(store.getPack("42")?.checklist).toEqual([]);
  });

  it("syncs markerless packs whose notes sit above the checklist and end with the notes marker", () => {
    const md = [
      "# Pack",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Old item",
      "",
      "## 9. Appendix",
      "",
      "keep",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "New notes",
    );
    expect(synced.match(/^## 7\. Prep checklist$/gm)?.length).toBe(1);
    expect(synced).not.toContain("Old item");
    expect(synced).toContain("- [x] Research company");
    expect(synced).toContain("## 9. Appendix");
    expect(synced).toContain("keep");
  });

  it("ignores managed headings and markers inside multiline HTML comments", () => {
    const md = [
      "# Pack",
      "",
      "<!--",
      "## 7. Prep checklist",
      "## 8. Personal prep notes",
      "-->",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Old item",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "New notes",
    );
    expect(synced).toContain("<!--\n## 7. Prep checklist\n## 8. Personal prep notes\n-->");
    expect(synced).not.toContain("Old item");
    expect(synced).toContain("New notes");
  });

  it("does not treat an appendix checklist heading as the managed checklist", () => {
    const md = [
      "# Pack",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 9. Appendix",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Appendix item",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "New notes",
    );
    expect(synced).toContain("- [ ] Appendix item");
    expect(synced).toContain("## 9. Appendix");
  });

  it("ignores a notes end marker that sits inside a multiline HTML comment", () => {
    const md = [
      "# Pack",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Old item",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 9. Appendix",
      "",
      "<!--",
      PREP_NOTES_END_MARKER,
      "-->",
      "",
      "keep appendix",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "New notes",
    );
    expect(synced).toContain("## 9. Appendix");
    expect(synced).toContain("keep appendix");
  });

  it("does not treat a comment marker inside a fenced code block as a comment", () => {
    const md = [
      "# Pack",
      "",
      "```html",
      "<!--",
      "```",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Old item",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "New notes",
    );
    expect(synced.match(/^## 7\. Prep checklist$/gm)?.length).toBe(1);
    expect(synced.match(/^## 8\. Personal prep notes$/gm)?.length).toBe(1);
    expect(synced).toContain("<!--");
    const toc = extractToc(md);
    expect(toc.some((item) => item.text === "7. Prep checklist")).toBe(true);
    expect(toc.some((item) => item.text === "8. Personal prep notes")).toBe(true);
  });
  it("keeps the appendix when the notes contain an unclosed HTML comment", () => {
    for (const notes of ["<!-- draft idea", "<!--"]) {
      const md = [
        "# Pack",
        "",
        PREP_CHECKLIST_START_MARKER,
        "## 7. Prep checklist",
        "",
        "- [ ] Old item",
        "",
        PREP_NOTES_START_MARKER,
        "## 8. Personal prep notes",
        "",
        notes,
        "",
        PREP_NOTES_END_MARKER,
        "",
        "## 9. Appendix",
        "",
        "keep appendix",
        "",
      ].join("\n");
      const checklist = [{ id: "a", label: "Research company", done: true }];
      const once = syncChecklistAndNotesInMarkdown(md, checklist, notes);
      const twice = syncChecklistAndNotesInMarkdown(once, checklist, notes);
      expect(once).toContain("## 9. Appendix");
      expect(once).toContain("keep appendix");
      expect(once.match(/^## 7\. Prep checklist$/gm)?.length).toBe(1);
      expect(twice).toBe(once);
    }
  });

  it("keeps the appendix when notes mention a comment opener inline", () => {
    const md = [
      "# Pack",
      "",
      PREP_CHECKLIST_START_MARKER,
      "## 7. Prep checklist",
      "",
      "- [ ] Old item",
      "",
      PREP_NOTES_START_MARKER,
      "## 8. Personal prep notes",
      "",
      "Use `<!--` to start a comment.",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 9. Appendix",
      "",
      "keep appendix",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "Use `<!--` to start a comment.",
    );
    expect(synced).toContain("keep appendix");
    expect(synced.match(/^## 7\. Prep checklist$/gm)?.length).toBe(1);
  });

  it("keeps a legacy appendix when unclosed notes comments hide the end marker and a commented marker follows", () => {
    const md = [
      "# Pack",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Old item",
      "",
      "## 8. Personal prep notes",
      "",
      "<!-- draft",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 9. Appendix",
      "",
      "<!--",
      PREP_NOTES_END_MARKER,
      "-->",
      "",
      "keep appendix",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "<!-- draft",
    );
    expect(synced).toContain("keep appendix");
    expect(synced).toContain("<!--\n" + PREP_NOTES_END_MARKER + "\n-->");
  });

  it("does not treat a checklist heading under an H1 appendix as the managed checklist", () => {
    const md = [
      "# Pack",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "# Appendix",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Appendix item",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "New notes",
    );
    expect(synced).toContain("- [ ] Appendix item");
    expect(synced).toContain("# Appendix");
  });

  it("does not treat a comment opener inside a list-indented fence as a comment", () => {
    const md = [
      "# Pack",
      "",
      "- item",
      "    ```html",
      "    <!--",
      "    ```",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Old item",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "New notes",
    );
    expect(synced.match(/^## 7\. Prep checklist$/gm)?.length).toBe(1);
    expect(synced.match(/^## 8\. Personal prep notes$/gm)?.length).toBe(1);
    expect(synced).not.toContain("Old item");
  });
  it("keeps an H1 appendix that follows a legacy checklist below the notes end marker", () => {
    const md = [
      "# Pack",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Old item",
      "",
      "# Appendix",
      "",
      "keep appendix",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "New notes",
    );
    expect(synced).toContain("# Appendix");
    expect(synced).toContain("keep appendix");
  });

  it("ignores a notes end marker example inside a closed fence when the real marker is hidden by a comment", () => {
    const md = [
      "# Pack",
      "",
      PREP_CHECKLIST_START_MARKER,
      "## 7. Prep checklist",
      "",
      "- [ ] Old item",
      "",
      PREP_NOTES_START_MARKER,
      "## 8. Personal prep notes",
      "",
      "<!-- draft",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 9. Appendix",
      "",
      "```html",
      PREP_NOTES_END_MARKER,
      "```",
      "",
      "keep appendix",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "<!-- draft",
    );
    expect(synced).toContain("## 9. Appendix");
    expect(synced).toContain("keep appendix");
    expect(synced).toContain("```html\n" + PREP_NOTES_END_MARKER + "\n```");
  });

  it("ignores fence markers inside a closed HTML comment", () => {
    const md = [
      "# Pack",
      "",
      "<!-- old",
      "```js",
      "-->",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Old item",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 9. Appendix",
      "",
      "keep appendix",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "New notes",
    );
    expect(synced.match(/^## 7\. Prep checklist$/gm)?.length).toBe(1);
    expect(synced.match(/^## 8\. Personal prep notes$/gm)?.length).toBe(1);
    expect(synced).toContain("keep appendix");
  });
  it("keeps table of contents headings after a code example that contains a list and an indented fence", () => {
    const md = [
      "## Real one",
      "",
      "```",
      "- item",
      "    ```",
      "## Fake heading",
      "```",
      "",
      "## Real two",
      "",
    ].join("\n");
    expect(extractToc(md).map((item) => item.text)).toEqual(["Real one", "Real two"]);
  });
  it("keeps an H1 appendix when a closed HTML comment before it contains a fence line", () => {
    const md = [
      "# Pack",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] old",
      "",
      "<!--",
      "```",
      "-->",
      "",
      "# Appendix",
      "",
      "keep me",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "New notes",
    );
    expect(synced).toContain("# Appendix");
    expect(synced).toContain("keep me");
  });

  it("keeps an appendix checklist when a closed HTML comment hides the H1 appendix heading from the fence scan", () => {
    const md = [
      "# Pack",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "<!--",
      "```",
      "-->",
      "",
      "# Appendix",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] appendix item keep",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "New notes",
    );
    expect(synced).toContain("- [ ] appendix item keep");
  });

  it("ignores a fenced notes end marker example in a legacy appendix", () => {
    const md = [
      "# Pack",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Old",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 9. Appendix",
      "",
      "```html",
      PREP_NOTES_END_MARKER,
      "```",
      "",
      "keep appendix",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "New notes",
    );
    expect(synced).toContain("## 9. Appendix");
    expect(synced).toContain("keep appendix");
  });

  it("replaces an indented managed checklist heading instead of leaving a duplicate", () => {
    const md = [
      "# Pack",
      "",
      PREP_CHECKLIST_START_MARKER,
      "   ## 7. Prep checklist",
      "",
      "- [ ] old",
      "",
      PREP_NOTES_START_MARKER,
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(
      md,
      [{ id: "a", label: "Research company", done: true }],
      "New notes",
    );
    expect(synced.match(/^ *## 7\. Prep checklist$/gm)?.length).toBe(1);
    expect(synced).not.toContain("- [ ] old");
  });
  it("keeps sections below a checklist that contains an unclosed HTML comment", () => {
    const checklist = [{ id: "a", label: "Research company", done: true }];
    const legacy = [
      "# Pack",
      "",
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] x",
      "",
      "<!-- todo",
      "",
      "# Appendix",
      "",
      "keep me",
      "",
    ].join("\n");
    const markedBelow = [
      "# Pack",
      "",
      PREP_NOTES_START_MARKER,
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      PREP_CHECKLIST_START_MARKER,
      "## 7. Prep checklist",
      "",
      "- [ ] x",
      "",
      "<!-- todo",
      "",
      "# Appendix",
      "",
      "keep me",
      "",
    ].join("\n");
    const markedAbove = [
      "# Pack",
      "",
      PREP_CHECKLIST_START_MARKER,
      "## 7. Prep checklist",
      "",
      "- [ ] x",
      "",
      "<!-- todo",
      "",
      "## User section",
      "",
      "keep me",
      "",
      PREP_NOTES_START_MARKER,
      "## 8. Personal prep notes",
      "",
      "Old notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
    ].join("\n");
    for (const md of [legacy, markedBelow, markedAbove]) {
      const synced = syncChecklistAndNotesInMarkdown(md, checklist, "New notes");
      expect(synced).toContain("keep me");
    }
  });
});

describe("prep pack deferred edge cases", () => {
  const checklist = [{ id: "review-jd", label: "Review job description", done: false }];

  it("closes an HTML comment that excerpt truncation leaves open so later sections stay visible", () => {
    const jdText = [
      "Intro line",
      "",
      "<!-- internal note that never closes",
      "filler text ".repeat(400),
    ].join("\n");
    const built = buildPrepMarkdown({
      application: {
        id: "42",
        num: 42,
        company: "Northstar Systems",
        role: "Engineer",
        location: "Remote",
        url: "",
        scoreText: "",
        statusRaw: "Interview",
        appliedDate: "",
        notes: "",
        reportFile: null,
        reportText: null,
      },
      interviews: [],
      answers: [],
      jdText,
      storyBankText: null,
      profileHighlights: [],
      checklist,
      customNotes: "Ask about the team.",
      builtAtIso: "2026-12-24T12:00:00.000Z",
    });
    expect(built.markdown).toContain("*(Excerpt truncated for quick reading.)*");
    const cut = built.markdown.indexOf("*(Excerpt truncated for quick reading.)*");
    expect(built.markdown.slice(0, cut)).toContain("\n-->\n");
  });

  it("keeps a user section placed between a marked checklist and the notes start marker", () => {
    const md = [
      "# Pack",
      "",
      PREP_CHECKLIST_START_MARKER,
      "## 7. Prep checklist",
      "",
      "- [ ] Old item",
      "",
      "### My own section",
      "",
      "keep me",
      "",
      PREP_NOTES_START_MARKER,
      "## 8. Personal prep notes",
      "",
      "notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(md, checklist, "notes");
    expect(synced).toContain("### My own section");
    expect(synced).toContain("keep me");
    expect(syncChecklistAndNotesInMarkdown(synced, checklist, "notes")).toBe(synced);
  });

  it("keeps an appendix after a top-level fence, a list-like line, and an indented delimiter", () => {
    const body = [
      "- [ ] Old item",
      "```",
      "- item",
      "    ```",
      "more code",
      "```",
      "",
      "## Appendix",
      "",
      "keep appendix",
      "",
    ];
    const legacy = [
      "# Pack",
      "",
      "## 7. Prep checklist",
      "",
      ...body,
      "## 8. Personal prep notes",
      "",
      "notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
    ].join("\n");
    const marked = [
      "# Pack",
      "",
      PREP_CHECKLIST_START_MARKER,
      "## 7. Prep checklist",
      "",
      ...body,
      PREP_NOTES_START_MARKER,
      "## 8. Personal prep notes",
      "",
      "notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
    ].join("\n");
    for (const md of [legacy, marked]) {
      const synced = syncChecklistAndNotesInMarkdown(md, checklist, "notes");
      expect(synced).toContain("## Appendix");
      expect(synced).toContain("keep appendix");
      expect(syncChecklistAndNotesInMarkdown(synced, checklist, "notes")).toBe(synced);
    }
  });

  it("replaces an indented checklist heading that ends with closing hashes instead of duplicating it", () => {
    const legacy = [
      "# Pack",
      "",
      "   ## 7. Prep checklist ##",
      "",
      "- [ ] Old item",
      "",
      "## 8. Personal prep notes",
      "",
      "notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## Appendix",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(legacy, checklist, "notes");
    expect(synced).not.toContain("Prep checklist ##");
    expect(synced.match(/Prep checklist/g)?.length).toBe(1);
    expect(synced).toContain("## Appendix");

    const marked = [
      "# Pack",
      "",
      PREP_CHECKLIST_START_MARKER,
      "   ## 7. Prep checklist ##",
      "",
      "- [ ] Old item",
      "",
      PREP_NOTES_START_MARKER,
      "## 8. Personal prep notes",
      "",
      "notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
    ].join("\n");
    const syncedMarked = syncChecklistAndNotesInMarkdown(marked, checklist, "notes");
    expect(syncedMarked).not.toContain("Prep checklist ##");
    expect(syncedMarked.match(/Prep checklist/g)?.length).toBe(1);
  });

  it("lists table of contents headings that follow a closing comment marker", () => {
    expect(
      extractToc(["<!-- hidden --> ## Visible", "", "## Next"].join("\n")).map((item) => item.text),
    ).toEqual(["Visible", "Next"]);
    expect(
      extractToc(["<!-- hidden", "--> ## Visible", "", "## Next"].join("\n")).map(
        (item) => item.text,
      ),
    ).toEqual(["Visible", "Next"]);
    expect(extractToc([PREP_NOTES_END_MARKER, "## After"].join("\n")).map((i) => i.text)).toEqual([
      "After",
    ]);
  });
});

describe("prep pack review follow-up", () => {
  const checklist = [{ id: "review-jd", label: "Review job description", done: false }];

  it("keeps user text inside an unclosed fence that contains sample managed headings", () => {
    const md = [
      "# Pack",
      "",
      "```",
      "## 7. Prep checklist",
      "sample",
      "## 8. Personal prep notes",
      "",
      "user observations",
      "",
      "## 7. Prep checklist",
      "",
      "- [ ] Old item",
      "",
      "## 8. Personal prep notes",
      "",
      "notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
      "## Appendix",
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(md, checklist, "notes");
    expect(synced).toContain("sample");
    expect(synced).toContain("user observations");
    expect(synced).toContain("## Appendix");
  });

  it("keeps a user heading that follows a closing comment marker on the same line", () => {
    const md = [
      "# Pack",
      "",
      PREP_CHECKLIST_START_MARKER,
      "## 7. Prep checklist",
      "",
      "- [ ] Old item",
      "",
      "<!-- note --> ### Appendix",
      "",
      "appendix body",
      "",
      PREP_NOTES_START_MARKER,
      "## 8. Personal prep notes",
      "",
      "notes",
      "",
      PREP_NOTES_END_MARKER,
      "",
    ].join("\n");
    const synced = syncChecklistAndNotesInMarkdown(md, checklist, "notes");
    expect(synced).toContain("<!-- note --> ### Appendix");
    expect(synced).toContain("appendix body");
  });

  it("closes an excerpt comment that follows another closed comment on the same line", () => {
    const jdText = [
      "Intro",
      "",
      "<!-- first --> <!-- second never closes",
      "filler text ".repeat(400),
    ].join("\n");
    const built = buildPrepMarkdown({
      application: {
        id: "42",
        num: 42,
        company: "Northstar Systems",
        role: "Engineer",
        location: "Remote",
        url: "",
        scoreText: "",
        statusRaw: "Interview",
        appliedDate: "",
        notes: "",
        reportFile: null,
        reportText: null,
      },
      interviews: [],
      answers: [],
      jdText,
      storyBankText: null,
      profileHighlights: [],
      checklist,
      customNotes: "Ask about the team.",
      builtAtIso: "2026-12-24T12:00:00.000Z",
    });
    const cut = built.markdown.indexOf("*(Excerpt truncated for quick reading.)*");
    expect(built.markdown.slice(0, cut)).toContain("\n-->\n");
    expect(
      extractToc(built.markdown)
        .map((item) => item.text)
        .includes("5. Story bank and saved answers"),
    ).toBe(true);
  });

  it("lists the same headings as the reader around list fences and adjacent comments", () => {
    expect(
      extractToc(["- item", "  ```", "  code", "    ```", "", "## H"].join("\n")).map(
        (item) => item.text,
      ),
    ).toEqual(["H"]);
    expect(
      extractToc(["## A", "<!-- x --> <!-- y", "## Hidden", "## B"].join("\n")).map(
        (item) => item.text,
      ),
    ).toEqual(["A"]);
  });
});
