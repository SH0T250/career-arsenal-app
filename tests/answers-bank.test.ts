import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANSWER_RULES,
  EEO_DECLINE_ANSWER,
  applyAnswerAction,
  buildAnswerBank,
  harvestReports,
  lookupAnswer,
  qKey,
  standingAnswers,
  topicOf,
} from "../arsenal/src/answers/bank.ts";
import { answerActionSchema, answerPostActionSchema } from "../arsenal/src/answers/schema.ts";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { loadMigrations, migrate } from "../arsenal/src/db/migrate.ts";

const tempDirs: string[] = [];
const openDbs: Database[] = [];

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    if (db) closeDatabase(db);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createDb(): Database {
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations());
  openDbs.push(db);
  return db;
}

function createWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "ca-answers-"));
  mkdirSync(join(dir, "config"), { recursive: true });
  mkdirSync(join(dir, "reports"), { recursive: true });
  tempDirs.push(dir);
  return dir;
}

describe("answer bank topics and standing answers", () => {
  it("groups question wordings by topic and keeps narrow patterns ahead of broad ones", () => {
    expect(topicOf("Will you require H-1B sponsorship now or in the future?")?.id).toBe(
      "sponsorship",
    );
    expect(topicOf("Are you legally authorized to work without visa sponsorship?")?.id).toBe(
      "work_auth",
    );
    expect(topicOf("Are you Hispanic or Latino?")?.id).toBe("hispanic");
    expect(topicOf("What is your race or ethnicity?")?.id).toBe("race");
    expect(topicOf("Protected veteran status")?.id).toBe("veteran");
    expect(qKey("Do you have a Bachelor's degree?")).toBe(qKey("Bachelor's degree"));
  });

  it("reads standing answers from profile.yml, always declines EEO, and never guesses unknown fields", () => {
    const standing = standingAnswers({
      application_defaults: {
        screener_answers: {
          requires_visa_sponsorship_now_or_future: false,
          us_citizen: true,
        },
        salary_answer: {
          anchor: "$115,000",
        },
      },
    });
    expect(standing.find((x) => x.topic === "sponsorship")?.answer).toBe("No");
    expect(standing.find((x) => x.topic === "citizen")?.answer).toBe("Yes");
    expect(standing.find((x) => x.topic === "salary")?.answer).toBe("$115,000");
    // Every EEO topic always defaults to "Prefer not to answer".
    const eeoRows = standing.filter((x) => x.eeo);
    expect(eeoRows.length).toBeGreaterThanOrEqual(6);
    for (const row of eeoRows) {
      expect(row.answer).toBe(EEO_DECLINE_ANSWER);
    }
    expect(standing.find((x) => x.topic === "veteran")?.answer).toBe(EEO_DECLINE_ANSWER);
    // Unknown screener fields stay out and are never guessed.
    expect(standing.filter((x) => x.topic === "work_auth")).toHaveLength(0);
  });

  it("ships static rules without personal data", () => {
    expect(ANSWER_RULES.can.length).toBeGreaterThan(0);
    expect(ANSWER_RULES.ask.length).toBeGreaterThan(0);
    expect(ANSWER_RULES.never.length).toBeGreaterThan(0);
    const allText = [...ANSWER_RULES.can, ...ANSWER_RULES.ask, ...ANSWER_RULES.never].join(" ");
    expect(allText).toContain("Prefer not to answer");
  });
});

describe("report harvesting", () => {
  it("merges bolded and plain answers and counts blanks", () => {
    const makeReport = (selection: string) => ({
      num: 1,
      slug: "northwind-labs",
      text: [
        "## Application Answers",
        "",
        "**Date:** 2026-11-03",
        "**State:** submitted",
        "",
        "### Free-text answers",
        "",
        "- None captured.",
        "",
        "### Selections made",
        "",
        selection,
        "",
        "### Other field values",
        "",
        "1. **Education start year:** LEFT BLANK: not in candidate's files",
        "",
        "### Files used",
        "",
        "- None captured.",
        "",
      ].join("\n"),
    });

    const groups = harvestReports([
      makeReport("1. **Sponsorship:** **No**."),
      makeReport("1. **Requires visa sponsorship now or in the future:** No"),
    ]);

    const sponsorship = groups.find((g) => g.topic === "sponsorship");
    expect(sponsorship?.answers).toEqual([{ answer: "No", count: 2 }]);
    expect(sponsorship?.count).toBe(2);

    const eduStart = groups.find((g) => g.question === "Education start year");
    expect(eduStart?.blank).toBe(2);
    expect(eduStart?.answers).toEqual([]);
  });
});

