import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Simulate a filesystem that reports inode 0 for every file and folder.
const fsState = vi.hoisted(() => ({ failRename: false }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const zeroIno = <T>(st: T): T => {
    if (st && typeof st === "object" && "ino" in st) {
      (st as { ino: unknown }).ino = typeof (st as { ino: unknown }).ino === "bigint" ? 0n : 0;
    }
    return st;
  };
  return {
    ...actual,
    fstatSync: (...args: Parameters<typeof actual.fstatSync>) => zeroIno(actual.fstatSync(...args)),
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => zeroIno(actual.lstatSync(...args)),
    renameSync: (
      from: Parameters<typeof actual.renameSync>[0],
      to: Parameters<typeof actual.renameSync>[1],
    ) => {
      if (fsState.failRename) throw new Error("simulated rename failure");
      actual.renameSync(from, to);
    },
  };
});

const { openDatabase } = await import("../arsenal/src/db/database.ts");
import type { Database } from "../arsenal/src/db/database.ts";
const { migrate } = await import("../arsenal/src/db/migrate.ts");
const { CACHE_REL_PATH, createToolsStore } = await import("../arsenal/src/tools/store.ts");

const tempDirs: string[] = [];
const openDbs: Database[] = [];

function makeTempWorkspace(): { dataRoot: string; db: Database } {
  const dir = mkdtempSync(join(tmpdir(), "ca-tools-inode-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "data"), { recursive: true });
  mkdirSync(join(dir, "config"), { recursive: true });
  const db = openDatabase(":memory:");
  migrate(db);
  openDbs.push(db);
  return { dataRoot: dir, db };
}

const tempFiles = (dataRoot: string): string[] =>
  readdirSync(join(dataRoot, "data")).filter((name) => name.endsWith(".tmp"));

afterEach(() => {
  fsState.failRename = false;
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    if (db?.isOpen) db.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("tools cache writes on filesystems that report inode 0", () => {
  it("commits the cache file and leaves no temp file behind", async () => {
    const { dataRoot, db } = makeTempWorkspace();
    const store = createToolsStore({ dataRoot, repoRoot: process.cwd(), db });
    const result = await store.recheck("all");
    expect(result.running).toBe(false);
    const cachePath = join(dataRoot, CACHE_REL_PATH);
    expect(existsSync(cachePath)).toBe(true);
    expect(JSON.parse(readFileSync(cachePath, "utf8"))).toMatchObject({ version: 1 });
    expect(tempFiles(dataRoot)).toEqual([]);
  });

  it("removes its own temp file when the rename fails", async () => {
    const { dataRoot, db } = makeTempWorkspace();
    const store = createToolsStore({ dataRoot, repoRoot: process.cwd(), db });
    fsState.failRename = true;
    await expect(store.recheck("all")).rejects.toMatchObject({ code: "write_failed" });
    expect(existsSync(join(dataRoot, CACHE_REL_PATH))).toBe(false);
    expect(tempFiles(dataRoot)).toEqual([]);
  });
});
