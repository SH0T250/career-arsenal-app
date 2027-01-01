import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase, openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { loadMigrations, migrate } from "../arsenal/src/db/migrate.ts";
import { readyPacketCreateSchema } from "../arsenal/src/ready/schema.ts";
import {
  approveAllReady,
  createReadyPacket,
  getReadyPayload,
  ReadyStoreError,
  saveReadyDecision,
} from "../arsenal/src/ready/store.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { createLiveHub, type LiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { rawRequest, writeHeaders } from "./http-client.ts";
import { publicDir, repoRoot } from "./shell-paths.ts";

const dbs: Database[] = [];
const dirs: string[] = [];
const servers: { server: RunningServer; liveHub: LiveHub }[] = [];

function openMemDb(): Database {
  const db = openDatabase(":memory:");
  migrate(db, loadMigrations());
  dbs.push(db);
  return db;
}

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-ready-regress-"));
  mkdirSync(join(dir, "data"), { recursive: true });
  mkdirSync(join(dir, "output"), { recursive: true });
  dirs.push(dir);
  return dir;
}

function writeQueue(root: string, packets: Record<string, unknown>[]): void {
  writeFileSync(join(root, "data", "ready-queue.json"), JSON.stringify({ packets }));
}

function cardOn(db: Database, row: number, dataRoot?: string) {
  const payload = getReadyPayload(db, dataRoot !== undefined ? { dataRoot } : {});
  const card = [...payload.ready, ...payload.held].find((c) => c.row === row);
  if (!card) throw new Error(`no card on row ${row}`);
  return card;
}

function decideCurrent(
  db: Database,
  row: number,
  decision: "approve" | "skip" | "hold" | "clear",
  dataRoot?: string,
) {
  const card = cardOn(db, row, dataRoot);
  return saveReadyDecision(
    db,
    { row, decision, packetId: card.packetId, signature: card.signature },
    dataRoot !== undefined ? { dataRoot } : {},
  );
}

async function startReadyServer(dataRoot: string) {
  const db = openMemDb();
  const liveHub = createLiveHub();
  const server = await startServer({
    port: 0,
    staticDir: publicDir,
    routes: appRoutes(repoRoot, { liveHub, ready: { db, dataRoot, liveHub } }),
  });
  servers.push({ server, liveHub });
  return { db, port: server.port };
}

