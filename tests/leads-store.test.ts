import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { loadMigrations, migrate } from "../arsenal/src/db/migrate.ts";
import {
  leadCreateSchema,
  leadRegionConfigSchema,
  leadTriageSchema,
  leadUpdateSchema,
} from "../arsenal/src/leads/schema.ts";
import {
  createLead,
  deleteLead,
  getRegionConfig,
  LeadStoreError,
  listLeads,
  triageLead,
  updateLead,
  updateRegionConfig,
} from "../arsenal/src/leads/store.ts";

const open: Database[] = [];
afterEach(() => {
  while (open.length > 0) {
    const db = open.pop();
    if (db) closeDatabase(db);
  }
});

function setupDb(): Database {
  const db = openDatabase(":memory:");
  open.push(db);
  migrate(db, loadMigrations());
  return db;
}

describe("leads schema and SQLite store", () => {
  it("validates strict schemas, calendar dates, and HTTPS-only links", () => {
    expect(
      leadCreateSchema.safeParse({
        company: "Northwind",
        role: "PM",
        unknownField: true,
      }).success,
    ).toBe(false);

    expect(
      leadCreateSchema.safeParse({
        company: "Northwind",
        role: "PM",
        url: "http://insecure.example/job",
      }).success,
    ).toBe(false);

    expect(
      leadCreateSchema.safeParse({
        company: "Northwind",
        role: "PM",
        url: "https://user:pass@example.com/job",
      }).success,
    ).toBe(false);

    expect(
      leadCreateSchema.safeParse({
        company: "Northwind",
        role: "PM",
        postedDate: "2026-02-30",
      }).success,
    ).toBe(false);

    const parsed = leadCreateSchema.parse({
      company: "  Northwind Grid  ",
      role: "Implementation Manager",
      kind: "posting",
      url: "https://northwind.example/jobs/42",
      postedDate: "2026-12-20",
      remoteOk: true,
    });
    expect(parsed.company).toBe("Northwind Grid");
    expect(parsed.url).toBe("https://northwind.example/jobs/42");
  });

  it("creates, lists, triages, updates, and deletes leads with optimistic concurrency", () => {
    const db = setupDb();
    const fixedNow = () => new Date("2026-12-21T16:00:00.000Z");

    const posting = createLead(
      db,
      leadCreateSchema.parse({
        kind: "posting",
        company: "Northwind Grid",
        role: "Program Manager",
        location: "Remote (US)",
        lane: "career_track",
        remoteOk: true,
      }),
      { now: fixedNow },
    );
    expect(posting.version).toBe(1);

    const message = createLead(
      db,
      leadCreateSchema.parse({
        kind: "linkedin_message",
        company: "Cascadia Ops",
        role: "Technical PM",
        senderName: "Jordan Lee",
        messagePreview: "Are you open to a quick chat?",
        unread: true,
        inmail: true,
      }),
      { now: fixedNow },
    );
    expect(message.unread).toBe(true);
    expect(message.inmail).toBe(true);

    const onsite = createLead(
      db,
      leadCreateSchema.parse({
        kind: "onsite",
        company: "Front Range Systems",
        role: "Operations Lead",
        location: "Denver, CO",
        region: "Colorado",
        source: "Company site",
      }),
      { now: fixedNow },
    );
    expect(onsite.remoteOk).toBe(false);

    const list1 = listLeads(db, { now: fixedNow });
    expect(list1.summary.totalActiveCount).toBe(3);
    expect(list1.summary.postingsCount).toBe(1);
    expect(list1.summary.unreadMessagesCount).toBe(1);
    expect(list1.summary.onsiteMatchingCount).toBe(1);

    // Quick triage bumps version and rejects stale version.
    const triaged = triageLead(
      db,
      leadTriageSchema.parse({ id: posting.id, expectedVersion: 1, status: "saved" }),
      { now: fixedNow },
    );
    expect(triaged.version).toBe(2);
    expect(triaged.status).toBe("saved");

    expect(() =>
      triageLead(
        db,
        leadTriageSchema.parse({ id: posting.id, expectedVersion: 1, status: "applied" }),
      ),
    ).toThrow(LeadStoreError);

    // Full update bumps version and enforces optimistic concurrency.
    const updated = updateLead(
      db,
      leadUpdateSchema.parse({
        id: posting.id,
        expectedVersion: 2,
        kind: "posting",
        company: "Northwind Grid",
        role: "Senior Program Manager",
        status: "reviewing",
        lane: "career_track",
        remoteOk: true,
      }),
      { now: fixedNow },
    );
    expect(updated.version).toBe(3);
    expect(updated.role).toBe("Senior Program Manager");

    expect(() => deleteLead(db, { id: posting.id, expectedVersion: 2 })).toThrow(LeadStoreError);

    const deleted = deleteLead(db, { id: posting.id, expectedVersion: 3 });
    expect(deleted.deletedId).toBe(posting.id);

    expect(() => deleteLead(db, { id: posting.id, expectedVersion: 3 })).toThrow(LeadStoreError);
  });

  it("persists configurable on-site region filter and updates onsiteMatchingCount", () => {
    const db = setupDb();
    expect(getRegionConfig(db).parsedTerms).toEqual([]);

    createLead(
      db,
      leadCreateSchema.parse({
        kind: "onsite",
        company: "Front Range",
        role: "Lead",
        location: "Denver, CO",
      }),
    );
    createLead(
      db,
      leadCreateSchema.parse({
        kind: "onsite",
        company: "Puget Sound",
        role: "Lead",
        location: "Seattle, WA",
      }),
    );

    expect(listLeads(db).summary.onsiteMatchingCount).toBe(2);

    const cfg = updateRegionConfig(
      db,
      leadRegionConfigSchema.parse({
        expectedVersion: 0,
        label: "Colorado",
        terms: "CO, Colorado, Denver",
      }),
    );
    expect(cfg.version).toBe(1);
    expect(cfg.label).toBe("Colorado");
    expect(cfg.parsedTerms).toEqual(["CO", "Colorado", "Denver"]);

    // Stale expectedVersion rejects with 409 conflict.
    expect(() =>
      updateRegionConfig(
        db,
        leadRegionConfigSchema.parse({ expectedVersion: 0, label: "Oregon", terms: "OR" }),
      ),
    ).toThrow(LeadStoreError);

    const listed = listLeads(db);
    expect(listed.summary.onsiteTotalCount).toBe(2);
    expect(listed.summary.onsiteMatchingCount).toBe(1);
    expect(listed.regionConfig.label).toBe("Colorado");
  });
});
