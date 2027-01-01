import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { loadMigrations, migrate } from "../arsenal/src/db/migrate.ts";
import {
  readyCostCreateSchema,
  readyPacketCreateSchema,
  resolveCareerCosts,
  resolvePacketCover,
  safeHttpsUrl,
  safeReadyFileName,
  splitReplyDraft,
} from "../arsenal/src/ready/schema.ts";
import {
  approveAllReady,
  createReadyCost,
  createReadyPacket,
  deleteReadyCost,
  deleteReadyPacket,
  getApproveAllUndoState,
  getReadyPayload,
  ReadyStoreError,
  saveReadyDecision,
  undoApproveAll,
} from "../arsenal/src/ready/store.ts";

/** Saves a decision the way the UI does: bound to the packet currently on that row. */
function decide(
  db: Database,
  row: number,
  decision: "approve" | "skip" | "hold" | "clear",
  options: { dataRoot?: string; now?: () => Date } = {},
) {
  const payload = getReadyPayload(db, options);
  const card = [...payload.ready, ...payload.held].find((c) => c.row === row);
  return saveReadyDecision(
    db,
    {
      row,
      decision,
      packetId: card?.packetId ?? "missing",
      signature: card?.signature ?? "missing",
    },
    options,
  );
}

const dbs: Database[] = [];
const dirs: string[] = [];