afterEach(async () => {
  while (servers.length > 0) {
    const item = servers.pop();
    if (!item) continue;
    item.liveHub.close();
    await item.server.close();
  }
  while (dbs.length > 0) {
    const db = dbs.pop();
    if (db) closeDatabase(db);
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ready regressions: packet identity and row reservation", () => {
  it("rejects a stale tab decision after a file packet on the same row is replaced", () => {
    const db = openMemDb();
    const root = makeTempRoot();
    writeQueue(root, [
      {
        row: 1,
        company: "Northwind Labs",
        role: "Platform Engineer",
        applyUrl: "https://jobs.example.com/northwind/1",
      },
    ]);
    const reviewed = cardOn(db, 1, root);

    // The queue file is regenerated with a different packet on row 1 while a tab still shows the old one.
    writeQueue(root, [
      {
        row: 1,
        company: "Harbor Point Analytics",
        role: "Implementation Specialist",
        applyUrl: "https://jobs.example.com/harbor/9",
      },
    ]);

    expect(() =>
      saveReadyDecision(
        db,
        {
          row: 1,
          decision: "approve",
          packetId: reviewed.packetId,
          signature: reviewed.signature,
        },
        { dataRoot: root },
      ),
    ).toThrow(ReadyStoreError);
    try {
      saveReadyDecision(
        db,
        {
          row: 1,
          decision: "approve",
          packetId: reviewed.packetId,
          signature: reviewed.signature,
        },
        { dataRoot: root },
      );
    } catch (error) {
      expect(error).toMatchObject({ status: 409, code: "stale_packet" });
    }
    expect(cardOn(db, 1, root).decision).toBe("");
    expect(db.prepare("SELECT COUNT(*) AS n FROM main.ready_decisions").get()).toEqual({ n: 0 });
  });

  it("returns 404 and stores nothing when a decision targets a row with no packet", async () => {
    const root = makeTempRoot();
    writeQueue(root, [{ row: 5, company: "Northwind Labs", role: "Platform Engineer" }]);
    const { db, port } = await startReadyServer(root);

    const missing = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/decision",
      headers: writeHeaders(port),
      body: JSON.stringify({
        row: 6,
        decision: "approve",
        packetId: "file-6",
        signature: "whatever",
      }),
    });
    expect(missing.status).toBe(404);
    expect(db.prepare("SELECT COUNT(*) AS n FROM main.ready_decisions").get()).toEqual({ n: 0 });

    // Removing the file packet, then deciding from a stale tab, is also a 404.
    const shown = cardOn(db, 5, root);
    writeQueue(root, []);
    const removed = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/decision",
      headers: writeHeaders(port),
      body: JSON.stringify({
        row: 5,
        decision: "approve",
        packetId: shown.packetId,
        signature: shown.signature,
      }),
    });
    expect(removed.status).toBe(404);
    expect(db.prepare("SELECT COUNT(*) AS n FROM main.ready_decisions").get()).toEqual({ n: 0 });

    // A decision without the reviewed packet identity is rejected by validation.
    const unbound = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/decision",
      headers: writeHeaders(port),
      body: JSON.stringify({ row: 5, decision: "approve" }),
    });
    expect(unbound.status).toBe(400);
  });

  it("gives distinct postings with the same company and role distinct signatures", () => {
    const db = openMemDb();
    const root = makeTempRoot();
    writeQueue(root, [
      {
        row: 3,
        company: "Northwind Labs",
        role: "Platform Engineer",
        applyUrl: "https://jobs.example.com/northwind/req-100",
      },
    ]);
    const first = cardOn(db, 3, root);
    decideCurrent(db, 3, "approve", root);
    expect(cardOn(db, 3, root).decision).toBe("approve");

    // Same row, same company and role, different requisition.
    writeQueue(root, [
      {
        row: 3,
        company: "Northwind Labs",
        role: "Platform Engineer",
        applyUrl: "https://jobs.example.com/northwind/req-200",
      },
    ]);
    const second = cardOn(db, 3, root);
    expect(second.signature).not.toBe(first.signature);
    expect(second.decision).toBe("");

    // Same apply URL too, but a different posting id.
    writeQueue(root, [
      {
        row: 3,
        postingId: "A",
        company: "Northwind Labs",
        role: "Platform Engineer",
        applyUrl: "https://jobs.example.com/northwind/req-100",
      },
    ]);
    const third = cardOn(db, 3, root);
    expect(third.signature).not.toBe(first.signature);
    expect(third.decision).toBe("");
  });

  it("does not let a recreated database packet inherit a decision saved for the old packet", () => {
    const db = openMemDb();
    const a = createReadyPacket(
      db,
      readyPacketCreateSchema.parse({ row: 4, company: "Alpha Co", role: "Engineer" }),
    );
    decideCurrent(db, 4, "skip");
    db.prepare("DELETE FROM main.ready_packets WHERE row_num = 4").run();
    const b = createReadyPacket(
      db,
      readyPacketCreateSchema.parse({ row: 4, company: "Alpha Co", role: "Engineer" }),
    );
    expect(b.packetId).not.toBe(a.packetId);
    expect(b.signature).not.toBe(a.signature);
    expect(getReadyPayload(db).held).toEqual([]);
  });

  it("reserves undecided file-queue rows when allocating or choosing a new packet row", () => {
    const db = openMemDb();
    const root = makeTempRoot();
    writeQueue(root, [
      { row: 1, company: "Northwind Labs", role: "Platform Engineer" },
      { row: 2, company: "Paper Lantern Studio", role: "Product Analyst" },
    ]);
    const created = createReadyPacket(
      db,
      readyPacketCreateSchema.parse({ company: "Blue Heron Analytics", role: "Data Engineer" }),
      { dataRoot: root },
    );
    expect(created.row).toBe(3);
    const payload = getReadyPayload(db, { dataRoot: root });
    expect(payload.ready.map((c) => [c.row, c.company])).toEqual([
      [3, "Blue Heron Analytics"],
      [1, "Northwind Labs"],
      [2, "Paper Lantern Studio"],
    ]);

    expect(() =>
      createReadyPacket(
        db,
        readyPacketCreateSchema.parse({ row: 2, company: "Other Co", role: "Analyst" }),
        { dataRoot: root },
      ),
    ).toThrow(/file queue/);
    expect(cardOn(db, 2, root).company).toBe("Paper Lantern Studio");
  });
});

