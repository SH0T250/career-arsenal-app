import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { loadMigrations, migrate } from "../arsenal/src/db/migrate.ts";
import {
  actionQueueCreateSchema,
  actionQueueUpdateSchema,
  sanitizeActionLink,
} from "../arsenal/src/action-queue/schema.ts";
import {
  ActionQueueStoreError,
  createActionQueueItem,
  deleteActionQueueItem,
  listActionQueue,
  setActionQueueItemDone,
  updateActionQueueItem,
} from "../arsenal/src/action-queue/store.ts";
import { mailMetaUpdateSchema } from "../arsenal/src/mail/schema.ts";
import { updateMailMeta } from "../arsenal/src/mail/store.ts";

const openDbs: Database[] = [];

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    if (db) closeDatabase(db);
  }
});

function memoryDb(): Database {
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations());
  openDbs.push(db);
  return db;
}

describe("sanitizeActionLink", () => {
  it("allows hashes and credential-free https URLs and rejects unsafe or credentialed links", () => {
    expect(sanitizeActionLink("#mail")).toBe("#mail");
    expect(sanitizeActionLink("https://EXAMPLE.COM/setup")).toBe("https://example.com/setup");
    expect(sanitizeActionLink("https://user:pass@example.com/x")).toBe("");
    expect(sanitizeActionLink("https://user@example.com/x")).toBe("");
    expect(sanitizeActionLink("javascript:alert(1)")).toBe("");
    expect(sanitizeActionLink("http://example.com")).toBe("");
    expect(sanitizeActionLink("data:text/html,hi")).toBe("");
    expect(sanitizeActionLink("//evil.example")).toBe("");
    expect(sanitizeActionLink("#a b")).toBe("");
  });
});