function openMemDb(): Database {
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations());
  dbs.push(db);
  return db;
}

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-ready-test-"));
  mkdirSync(join(dir, "data"), { recursive: true });
  mkdirSync(join(dir, "output"), { recursive: true });
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dbs.length > 0) {
    const db = dbs.pop();
    if (db) closeDatabase(db);
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ready schema helpers", () => {
  it("accepts only bare PDF or DOCX file names with no path traversal", () => {
    expect(safeReadyFileName("northwind-resume.pdf")).toBe("northwind-resume.pdf");
    expect(safeReadyFileName("Cover Letter (v2).docx")).toBe("Cover Letter (v2).docx");
    expect(safeReadyFileName("../secret.pdf")).toBe("");
    expect(safeReadyFileName("sub/resume.pdf")).toBe("");
    expect(safeReadyFileName("C:\\resume.pdf")).toBe("");
    expect(safeReadyFileName("script.exe")).toBe("");
  });

  it("accepts only credential-free https URLs", () => {
    expect(safeHttpsUrl("https://jobs.example.com/apply")).toBe("https://jobs.example.com/apply");
    expect(safeHttpsUrl("http://jobs.example.com/apply")).toBe("");
    expect(safeHttpsUrl("javascript:alert(1)")).toBe("");
    expect(safeHttpsUrl("https://user:pass@example.com/apply")).toBe("");
  });

  it("treats unsafe cover names as missing and enforces the cover letter rule", () => {
    expect(resolvePacketCover("../evil.pdf", "Recruiter outreach")).toEqual({
      cover: "",
      coverNote: "Cover letter still needed. Recruiter-sourced roles get one too.",
      needsCover: true,
    });
  });

  it("never picks an undated Career Cost item as soonest renewal", () => {
    const summary = resolveCareerCosts([
      {
        id: "u1",
        source: "db",
        service: "Undated Tool",
        plan: "Basic",
        amount: 10,
        tax: 0,
        lastCharge: "",
        nextCharge: "",
        nextChargeKind: "estimate",
        nextAmount: 10,
        nextAmountKind: "estimate",
        cycle: "monthly",
        category: "tools",
        notes: "",
        sourceDate: "",
        soonest: false,
      },
    ]);
    expect(summary.soonest).toBeNull();
    expect(summary.items[0]?.soonest).toBe(false);
  });

  it("never inherits a stale decision when creating a new packet", () => {
    const db = openMemDb();
    // A leftover decision row saved for a packet that is gone (legacy or orphaned).
    db.prepare(
      "INSERT INTO main.ready_decisions (row_num, decision, decided_at, bulk_tag, packet_sig) VALUES (1, 'approve', '2026-12-01T00:00:00.000Z', '', 'old|sig')",
    ).run();
    const created = createReadyPacket(
      db,
      readyPacketCreateSchema.parse({ company: "Fresh Co", role: "Engineer" }),
    );
    expect(created.row).toBe(2);
    expect(created.decision).toBe("");
    const explicit = createReadyPacket(
      db,
      readyPacketCreateSchema.parse({ row: 1, company: "Explicit Co", role: "Analyst" }),
    );
    expect(explicit.decision).toBe("");
  });

  it("enforces the cover letter rule including recruiter-sourced roles", () => {
    expect(resolvePacketCover("northwind-cover.pdf", "")).toEqual({
      cover: "northwind-cover.pdf",
      coverNote: "",
      needsCover: false,
    });
    expect(resolvePacketCover("", "Sent via recruiter, not an application form")).toEqual({
      cover: "",
      coverNote: "Cover letter still needed. Recruiter-sourced roles get one too.",
      needsCover: true,
    });
    expect(resolvePacketCover("", "")).toEqual({
      cover: "",
      coverNote: "No cover letter for this one",
      needsCover: true,
    });
  });

  it("splits reply drafts into plain text and highlighted fill-in blanks", () => {
    const text =
      "Header metadata\n---\nHi team, I am available [TODO: add two times] for [FILL: role].";
    const split = splitReplyDraft(text);
    expect(split.blanks).toBe(2);
    expect(split.parts.filter((p) => p.blank).map((p) => p.text)).toEqual([
      "[TODO: add two times]",
      "[FILL: role]",
    ]);
  });

  it("computes Career Costs monthly totals, annual equivalents, and soonest renewal", () => {
    const summary = resolveCareerCosts(
      [
        {
          id: "c1",
          source: "db",
          service: "Board Pro",
          plan: "Monthly",
          amount: 29,
          tax: 1,
          lastCharge: "2026-11-20",
          nextCharge: "2026-12-20",
          nextChargeKind: "stated",
          nextAmount: 30,
          nextAmountKind: "stated",
          cycle: "monthly",
          category: "career",
          notes: "",
          sourceDate: "",
          soonest: false,
        },
        {
          id: "c2",
          source: "db",
          service: "Portfolio Host",
          plan: "Annual",
          amount: 120,
          tax: 0,
          lastCharge: "2026-01-10",
          nextCharge: "2027-01-10",
          nextChargeKind: "estimate",
          nextAmount: 120,
          nextAmountKind: "estimate",
          cycle: "annual",
          category: "tools",
          notes: "",
          sourceDate: "",
          soonest: false,
        },
      ],
      { today: "2026-12-10" },
    );
    expect(summary.monthlyTotal).toBe(30);
    expect(summary.annualMonthly).toBe(10);
    expect(summary.monthlyEquivalent).toBe(40);
    expect(summary.soonest?.service).toBe("Board Pro");
    expect(summary.items[0]?.soonest).toBe(true);
    expect(summary.items[1]?.soonest).toBe(false);
  });
});