describe("ready regressions: Approve All skips incomplete packets", () => {
  it("raises the cover warning for a missing cover file and skips it in Approve All", () => {
    const db = openMemDb();
    const root = makeTempRoot();
    writeFileSync(join(root, "output", "northwind-cover.pdf"), "%PDF-1.4 demo");
    writeQueue(root, [
      {
        row: 1,
        company: "Northwind Labs",
        role: "Platform Engineer",
        cover: "northwind-cover.pdf",
      },
      {
        row: 2,
        company: "Paper Lantern Studio",
        role: "Product Analyst",
        cover: "paper-lantern-cover.pdf",
      },
      { row: 3, company: "Blue Heron Analytics", role: "Data Engineer" },
      {
        row: 4,
        company: "Cedar Ridge Systems",
        role: "Solutions Analyst",
        cover: "cedar-cover.pdf",
      },
    ]);
    writeFileSync(join(root, "output", "cedar-cover.pdf"), "%PDF-1.4 demo");

    const before = getReadyPayload(db, { dataRoot: root });
    const missing = before.ready.find((c) => c.row === 2);
    expect(missing?.cover?.exists).toBe(false);
    expect(missing?.needsCover).toBe(true);
    expect(missing?.coverNote).toBe("Cover letter file missing. Cover letter still needed.");
    expect(before.ready.find((c) => c.row === 1)?.needsCover).toBe(false);
    expect(before.counts).toMatchObject({ pending: 4, approvable: 2, incompletePending: 2 });

    const bulk = approveAllReady(db, { dataRoot: root });
    expect(bulk.approved).toEqual([1, 4]);
    expect(bulk.count).toBe(2);
    expect(bulk.skipped).toEqual([2, 3]);
    expect(bulk.skippedCount).toBe(2);
    expect(bulk.canUndo).toBe(true);

    const after = getReadyPayload(db, { dataRoot: root });
    expect(after.ready.map((c) => [c.row, c.decision])).toEqual([
      [1, "approve"],
      [2, ""],
      [3, ""],
      [4, "approve"],
    ]);
    expect(after.undoState).toEqual({ canUndo: true, count: 2, batchId: expect.any(String) });
  });

  it("reports skipped packets over HTTP and handles more than 200 reviewed rows", async () => {
    const root = makeTempRoot();
    const { db, port } = await startReadyServer(root);
    writeFileSync(join(root, "output", "demo-cover.pdf"), "%PDF-1.4 demo");
    const rows: number[] = [];
    for (let i = 1; i <= 205; i++) {
      const pkt = createReadyPacket(
        db,
        readyPacketCreateSchema.parse({
          company: `Demo Company ${i}`,
          role: "Analyst",
          cover: "demo-cover.pdf",
        }),
      );
      rows.push(pkt.row);
    }
    const incomplete = createReadyPacket(
      db,
      readyPacketCreateSchema.parse({ company: "Paper Lantern Studio", role: "Product Analyst" }),
    );
    rows.push(incomplete.row);

    const res = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/approve-all",
      headers: writeHeaders(port),
      body: JSON.stringify({ rows }),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      ok: true,
      count: 205,
      skipped: [incomplete.row],
      skippedCount: 1,
      canUndo: true,
    });
    expect(cardOn(db, incomplete.row, root).decision).toBe("");
  });
});