describe("SQLite action queue store", () => {
  it("creates, partially updates, checks off, preserves done_at, restores, and deletes with optimistic concurrency", () => {
    const db = memoryDb();
    const t1 = () => new Date("2026-12-18T14:00:00.000Z");
    const t2 = () => new Date("2026-12-18T16:00:00.000Z");

    const created = createActionQueueItem(
      db,
      actionQueueCreateSchema.parse({
        title: "Confirm portfolio link",
        detail: "Verify demo URL before sharing.",
        by: "Ops",
        link: "#profile",
      }),
      { now: t1 },
    );
    expect(created.version).toBe(1);
    expect(created.added).toBe("2026-12-18");

    // Partial PATCH preserves omitted detail, by, link, and autoRule
    const updated = updateActionQueueItem(
      db,
      actionQueueUpdateSchema.parse({
        id: created.id,
        version: 1,
        title: "Confirm portfolio link (updated)",
      }),
      { now: t1 },
    );
    expect(updated.version).toBe(2);
    expect(updated.title).toBe("Confirm portfolio link (updated)");
    expect(updated.detail).toBe("Verify demo URL before sharing.");
    expect(updated.by).toBe("Ops");
    expect(updated.link).toBe("#profile");

    // Stale version fails with 409
    expect(() =>
      updateActionQueueItem(
        db,
        actionQueueUpdateSchema.parse({
          id: created.id,
          version: 1,
          title: "Stale",
        }),
      ),
    ).toThrow(ActionQueueStoreError);

    // Check off moves to done (never deletes)
    const checked = setActionQueueItemDone(
      db,
      { id: created.id, done: true, version: 2 },
      { now: t1 },
    );
    expect(checked.done).toBe(true);
    expect(checked.version).toBe(3);

    let list = listActionQueue(db, { now: t1 });
    expect(list.items).toHaveLength(0);
    expect(list.done).toHaveLength(1);
    expect(list.done[0]?.doneAt).toBe("2026-12-18T14:00:00.000Z");

    // Re-checking off an already-done dashboard item preserves its original done_at
    const rechecked = setActionQueueItemDone(
      db,
      { id: created.id, done: true, version: 3 },
      { now: t2 },
    );
    expect(rechecked.version).toBe(4);
    expect(listActionQueue(db, { now: t2 }).done[0]?.doneAt).toBe("2026-12-18T14:00:00.000Z");

    // Restore brings it back to open
    const restored = setActionQueueItemDone(
      db,
      { id: created.id, done: false, version: 4 },
      { now: t2 },
    );
    expect(restored.done).toBe(false);
    expect(restored.version).toBe(5);

    list = listActionQueue(db, { now: t2 });
    expect(list.items).toHaveLength(1);
    expect(list.done).toHaveLength(0);

    // Delete with current version succeeds
    const deleted = deleteActionQueueItem(db, { id: created.id, version: 5 });
    expect(deleted.id).toBe(created.id);
    expect(listActionQueue(db, { now: t2 }).items).toHaveLength(0);
  });

  it("refuses to restore an item closed externally (not checked_by dashboard)", () => {
    const db = memoryDb();
    db.prepare(
      `INSERT INTO action_queue_items (
        id, version, title, detail, added_date, by_label, link, auto_rule,
        status, prev_status, done_at, checked_by, created_at, updated_at
      ) VALUES ('ext-1', 1, 'Closed by agent', '', '2026-12-18', 'Agent', '', '', 'done', 'open', '2026-12-18T12:00:00Z', 'agent', '2026-12-18T10:00:00Z', '2026-12-18T12:00:00Z')`,
    ).run();

    expect(() => setActionQueueItemDone(db, { id: "ext-1", done: false, version: 1 })).toThrow(
      /closed externally/i,
    );
    expect(() => setActionQueueItemDone(db, { id: "ext-1", done: true, version: 1 })).toThrow(
      expect.objectContaining({ status: 409, code: "already_closed" }),
    );
  });

  it("enforces a strict 0 to 72 hour mail-sweep auto-close window and never hides for future scans", () => {
    const db = memoryDb();
    const fixedNow = () => new Date("2026-12-18T12:00:00.000Z");

    createActionQueueItem(
      db,
      actionQueueCreateSchema.parse({
        title: "Run Email Sweep",
        detail: "Check for recruiter replies.",
        link: "#mail",
        autoRule: "mail-sweep",
      }),
      { now: fixedNow },
    );

    // Never swept -> visible
    expect(listActionQueue(db, { now: fixedNow }).items).toHaveLength(1);

    // 71 hours old -> hidden
    updateMailMeta(
      db,
      mailMetaUpdateSchema.parse({
        expectedVersion: 1,
        scannedAt: "2026-12-15T13:00:00.000Z",
        labels: {},
        notes: "",
      }),
      { now: fixedNow },
    );
    const freshList = listActionQueue(db, { now: fixedNow });
    expect(freshList.items).toHaveLength(0);
    expect(freshList.counts.autoHidden).toBe(1);

    // 73 hours old -> visible with Last run date appended
    updateMailMeta(
      db,
      mailMetaUpdateSchema.parse({
        expectedVersion: 2,
        scannedAt: "2026-12-15T11:00:00.000Z",
        labels: {},
        notes: "",
      }),
      { now: fixedNow },
    );
    const staleList = listActionQueue(db, { now: fixedNow });
    expect(staleList.items).toHaveLength(1);
    expect(staleList.items[0]?.detail).toContain("Last run 2026-12-15.");

    // Future scan timestamp -> never hides reminder
    updateMailMeta(
      db,
      mailMetaUpdateSchema.parse({
        expectedVersion: 3,
        scannedAt: "2026-12-19T12:00:00.000Z",
        labels: {},
        notes: "",
      }),
      { now: fixedNow },
    );
    const futureList = listActionQueue(db, { now: fixedNow });
    expect(futureList.items).toHaveLength(1);
  });

  it("caps open display at 20 items while reporting totalOpen and capped flag", () => {
    const db = memoryDb();
    const fixedNow = () => new Date("2026-12-18T12:00:00.000Z");

    for (let i = 0; i < 23; i += 1) {
      createActionQueueItem(db, actionQueueCreateSchema.parse({ title: `Item ${i + 1}` }), {
        now: fixedNow,
      });
    }

    const list = listActionQueue(db, { now: fixedNow });
    expect(list.items).toHaveLength(20);
    expect(list.counts.open).toBe(20);
    expect(list.counts.totalOpen).toBe(23);
    expect(list.counts.capped).toBe(true);
  });
});
