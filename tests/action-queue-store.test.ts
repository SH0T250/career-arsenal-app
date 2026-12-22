import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { loadMigrations, migrate } from "../arsenal/src/db/migrate.ts";
import { actionQueueCreateSchema, sanitizeActionLink } from "../arsenal/src/action-queue/schema.ts";
import {
  ActionQueueStoreError,
  createActionQueueItem,
  deleteActionQueueItem,
  listActionQueue,
  resolveActionQueue,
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

const NOW = Date.parse("2026-12-08T12:00:00Z");

describe("resolveActionQueue (JSON contract parity)", () => {
  const item = (overrides: Record<string, unknown> = {}) => ({
    id: "i1",
    title: "Approve key",
    detail: "Needed for local connector.",
    added: "2026-12-07",
    by: "Ops",
    status: "open",
    ...overrides,
  });

  it("filters closed items, preserves dashboard-checked done items, and carries updated date", () => {
    const resolved = resolveActionQueue(
      {
        updated: "2026-12-07",
        items: [
          item({ id: "open-1", title: "Open one" }),
          item({ id: "closed-ext", title: "Closed externally", status: "done" }),
          item({
            id: "done-dash",
            title: "Checked off in app",
            status: "done",
            checked_by: "dashboard",
            done_at: "2026-12-07T15:00:00Z",
          }),
        ],
      },
      { now: NOW },
    );

    expect(resolved.updated).toBe("2026-12-07");
    expect(resolved.items.map((x) => x.id)).toEqual(["open-1"]);
    expect(resolved.done.map((x) => x.id)).toEqual(["done-dash"]);
  });

  it("only allows in-page hashes or https links", () => {
    const links = [
      "#mail",
      "https://example.com/x",
      "javascript:alert(1)",
      "http://example.com",
      "//evil.example",
      "#a b",
    ];
    const out = resolveActionQueue(
      { items: links.map((link, idx) => item({ id: `l${idx}`, link })) },
      { now: NOW },
    ).items.map((i) => i.link);
    expect(out).toEqual(["#mail", "https://example.com/x", "", "", "", ""]);
    expect(sanitizeActionLink("data:text/html,hi")).toBe("");
  });

  it("auto-closes mail-sweep items when the sweep is <= 3 days old and appends date when stale", () => {
    const raw = { items: [item({ id: "mail", auto: "mail-sweep", detail: "Sweep inbox." })] };
    const stale = resolveActionQueue(raw, { now: NOW, mailScannedAt: "2026-11-17" });
    expect(stale.items).toHaveLength(1);
    expect(stale.items[0]?.detail).toMatch(/Last run 2026-11-17\./);

    const fresh = resolveActionQueue(raw, { now: NOW, mailScannedAt: "2026-12-06" });
    expect(fresh.items).toHaveLength(0);
    expect(fresh.counts.autoHidden).toBe(1);

    const neverSwept = resolveActionQueue(raw, { now: NOW });
    expect(neverSwept.items).toHaveLength(1);
  });

  it("auto-closes source-health items once no board is failing", () => {
    const raw = { items: [item({ id: "src", auto: "source-health" })] };
    const failing = resolveActionQueue(raw, {
      now: NOW,
      sourceHealth: {
        boards: [
          { name: "Board A", state: "failing" },
          { name: "Board B", state: "ok" },
        ],
      },
    });
    expect(failing.items).toHaveLength(1);

    const healthy = resolveActionQueue(raw, {
      now: NOW,
      sourceHealth: { boards: [{ name: "Board A", state: "ok" }] },
    });
    expect(healthy.items).toHaveLength(0);

    const unknown = resolveActionQueue(raw, { now: NOW, sourceHealth: null });
    expect(unknown.items).toHaveLength(1);
  });

  it("handles missing/broken input safely and caps open items at 20", () => {
    expect(resolveActionQueue(null, { now: NOW }).items).toEqual([]);
    expect(resolveActionQueue({ items: "nope" }, { now: NOW }).items).toEqual([]);
    const many = Array.from({ length: 50 }, (_, n) => item({ id: `i${n}`, title: `T${n}` }));
    expect(resolveActionQueue({ items: many }, { now: NOW }).items).toHaveLength(20);
  });
});

describe("SQLite action queue store", () => {
  it("creates, updates, checks off, restores, and deletes with optimistic concurrency", () => {
    const db = memoryDb();
    const fixedNow = () => new Date("2026-12-18T14:00:00.000Z");

    const created = createActionQueueItem(
      db,
      actionQueueCreateSchema.parse({
        title: "Confirm portfolio link",
        detail: "Verify demo URL before sharing.",
        by: "Ops",
        link: "#profile",
      }),
      { now: fixedNow },
    );
    expect(created.version).toBe(1);
    expect(created.added).toBe("2026-12-18");

    const updated = updateActionQueueItem(
      db,
      {
        id: created.id,
        version: 1,
        title: "Confirm portfolio link (updated)",
        detail: "Verify demo URL and bio.",
        addedDate: "2026-12-18",
        by: "Ops",
        link: "#profile",
        autoRule: "",
      },
      { now: fixedNow },
    );
    expect(updated.version).toBe(2);

    // Stale version fails with 409
    expect(() =>
      updateActionQueueItem(db, {
        id: created.id,
        version: 1,
        title: "Stale",
        detail: "",
        addedDate: "",
        by: "",
        link: "",
        autoRule: "",
      }),
    ).toThrow(ActionQueueStoreError);

    // Check off moves to done (never deletes)
    const checked = setActionQueueItemDone(
      db,
      { id: created.id, done: true, version: 2 },
      { now: fixedNow },
    );
    expect(checked.done).toBe(true);
    expect(checked.version).toBe(3);

    let list = listActionQueue(db, { now: fixedNow });
    expect(list.items).toHaveLength(0);
    expect(list.done).toHaveLength(1);
    expect(list.done[0]?.title).toBe("Confirm portfolio link (updated)");

    // Restore brings it back to open
    const restored = setActionQueueItemDone(
      db,
      { id: created.id, done: false, version: 3 },
      { now: fixedNow },
    );
    expect(restored.done).toBe(false);
    expect(restored.version).toBe(4);

    list = listActionQueue(db, { now: fixedNow });
    expect(list.items).toHaveLength(1);
    expect(list.done).toHaveLength(0);

    // Delete with current version succeeds
    const deleted = deleteActionQueueItem(db, { id: created.id, version: 4 });
    expect(deleted.id).toBe(created.id);
    expect(listActionQueue(db, { now: fixedNow }).items).toHaveLength(0);
  });

  it("refuses to restore an item closed externally (not checked_by dashboard)", () => {
    const db = memoryDb();
    db.prepare(
      `INSERT INTO action_queue_items (
        id, version, title, detail, added_date, by_label, link, auto_rule,
        status, prev_status, done_at, checked_by, created_at, updated_at
      ) VALUES ('ext-1', 1, 'Closed by agent', '', '2026-12-18', 'Agent', '', '', 'done', 'open', '2026-12-18T12:00:00Z', 'agent', '2026-12-18T10:00:00Z', '2026-12-18T12:00:00Z')`,
    ).run();

    expect(() => setActionQueueItemDone(db, { id: "ext-1", done: false })).toThrow(
      /closed externally/i,
    );
  });

  it("integrates mail-sweep auto-close with email_sweep_meta.scanned_at", () => {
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

    // Old sweep (10 days ago) -> visible with Last run date appended
    updateMailMeta(
      db,
      mailMetaUpdateSchema.parse({
        expectedVersion: 1,
        scannedAt: "2026-12-08T09:00:00.000Z",
        labels: {},
        notes: "",
      }),
      { now: fixedNow },
    );
    const staleList = listActionQueue(db, { now: fixedNow });
    expect(staleList.items).toHaveLength(1);
    expect(staleList.items[0]?.detail).toContain("Last run 2026-12-08.");

    // Fresh sweep (1 day ago) -> auto-closed!
    updateMailMeta(
      db,
      mailMetaUpdateSchema.parse({
        expectedVersion: 2,
        scannedAt: "2026-12-17T09:00:00.000Z",
        labels: {},
        notes: "",
      }),
      { now: fixedNow },
    );
    const freshList = listActionQueue(db, { now: fixedNow });
    expect(freshList.items).toHaveLength(0);
    expect(freshList.counts.autoHidden).toBe(1);
  });
});
