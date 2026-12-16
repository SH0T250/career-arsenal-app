import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  BUSY_TIMEOUT_MS,
  closeDatabase,
  databasePath,
  openDatabase,
} from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import { search, upsertDocument } from "../arsenal/src/db/search.ts";
import { findRepoRoot } from "../arsenal/src/paths.ts";

const root = findRepoRoot(fileURLToPath(new URL(".", import.meta.url)));
const made: string[] = [];
afterAll(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-db-"));
  made.push(dir);
  return dir;
}

describe("databasePath", () => {
  it("puts the file in .arsenal inside a data root outside the engine", () => {
    const repo = resolve("/x/repo");
    const engineDir = join(repo, "engine");
    expect(databasePath({ dataRoot: join(repo, "demo"), engineDir })).toBe(
      join(repo, "demo", ".arsenal", "arsenal.db"),
    );
    expect(databasePath({ dataRoot: resolve("/elsewhere/data"), engineDir })).toBe(
      join(resolve("/elsewhere/data"), ".arsenal", "arsenal.db"),
    );
  });

  it("never writes inside engine/, using the repository root instead", () => {
    const repo = resolve("/x/repo");
    const engineDir = join(repo, "engine");
    const expected = join(repo, ".arsenal", "arsenal.db");
    expect(databasePath({ dataRoot: engineDir, engineDir })).toBe(expected);
    expect(databasePath({ dataRoot: join(engineDir, "data"), engineDir })).toBe(expected);
    // A sibling whose name only starts with "engine" is not inside it.
    expect(databasePath({ dataRoot: join(repo, "engine-data"), engineDir })).toBe(
      join(repo, "engine-data", ".arsenal", "arsenal.db"),
    );
  });

  it("is ignored by git in every place it can land, demo/ included", () => {
    for (const path of [
      ".arsenal/arsenal.db",
      ".arsenal/arsenal.db-wal",
      ".arsenal/arsenal.db-shm",
      "demo/.arsenal/arsenal.db",
      "demo/.arsenal/arsenal.db-wal",
      "engine/.arsenal/arsenal.db",
    ]) {
      const result = spawnSync("git", ["check-ignore", "-q", "--no-index", path], { cwd: root });
      expect(result.status, path).toBe(0);
    }
  });
});

describe("openDatabase", () => {
  it("refuses a relative path", () => {
    expect(() => openDatabase("relative/arsenal.db")).toThrow(/absolute path/);
  });

  it("opens an in-memory database with foreign keys and a busy timeout", () => {
    const db = openDatabase(":memory:");
    try {
      expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
      expect(db.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(BUSY_TIMEOUT_MS);
    } finally {
      closeDatabase(db);
    }
  });

  it("enforces foreign keys", () => {
    const db = openDatabase(":memory:");
    try {
      db.exec(
        "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p INTEGER REFERENCES p(id));",
      );
      expect(() => db.exec("INSERT INTO c VALUES (42);")).toThrow(/FOREIGN KEY/);
    } finally {
      closeDatabase(db);
    }
  });

  it("creates the file and its folder, in WAL mode, and keeps data across reopen", () => {
    const dir = tempDir();
    const file = join(dir, "data", ".arsenal", "arsenal.db");
    const db = openDatabase(file);
    expect(existsSync(file)).toBe(true);
    expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    expect(migrate(db).applied.length).toBeGreaterThan(0);
    upsertDocument(db, { docType: "note", docId: "n1", title: "Kept", body: "survives a restart" });
    closeDatabase(db);
    closeDatabase(db);
    expect(db.isOpen).toBe(false);

    const again = openDatabase(file);
    try {
      expect(migrate(again)).toEqual({ applied: [] });
      expect(search(again, { text: "restart" }).map((r) => r.docId)).toEqual(["n1"]);
    } finally {
      closeDatabase(again);
    }
  });

  it("fails with an error when the path cannot be opened", () => {
    const dir = tempDir();
    // A folder where the file should be: SQLite cannot open it.
    const file = join(dir, "arsenal.db");
    mkdirSync(file);
    expect(() => openDatabase(file)).toThrow();
  });
});

describe("loading node:sqlite", () => {
  it("prints no SQLite experimental warning and leaves other warnings alone", () => {
    const script = [
      'const { openDatabase, closeDatabase } = await import("./arsenal/src/db/database.ts");',
      'closeDatabase(openDatabase(":memory:"));',
      'process.emitWarning("still here", "ExperimentalWarning");',
    ].join("\n");
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stderr).not.toMatch(/SQLite is an experimental feature/);
    expect(result.stderr).toMatch(/still here/);
  });
});
