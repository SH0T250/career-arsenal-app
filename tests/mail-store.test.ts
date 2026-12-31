import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { loadMigrations, migrate } from "../arsenal/src/db/migrate.ts";
import {
  mailItemCreateSchema,
  mailItemTriageSchema,
  mailItemUpdateSchema,
  mailMetaUpdateSchema,
} from "../arsenal/src/mail/schema.ts";
import {
  MailStoreError,
  createMailItem,
  deleteMailItem,
  listEmailSweep,
  triageMailItem,
  updateMailItem,
  updateMailMeta,
} from "../arsenal/src/mail/store.ts";

const dbs: Database[] = [];

afterEach(() => {
  while (dbs.length > 0) {
    const db = dbs.pop();
    if (db) closeDatabase(db);
  }
});

function makeDb(): Database {
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations());
  dbs.push(db);
  return db;
}

const FIXED_NOW = () => new Date("2026-12-21T15:00:00.000Z");

describe("mail schema & store", () => {
  it("validates dates and kind-specific required fields", () => {
    expect(
      mailItemCreateSchema.safeParse({
        kind: "action",
        who: "Northwind Grid",
        title: "Send panel availability",
        eventDate: "2026-02-30",
      }).success,
    ).toBe(false);

    expect(
      mailItemCreateSchema.safeParse({
        kind: "confirmation",
        who: "jobs@example.com",
      }).success,
    ).toBe(false);

    const parsed = mailItemCreateSchema.parse({
      kind: "action",
      who: "  Northwind Grid  ",
      title: "Send panel availability",
      eventDate: "2026-12-22",
      appNum: "2",
    });
    expect(parsed.who).toBe("Northwind Grid");
    expect(parsed.appNum).toBe(2);
  });

  it("creates, updates, triages, and deletes items with optimistic concurrency", () => {
    const db = makeDb();

    const created = createMailItem(
      db,
      mailItemCreateSchema.parse({
        kind: "action",
        who: "Northwind Grid",
        title: "Reply to hiring manager",
        eventDate: "2026-12-20",
        detail: "Confirm Tuesday morning slot.",
      }),
      { now: FIXED_NOW },
    );
    expect(created.version).toBe(1);
    expect(created.done).toBe(false);

    const triaged = triageMailItem(
      db,
      mailItemTriageSchema.parse({
        id: created.id,
        expectedVersion: 1,
        done: true,
      }),
      { now: FIXED_NOW },
    );
    expect(triaged.version).toBe(2);
    expect(triaged.done).toBe(true);
    expect(triaged.detail).toBe("Confirm Tuesday morning slot.");

    // Mismatched kind triage throws 400
    expect(() =>
      triageMailItem(
        db,
        mailItemTriageSchema.parse({
          id: created.id,
          expectedVersion: 2,
          outreachState: "replied",
        }),
      ),
    ).toThrow(MailStoreError);

    // Stale version throws 409
    expect(() =>
      triageMailItem(
        db,
        mailItemTriageSchema.parse({ id: created.id, expectedVersion: 1, done: false }),
      ),
    ).toThrow(MailStoreError);

    const updated = updateMailItem(
      db,
      mailItemUpdateSchema.parse({
        id: created.id,
        expectedVersion: 2,
        kind: "action",
        who: "Northwind Grid",
        title: "Reply with references",
        eventDate: "2026-12-23",
        done: false,
      }),
      { now: FIXED_NOW },
    );
    expect(updated.version).toBe(3);
    expect(updated.title).toBe("Reply with references");

    const deleted = deleteMailItem(db, { id: created.id, expectedVersion: 3 });
    expect(deleted.deletedId).toBe(created.id);

    expect(() => deleteMailItem(db, { id: created.id, expectedVersion: 3 })).toThrow(
      MailStoreError,
    );
  });

  it("rejects duplicate confirmation entries for the same application number", () => {
    const db = makeDb();
    createMailItem(
      db,
      mailItemCreateSchema.parse({
        kind: "confirmation",
        appNum: 5,
        confirmState: "ok",
        who: "noreply@example.com",
      }),
      { now: FIXED_NOW },
    );

    let caught: unknown;
    try {
      createMailItem(
        db,
        mailItemCreateSchema.parse({
          kind: "confirmation",
          appNum: 5,
          confirmState: "gap",
        }),
        { now: FIXED_NOW },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(MailStoreError);
    expect((caught as MailStoreError).status).toBe(409);
    expect((caught as MailStoreError).code).toBe("duplicate_confirmation");
  });

  it("updates sweep metadata and computes KPI summary across items and applications", () => {
    const db = makeDb();

    // Seed two tracked applications in SQLite
    db.prepare(
      `INSERT INTO main.applications (
        id, alias, num, line_no, date, company, via, role, location, url,
        score_text, score, status_raw, status_id, pdf_ready, report_numbers,
        report_file, report_link, report_target, report_text, notes,
        applied_date, applied_date_approx, duplicate_num, search_doc_id
      ) VALUES
        ('1', '1~a', 1, 1, '2026-12-18', 'Northwind Grid', 'Web', 'Platform Engineer', 'Remote', '', '4.5/5', 4.5, 'Applied', 'applied', 1, '', NULL, NULL, NULL, NULL, '', '2026-12-18', 0, 0, 'app:1'),
        ('2', '2~b', 2, 2, '2026-12-19', 'Redwood Field Tech', 'Web', 'Data Engineer', 'Remote', '', '4.2/5', 4.2, 'Interview', 'interview', 1, '', NULL, NULL, NULL, NULL, '', '2026-12-19', 0, 0, 'app:2'),
        ('3', '3~c', 3, 3, '2026-12-20', 'Harborline Logistics', 'Web', 'Analyst', 'Remote', '', '4.0/5', 4.0, 'Applied', 'applied', 0, '', NULL, NULL, NULL, NULL, '', '2026-12-20', 0, 0, 'app:3')`,
    ).run();

    createMailItem(
      db,
      mailItemCreateSchema.parse({
        kind: "action",
        who: "Northwind Grid",
        title: "Confirm slot",
        eventDate: "2026-12-19",
      }),
      { now: FIXED_NOW },
    );
    createMailItem(
      db,
      mailItemCreateSchema.parse({
        kind: "outreach",
        who: "Jordan Lee",
        firm: "Beacon Talent",
        role: "Platform Engineer",
        channel: "Email",
        outreachState: "awaiting_you",
      }),
      { now: FIXED_NOW },
    );
    createMailItem(
      db,
      mailItemCreateSchema.parse({
        kind: "confirmation",
        appNum: 1,
        confirmState: "ok",
        who: "jobs@example.com",
        eventDate: "2026-12-18",
      }),
      { now: FIXED_NOW },
    );
    createMailItem(
      db,
      mailItemCreateSchema.parse({
        kind: "confirmation",
        appNum: 2,
        confirmState: "gap",
        detail: "No confirmation email",
      }),
      { now: FIXED_NOW },
    );

    const meta = updateMailMeta(
      db,
      mailMetaUpdateSchema.parse({
        expectedVersion: 1,
        scannedAt: "2026-12-21",
        labels: { Action: 1, Replies: 0, Confirmations: 1 },
        notes: "Morning sweep",
      }),
      { now: FIXED_NOW },
    );
    expect(meta.version).toBe(2);
    expect(meta.scannedAt).toBe("2026-12-21");

    const list = listEmailSweep(db, { now: FIXED_NOW });
    expect(list.summary).toEqual({
      needsAction: 1,
      overdueAction: 1,
      doneAction: 0,
      repliesTotal: 0,
      recruitersWaiting: 1,
      recruitersTotal: 1,
      confirmedOk: 1,
      confirmedTotal: 3,
      confirmationGaps: 1,
      confirmationUnscanned: 1,
      gigTotal: 0,
    });
  });

  it("rejects mailbox labels over 20 entries or 60 character names instead of dropping them", () => {
    const labels = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => ["Label " + String(i), i]));
    expect(
      Object.keys(mailMetaUpdateSchema.parse({ expectedVersion: 1, labels: labels(20) }).labels),
    ).toHaveLength(20);
    const tooMany = mailMetaUpdateSchema.safeParse({ expectedVersion: 1, labels: labels(21) });
    expect(tooMany.success).toBe(false);
    expect(tooMany.error?.issues.map((issue) => issue.message)).toContain(
      "Use 20 mailbox labels or fewer (you entered 21).",
    );
    const tooLong = mailMetaUpdateSchema.safeParse({
      expectedVersion: 1,
      labels: { ["x".repeat(61)]: 1 },
    });
    expect(tooLong.success).toBe(false);
    expect(tooLong.error?.issues.map((issue) => issue.message)).toContain(
      "Mailbox label names must be 60 characters or fewer.",
    );
  });
});
