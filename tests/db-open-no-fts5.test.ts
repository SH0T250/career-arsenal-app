import { describe, expect, it, vi } from "vitest";

// A stand-in for node:sqlite whose SQLite reports no FTS5, so openDatabase can be
// tested on a Node that has it. Everything else is the real module.
const opened = vi.hoisted(() => [] as { isOpen: boolean }[]);

vi.mock("../arsenal/src/db/sqlite.ts", async () => {
  const { createRequire } = await import("node:module");
  const real = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  class NoFts5Database extends real.DatabaseSync {
    constructor(location: string) {
      super(location);
      opened.push(this);
    }
    override prepare(sql: string): import("node:sqlite").StatementSync {
      if (sql.includes("sqlite_compileoption_used")) return super.prepare("SELECT 0 AS used");
      return super.prepare(sql);
    }
  }
  return { loadSqlite: () => ({ ...real, DatabaseSync: NoFts5Database }) };
});

const { openDatabase } = await import("../arsenal/src/db/database.ts");

describe("openDatabase on a Node whose SQLite has no FTS5", () => {
  it("fails with a plain message and closes the connection", () => {
    expect(() => openDatabase(":memory:")).toThrow(/no FTS5.*Node 22\.18/);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.isOpen).toBe(false);
  });
});