describe("ready store: decisions, Approve All, Undo, and file fallback", () => {
  it("saves decisions, approves only undecided cards, and selectively undoes untouched cards", () => {
    const db = openMemDb();
    let tick = 0;
    const now = () => new Date(Date.UTC(2026, 11, 22, 12, 0, tick++));

    createReadyPacket(
      db,
      readyPacketCreateSchema.parse({
        row: 101,
        company: "Northwind Labs",
        role: "Platform Engineer",
        location: "Remote",
        pay: "$120k",
        fit: 4.5,
        applyUrl: "https://jobs.example.com/northwind",
        cover: "northwind-cover.pdf",
      }),
      { now },
    );
    createReadyPacket(
      db,
      readyPacketCreateSchema.parse({
        row: 102,
        company: "Paper Lantern Studio",
        role: "Product Analyst",
        location: "Remote",
        pay: "$105k",
        fit: 4.1,
        cover: "paper-lantern-cover.pdf",
      }),
      { now },
    );
    createReadyPacket(
      db,
      readyPacketCreateSchema.parse({
        row: 103,
        company: "Blue Heron Analytics",
        role: "Data Engineer",
        defaultDecision: "hold",
      }),
      { now },
    );

    // Hold card (103) is separated into held; 101 and 102 are ready & undecided
    const before = getReadyPayload(db, { now });
    expect(before.counts).toEqual({
      ready: 2,
      approved: 0,
      pending: 2,
      approvable: 2,
      incompletePending: 0,
      held: 1,
    });
    expect(before.undoState).toEqual({ canUndo: false, count: 0 });

    // Approve All approves only 101 and 102; 103 stays on hold
    const bulk = approveAllReady(db, { now });
    expect(bulk.ok).toBe(true);
    expect(bulk.approved).toEqual([101, 102]);
    expect(bulk.count).toBe(2);
    expect(bulk.canUndo).toBe(true);

    expect(getApproveAllUndoState(db)).toEqual({ canUndo: true, count: 2, batchId: bulk.batchId });

    // Manually change 101 to skip after Approve All
    decide(db, 101, "skip", { now });
    expect(getApproveAllUndoState(db)).toEqual({ canUndo: true, count: 1, batchId: bulk.batchId });

    // Undo restores 102 (untouched) and keeps 101 (manually changed)
    const undone = undoApproveAll(db);
    expect(undone).toEqual({ ok: true, restored: [102], kept: [101] });
    expect(getApproveAllUndoState(db)).toEqual({ canUndo: false, count: 0 });

    const after = getReadyPayload(db, { now });
    expect(after.ready.map((c) => [c.row, c.decision])).toEqual([[102, ""]]);
    expect(after.held.map((c) => [c.row, c.decision])).toEqual([
      [101, "skip"],
      [103, "hold"],
    ]);

    // Clearing a row with defaultDecision="hold" keeps it cleared (stored as "none")
    decide(db, 103, "clear", { now });
    const cleared = getReadyPayload(db, { now });
    expect(cleared.ready.map((c) => c.row)).toEqual([102, 103]);
  });

  it("reads optional file-backed queue and output files read-only without mutating files", () => {
    const db = openMemDb();
    const root = makeTempRoot();
    writeFileSync(join(root, "output", "northwind-resume.pdf"), "pdf-bytes");
    writeFileSync(
      join(root, "output", "reply-draft.md"),
      "meta\n---\nHello, confirming [TODO: start date].",
    );
    writeFileSync(
      join(root, "data", "ready-queue.json"),
      JSON.stringify({
        updated: "2026-12-22",
        title: "Ready to Send",
        packets: [
          {
            row: 201,
            company: "Northwind Labs",
            role: "Platform Engineer",
            resume: "northwind-resume.pdf",
            cover: "",
            noCoverNote: "Recruiter outreach",
            applyUrl: "https://jobs.example.com/201",
          },
        ],
        replyDraft: {
          title: "Recruiter reply",
          channel: "Email",
          threadUrl: "https://mail.example.com/thread/1",
          draft: "reply-draft.md",
          attachments: [{ label: "Resume", file: "northwind-resume.pdf" }],
        },
        rebuild: [{ row: 99, company: "Old Corp" }],
      }),
    );

    const payload = getReadyPayload(db, { dataRoot: root });
    expect(payload.ready).toHaveLength(1);
    expect(payload.ready[0]?.resume?.exists).toBe(true);
    expect(payload.ready[0]?.coverNote).toBe(
      "Cover letter still needed. Recruiter-sourced roles get one too.",
    );
    expect(payload.replyDraft?.notSent).toBe(true);
    expect(payload.replyDraft?.blanks).toBe(1);
    expect(payload.rebuild).toEqual([{ row: 99, company: "Old Corp" }]);
  });

  it("keeps auto row numbers monotonic after delete and scopes Approve All to reviewed rows", () => {
    const db = openMemDb();
    const p1 = createReadyPacket(
      db,
      readyPacketCreateSchema.parse({ company: "Alpha Co", role: "Engineer" }),
    );
    deleteReadyPacket(db, { row: p1.row, version: p1.version, packetId: p1.packetId });
    const p2 = createReadyPacket(
      db,
      readyPacketCreateSchema.parse({
        company: "Beta Co",
        role: "Engineer",
        cover: "beta-cover.pdf",
      }),
    );
    expect(p2.row).toBeGreaterThan(p1.row);

    const p3 = createReadyPacket(
      db,
      readyPacketCreateSchema.parse({
        company: "Gamma Co",
        role: "Analyst",
        cover: "gamma-cover.pdf",
      }),
    );
    const bulk = approveAllReady(db, { rows: [p2.row] });
    expect(bulk.approved).toEqual([p2.row]);
    const payload = getReadyPayload(db);
    expect(payload.ready.find((c) => c.row === p2.row)?.decision).toBe("approve");
    expect(payload.ready.find((c) => c.row === p3.row)?.decision).toBe("");
  });

  it("supports creating and deleting local packets and career costs with version checks", () => {
    const db = openMemDb();
    const pkt = createReadyPacket(
      db,
      readyPacketCreateSchema.parse({ company: "Kindling Robotics", role: "Support Engineer" }),
    );
    expect(() => deleteReadyPacket(db, { row: pkt.row, version: 99 })).toThrow(ReadyStoreError);
    expect(deleteReadyPacket(db, { row: pkt.row, version: pkt.version })).toEqual({
      deleted: true,
      row: pkt.row,
    });

    const cost = createReadyCost(
      db,
      readyCostCreateSchema.parse({
        service: "Job Board Plus",
        plan: "Starter",
        amount: 24,
        cycle: "monthly",
        nextCharge: "2026-12-28",
      }),
    );
    expect(getReadyPayload(db).careerCosts.monthlyTotal).toBe(24);
    expect(deleteReadyCost(db, { id: cost.id })).toEqual({ deleted: true, id: cost.id });
    expect(getReadyPayload(db).careerCosts.items).toEqual([]);
  });
  it("distinguishes approval batches saved at the same time and rejects a stale Undo", () => {
    const db = openMemDb();
    const now = () => new Date("2026-12-31T12:00:00.000Z");
    for (const row of [1, 2]) {
      createReadyPacket(
        db,
        readyPacketCreateSchema.parse({
          row,
          company: "Northwind Labs",
          role: "Platform Engineer",
          cover: "northwind-cover.pdf",
        }),
        { now },
      );
    }
    const first = approveAllReady(db, { rows: [1], now });
    const second = approveAllReady(db, { rows: [2], now });
    expect(first.at).toBe(second.at);
    expect(first.batchId).toEqual(expect.any(String));
    expect(second.batchId).toEqual(expect.any(String));
    expect(first.batchId).not.toBe(second.batchId);
    expect(getApproveAllUndoState(db)).toEqual({
      canUndo: true,
      count: 1,
      batchId: second.batchId,
    });

    expect(undoApproveAll(db, first.batchId)).toEqual({
      ok: false,
      error: "The approved packets changed in another tab. Nothing was undone.",
      restored: [],
      kept: [],
    });
    expect(getReadyPayload(db, { now }).counts.approved).toBe(2);
    expect(undoApproveAll(db, second.batchId)).toEqual({
      ok: true,
      restored: [2],
      kept: [],
    });

    // Batches saved by earlier versions remain undoable.
    decide(db, 1, "clear", { now });
    approveAllReady(db, { rows: [1], now });
    db.prepare("UPDATE main.ready_approve_all_undo SET changed_json = ? WHERE id = 1").run(
      JSON.stringify([{ row: 1, prev: null }]),
    );
    const legacy = getApproveAllUndoState(db);
    expect(legacy).toEqual({
      canUndo: true,
      count: 1,
      batchId: "legacy:2026-12-31T12:00:00.000Z",
    });
    expect(undoApproveAll(db, legacy.batchId)).toEqual({
      ok: true,
      restored: [1],
      kept: [],
    });
  });
});