describe("ready regressions: review follow-up", () => {
  it("accepts decisions for file packets with very long apply links", async () => {
    const root = makeTempRoot();
    const longUrl = "https://jobs.example.com/apply?ref=" + "a".repeat(3000);
    writeQueue(root, [
      { row: 1, company: "Northwind Labs", role: "Platform Engineer", applyUrl: longUrl },
    ]);
    const { db, port } = await startReadyServer(root);
    const card = cardOn(db, 1, root);
    expect(card.signature).toMatch(/^[0-9a-f]{64}$/);
    const res = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/decision",
      headers: writeHeaders(port),
      body: JSON.stringify({
        row: 1,
        decision: "approve",
        packetId: card.packetId,
        signature: card.signature,
      }),
    });
    expect(res.status).toBe(200);
    expect(cardOn(db, 1, root).decision).toBe("approve");
  });

  it("keeps posting ids case-sensitive and whole", () => {
    const db = openMemDb();
    const root = makeTempRoot();
    const base = {
      row: 2,
      company: "Northwind Labs",
      role: "Platform Engineer",
      applyUrl: "https://jobs.example.com/northwind",
    };
    writeQueue(root, [{ ...base, postingId: "ReqA" }]);
    const upper = cardOn(db, 2, root).signature;
    writeQueue(root, [{ ...base, postingId: "Reqa" }]);
    const lower = cardOn(db, 2, root).signature;
    const prefix = "x".repeat(150);
    writeQueue(root, [{ ...base, postingId: prefix + "1" }]);
    const longA = cardOn(db, 2, root).signature;
    writeQueue(root, [{ ...base, postingId: prefix + "2" }]);
    const longB = cardOn(db, 2, root).signature;
    expect(upper).not.toBe(lower);
    expect(longA).not.toBe(longB);
  });

  it("treats a folder named like a cover letter as a missing file", () => {
    const db = openMemDb();
    const root = makeTempRoot();
    mkdirSync(join(root, "output", "folder-cover.pdf"));
    writeQueue(root, [
      { row: 1, company: "Northwind Labs", role: "Platform Engineer", cover: "folder-cover.pdf" },
    ]);
    const card = cardOn(db, 1, root);
    expect(card.cover?.exists).toBe(false);
    expect(card.needsCover).toBe(true);
    expect(approveAllReady(db, { dataRoot: root }).count).toBe(0);
  });

  it("never bulk approves a packet that became approvable or was replaced after confirming", async () => {
    const root = makeTempRoot();
    writeFileSync(join(root, "output", "northwind-cover.pdf"), "%PDF-1.4 demo");
    writeQueue(root, [
      {
        row: 1,
        company: "Northwind Labs",
        role: "Platform Engineer",
        cover: "northwind-cover.pdf",
      },
      {
        row: 2,
        company: "Paper Lantern Studio",
        role: "Product Analyst",
        cover: "paper-lantern-cover.pdf",
      },
      {
        row: 3,
        company: "Cedar Ridge Systems",
        role: "Solutions Analyst",
        cover: "northwind-cover.pdf",
      },
    ]);
    const { db, port } = await startReadyServer(root);
    const before = getReadyPayload(db, { dataRoot: root });
    const reviewed = before.ready.map((x) => ({ row: x.row, signature: x.signature }));
    const eligible = before.ready.filter((x) => !x.needsCover).map((x) => x.row);
    expect(eligible).toEqual([1, 3]);

    // Between the two clicks: row 2's cover file appears, and row 3 is replaced by another posting.
    writeFileSync(join(root, "output", "paper-lantern-cover.pdf"), "%PDF-1.4 demo");
    writeQueue(root, [
      {
        row: 1,
        company: "Northwind Labs",
        role: "Platform Engineer",
        cover: "northwind-cover.pdf",
      },
      {
        row: 2,
        company: "Paper Lantern Studio",
        role: "Product Analyst",
        cover: "paper-lantern-cover.pdf",
      },
      {
        row: 3,
        company: "Cedar Ridge Systems",
        role: "Solutions Analyst",
        applyUrl: "https://jobs.example.com/cedar/new-req",
        cover: "northwind-cover.pdf",
      },
    ]);

    const res = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/approve-all",
      headers: writeHeaders(port),
      body: JSON.stringify({ packets: reviewed, eligible }),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, approved: [1], count: 1 });
    const after = getReadyPayload(db, { dataRoot: root });
    expect(after.ready.map((x) => [x.row, x.decision])).toEqual([
      [1, "approve"],
      [2, ""],
      [3, ""],
    ]);
  });
});

describe("ready regressions: large Approve All requests from the page", () => {
  it("approves more than 200 packets sent in the page format with signatures", async () => {
    const root = makeTempRoot();
    writeFileSync(join(root, "output", "demo-cover.pdf"), "%PDF-1.4 demo");
    const { db, port } = await startReadyServer(root);
    for (let i = 1; i <= 250; i++) {
      createReadyPacket(
        db,
        readyPacketCreateSchema.parse({
          company: "Demo Company " + i,
          role: "Analyst",
          cover: "demo-cover.pdf",
        }),
      );
    }
    const payload = getReadyPayload(db, { dataRoot: root });
    const packets = payload.ready.map((c) => ({ row: c.row, signature: c.signature }));
    const eligible = payload.ready.map((c) => c.row);
    const body = JSON.stringify({ packets, eligible });
    expect(Buffer.byteLength(body)).toBeGreaterThan(16_384);

    const res = await rawRequest(port, {
      method: "POST",
      path: "/api/ready/approve-all",
      headers: writeHeaders(port),
      body,
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, count: 250, skippedCount: 0 });
  });

  it("keeps cover file names case-sensitive in signatures and falls back past an empty posting id", () => {
    const db = openMemDb();
    const root = makeTempRoot();
    const base = { row: 1, company: "Northwind Labs", role: "Platform Engineer" };
    writeQueue(root, [{ ...base, cover: "Cover.pdf" }]);
    const upper = cardOn(db, 1, root).signature;
    writeQueue(root, [{ ...base, cover: "cover.pdf" }]);
    const lower = cardOn(db, 1, root).signature;
    expect(upper).not.toBe(lower);

    writeQueue(root, [{ ...base, postingId: "", jobId: "J1" }]);
    const j1 = cardOn(db, 1, root).signature;
    writeQueue(root, [{ ...base, postingId: "", jobId: "J2" }]);
    const j2 = cardOn(db, 1, root).signature;
    expect(j1).not.toBe(j2);
  });
});