describe("store actions, lookup precedence, and hide", () => {
  it("deduplicates need -> learn into one entry and lookup only trusts saved or standing answers", () => {
    const db = createDb();
    const root = createWorkspace();

    const needRes = applyAnswerAction(db, {
      action: "need",
      question: "Willing to work weekends?",
      row: 5,
      company: "Northwind Labs",
    });
    expect(needRes.ok).toBe(true);

    const learnRes = applyAnswerAction(db, {
      action: "learn",
      question: "Willing to work weekends?",
      answer: "Yes",
      company: "Beacon Health",
    });
    expect(learnRes.ok).toBe(true);

    const bankMid = buildAnswerBank(db, root);
    expect(bankMid.needed).toHaveLength(0);
    expect(bankMid.review).toHaveLength(1);
    expect(bankMid.review[0]?.where).toHaveLength(2);

    // Review entries are suggestions only, never treated as found.
    const sug = lookupAnswer(db, root, "Are you willing to work weekends?");
    expect(sug.found).toBe(false);
    if (!sug.found) {
      expect(sug.suggestion).toBe("Yes");
    }

    // Approving moves the entry to saved, and lookup trusts it.
    const reviewId = bankMid.review[0]?.id;
    expect(reviewId).toBeTruthy();
    const saveRes = applyAnswerAction(db, {
      action: "save",
      id: reviewId,
      answer: "Yes, occasionally",
    });
    expect(saveRes.ok).toBe(true);

    const found = lookupAnswer(db, root, "Are you willing to work weekends?");
    expect(found.found).toBe(true);
    if (found.found) {
      expect(found.answer).toBe("Yes, occasionally");
      expect(found.from).toBe("saved on dashboard");
    }

    // Empty answer is rejected.
    const badSave = applyAnswerAction(db, { action: "save", question: "x", answer: "   " });
    expect(badSave.ok).toBe(false);
  });

  it("lets saved answers override standing profile and EEO defaults", () => {
    const db = createDb();
    const root = createWorkspace();
    writeFileSync(
      join(root, "config", "profile.yml"),
      [
        "application_defaults:",
        "  screener_answers:",
        "    requires_visa_sponsorship_now_or_future: false",
      ].join("\n"),
    );

    const before = lookupAnswer(db, root, "Will you need visa sponsorship?");
    expect(before.found).toBe(true);
    if (before.found) {
      expect(before.from).toBe("config/profile.yml");
      expect(before.answer).toBe("No");
    }

    const eeoLookup = lookupAnswer(db, root, "What is your veteran status?");
    expect(eeoLookup.found).toBe(true);
    if (eeoLookup.found) {
      expect(eeoLookup.from).toBe("EEO rule: decline");
      expect(eeoLookup.answer).toBe(EEO_DECLINE_ANSWER);
    }

    const saved = applyAnswerAction(db, {
      action: "save",
      question: "Will you need visa sponsorship?",
      answer: "No, US citizen",
    });
    expect(saved.ok).toBe(true);

    const after = lookupAnswer(db, root, "Will you need visa sponsorship?");
    expect(after.found).toBe(true);
    if (after.found) {
      expect(after.from).toBe("saved on dashboard");
      expect(after.answer).toBe("No, US citizen");
    }
  });

  it("hides learned questions and deletes saved entries cleanly", () => {
    const db = createDb();
    const root = createWorkspace();
    writeFileSync(
      join(root, "reports", "001-northwind-labs-2026-11-03.md"),
      [
        "# Report",
        "",
        "## Application Answers",
        "",
        "**Date:** 2026-11-03",
        "**State:** submitted",
        "",
        "### Selections made",
        "",
        "1. **How many years of SQL experience:** 6 years",
        "",
      ].join("\n"),
    );

    const bank1 = buildAnswerBank(db, root);
    expect(bank1.learned).toHaveLength(1);
    const key = bank1.learned[0]?.key ?? "";
    expect(key).toBeTruthy();

    expect(applyAnswerAction(db, { action: "hide", key }).ok).toBe(true);
    const bank2 = buildAnswerBank(db, root);
    expect(bank2.learned).toHaveLength(0);

    const added = applyAnswerAction(db, {
      action: "save",
      question: "Preferred work style?",
      answer: "Remote",
    });
    expect(added.ok).toBe(true);
    expect(applyAnswerAction(db, { action: "delete", id: added.id ?? "" }).ok).toBe(true);
    expect(applyAnswerAction(db, { action: "delete", id: "missing-id" }).ok).toBe(false);
  });

  it("enforces strict Zod boundaries on actions", () => {
    expect(
      answerPostActionSchema.safeParse({ action: "save", question: "Q", answer: "A" }).success,
    ).toBe(true);
    expect(
      answerPostActionSchema.safeParse({
        action: "save",
        question: "Q",
        answer: "A",
        extra: true,
      }).success,
    ).toBe(false);
    // HTTP POST rejects agent-only need/learn actions.
    expect(answerPostActionSchema.safeParse({ action: "need", question: "Q" }).success).toBe(false);
    expect(answerActionSchema.safeParse({ action: "need", question: "Q", row: 2 }).success).toBe(
      true,
    );
  });

  it("prioritizes marketing opt-out ahead of SMS consent and supports long learned keys", () => {
    expect(topicOf("Receive job alerts via SMS?")?.id).toBe("marketing");
    expect(topicOf("Text message (SMS) consent about your application")?.id).toBe("sms");

    const longQuestion =
      "Please describe your experience with " + "distributed systems ".repeat(25);
    const groups = harvestReports([
      {
        num: 3,
        slug: "summit-grid",
        text: [
          "## Application Answers",
          "",
          "**Date:** 2026-11-08",
          "**State:** submitted",
          "",
          "### Selections made",
          "",
          `1. **${longQuestion}:** Extensive`,
          "",
          "### Other field values",
          "",
          "1. **Security badge number:** ",
          "2. **Former manager email:** Needs review from candidate",
          "",
        ].join("\n"),
      },
    ]);

    const longGroup = groups.find((g) => g.question.startsWith("Please describe your experience"));
    expect(longGroup).toBeTruthy();
    expect((longGroup?.key ?? "").length).toBeLessThanOrEqual(300);
    expect(
      answerPostActionSchema.safeParse({ action: "hide", key: longGroup?.key ?? "" }).success,
    ).toBe(true);

    const emptyField = groups.find((g) => g.question === "Security badge number");
    expect(emptyField?.blank).toBe(1);
    const needsField = groups.find((g) => g.question === "Former manager email");
    expect(needsField?.blank).toBe(1);
  });

  it("handles without-requiring-sponsorship, long saved coverage, and empty-qKey questions", () => {
    expect(
      topicOf("Are you legally authorized to work without requiring visa sponsorship?")?.id,
    ).toBe("work_auth");

    const db = createDb();
    const root = createWorkspace();

    // Long question saved should mark the matching harvested question as covered.
    const longQuestion =
      "Please describe your experience with " + "distributed systems ".repeat(15);
    writeFileSync(
      join(root, "reports", "004-orbit-2026-11-09.md"),
      [
        "# Report",
        "",
        "## Application Answers",
        "",
        "**Date:** 2026-11-09",
        "**State:** submitted",
        "",
        "### Selections made",
        "",
        `1. **${longQuestion}:** 5 years`,
        "",
      ].join("\n"),
    );
    expect(
      applyAnswerAction(db, { action: "save", question: longQuestion, answer: "5 years" }).ok,
    ).toBe(true);
    const bankAfterLong = buildAnswerBank(db, root);
    expect(bankAfterLong.learned[0]?.covered).toBe(true);

    // Distinct non-Latin / stopword-only questions must not merge when qKey is empty.
    expect(applyAnswerAction(db, { action: "need", question: "希望年収は？" }).ok).toBe(true);
    expect(applyAnswerAction(db, { action: "need", question: "勤務開始可能日は？" }).ok).toBe(true);
    const bankAfterNonLatin = buildAnswerBank(db, root);
    expect(bankAfterNonLatin.needed).toHaveLength(2);
  });

  it("maps more without-sponsorship wordings to work authorization only", () => {
    for (const q of [
      "Are you legally authorized to work without requiring any visa sponsorship?",
      "Are you authorized to work without employer sponsorship?",
      "Can you work in the US without the need for visa sponsorship?",
      "Are you authorized to work in the US without an employer's sponsorship?",
      "Are you authorized to work in the US without the need for employer sponsorship?",
      "Are you authorized to work in the US without an employer\u2019s sponsorship?",
    ]) {
      expect(topicOf(q)?.id, q).toBe("work_auth");
    }
    for (const q of [
      "Do you require visa sponsorship?",
      "Will you now or in the future require sponsorship for employment visa status?",
      "Will you require sponsorship without exception?",
    ]) {
      expect(topicOf(q)?.id, q).toBe("sponsorship");
    }
  });

  it("does not treat onboarding orientation questions as sexual orientation", () => {
    expect(topicOf("Can you attend mandatory new hire orientation on Monday?")).toBeNull();
    expect(topicOf("What is your orientation preference for the office layout?")).toBeNull();
    expect(topicOf("What is your sexual orientation?")?.id).toBe("orientation");
    expect(topicOf("What is your orientation?")?.id).toBe("orientation");
    expect(topicOf("Orientation?")?.id).toBe("orientation");
    expect(topicOf("Can you attend your orientation on Monday?")).toBeNull();
    expect(topicOf("For office seating, what is your orientation preference?")).toBeNull();
    expect(topicOf("Do you identify as LGBTQIA+?")?.id).toBe("orientation");
    expect(topicOf("Are you transgender?")?.id).toBe("orientation");
    expect(topicOf("What is your gender identity?")?.id).toBe("gender");
  });

  it("looks up approved non-Latin answers by exact question text", () => {
    const db = createDb();
    const root = createWorkspace();
    expect(
      applyAnswerAction(db, { action: "learn", question: "希望年収は？", answer: "800万円" }).ok,
    ).toBe(true);
    const review = buildAnswerBank(db, root).review.find((e) => e.question === "希望年収は？");
    expect(review).toBeTruthy();
    expect(
      applyAnswerAction(db, { action: "save", id: review?.id ?? "", answer: "800万円" }).ok,
    ).toBe(true);
    const hit = lookupAnswer(db, root, "希望年収は？");
    expect(hit.found).toBe(true);
    expect(hit.found ? hit.answer : "").toBe("800万円");
    expect(lookupAnswer(db, root, "勤務開始可能日は？").found).toBe(false);
  });

  it("saves a long harvested question unchanged so it counts as covered", () => {
    const db = createDb();
    const root = createWorkspace();
    const longQuestion = (
      "Please describe your experience with " + "distributed systems ".repeat(25)
    ).trim();
    expect(longQuestion.length).toBeGreaterThan(400);
    writeFileSync(
      join(root, "reports", "005-summit-grid-2026-11-08.md"),
      [
        "# Report",
        "",
        "## Application Answers",
        "",
        "**Date:** 2026-11-08",
        "**State:** submitted",
        "",
        "### Selections made",
        "",
        `1. **${longQuestion}:** Extensive`,
        "",
      ].join("\n"),
    );
    const harvested = buildAnswerBank(db, root).learned.find((g) => g.question === longQuestion);
    expect(harvested?.covered).toBe(false);
    expect(
      answerPostActionSchema.safeParse({
        action: "save",
        question: harvested?.question,
        answer: "Extensive",
      }).success,
    ).toBe(true);
    expect(
      applyAnswerAction(db, { action: "save", question: longQuestion, answer: "Extensive" }).ok,
    ).toBe(true);
    const after = buildAnswerBank(db, root);
    expect(after.learned.find((g) => g.question === longQuestion)?.covered).toBe(true);
    expect(after.saved[0]?.question).toBe(longQuestion);
  });

  it("keeps non-US work authorization, current or past pay, and license details off US standing defaults", () => {
    for (const q of [
      "Are you legally authorized to work in Canada?",
      "Are you legally authorized to work in the United Kingdom?",
      "Do you have the right to work in the UK?",
      "Are you eligible to work in the EU?",
      "Are you authorized to work in Australia?",
      "Are you legally authorized to work in Mexico?",
      "Are you authorized to work in Canada without sponsorship?",
      "Are you legally authorized to work in Taiwan?",
      "Are you legally authorized to work in Costa Rica?",
    ]) {
      expect(topicOf(q), q).toBeNull();
    }
    for (const q of [
      "Are you legally authorized to work in the United States?",
      "Are you legally authorized to work in the US?",
      "Are you legally authorized to work?",
      "Are you authorized to work without requiring sponsorship?",
      "Are you authorized to work in the US without an employer's sponsorship?",
      "Are you authorized to work in the US without an employer\u2019s sponsorship?",
      "Are you authorized to work for us without sponsorship?",
      "Are you legally authorized to work in the US or Canada?",
    ]) {
      expect(topicOf(q)?.id, q).toBe("work_auth");
    }

    for (const q of [
      "Current salary",
      "What is your current salary?",
      "Previous compensation",
      "What was your last salary?",
      "Salary history",
      "Starting Salary",
      "Ending Salary",
      "Salary at Leaving",
    ]) {
      expect(topicOf(q), q).toBeNull();
    }
    for (const q of [
      "Desired salary",
      "What is your expected salary?",
      "What are your salary expectations?",
      "What is your salary requirement?",
      "What is your current desired salary?",
      "What is your current salary expectation?",
    ]) {
      expect(topicOf(q)?.id, q).toBe("salary");
    }

    for (const q of [
      "Driver's license number",
      "Driver's License No.",
      "Driver's license #",
      "Was your driver's license ever suspended?",
      "Has your driver's license ever been revoked or restricted?",
      "Do you have any moving violations on your driver's license?",
      "Have you ever had a driver's license suspension or revocation? If yes, explain.",
      "Have you had any previous suspensions or revocations of your driver's license?",
    ]) {
      expect(topicOf(q), q).toBeNull();
    }
    for (const q of [
      "Do you have a valid driver's license?",
      "Do you have a valid driver's license and reliable transportation?",
    ]) {
      expect(topicOf(q)?.id, q).toBe("license");
    }
  });

  it("does not answer Canada work authorization, current salary, or license numbers from standing defaults", () => {
    const db = createDb();
    const root = createWorkspace();
    writeFileSync(
      join(root, "config", "profile.yml"),
      [
        "application_defaults:",
        "  screener_answers:",
        "    legally_authorized_to_work_in_us: true",
        "    has_valid_drivers_license: true",
        "  salary_answer:",
        "    anchor: '$115,000'",
      ].join("\n"),
    );

    const us = lookupAnswer(db, root, "Are you legally authorized to work in the US?");
    expect(us.found && us.answer).toBe("Yes");
    const desired = lookupAnswer(db, root, "What is your desired salary?");
    expect(desired.found && desired.answer).toBe("$115,000");
    const valid = lookupAnswer(db, root, "Do you have a valid driver's license?");
    expect(valid.found && valid.answer).toBe("Yes");

    for (const q of [
      "Are you legally authorized to work in Canada?",
      "Current salary",
      "Driver's license number",
      "Was your driver's license ever suspended?",
    ]) {
      expect(lookupAnswer(db, root, q).found, q).toBe(false);
    }

    // A saved current salary stays its own answer and never overrides the desired salary.
    expect(
      applyAnswerAction(db, { action: "save", question: "Current salary", answer: "$85,000" }).ok,
    ).toBe(true);
    const desiredAfter = lookupAnswer(db, root, "What is your desired salary?");
    expect(desiredAfter.found && desiredAfter.answer).toBe("$115,000");
    const current = lookupAnswer(db, root, "Current salary");
    expect(current.found && current.answer).toBe("$85,000");
  });

  it("keeps line breaks in a learned multi-line answer through approval", () => {
    const db = createDb();
    const root = createWorkspace();
    const multi = "Line one of the answer\nLine two of the answer";
    expect(
      applyAnswerAction(db, {
        action: "learn",
        question: "Describe a project you led.",
        answer: multi,
      }).ok,
    ).toBe(true);
    const review = buildAnswerBank(db, root).review[0];
    expect(review?.answer).toBe(multi);
    expect(applyAnswerAction(db, { action: "save", id: review?.id, answer: multi }).ok).toBe(true);
    expect(buildAnswerBank(db, root).saved[0]?.answer).toBe(multi);
  });
});
