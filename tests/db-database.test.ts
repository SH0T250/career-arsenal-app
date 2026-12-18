import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  assertFts5,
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

  it("treats a folder named like ..foo inside engine/ as inside, not as a step up", () => {
    const repo = resolve("/x/repo");
    const engineDir = join(repo, "engine");
    expect(databasePath({ dataRoot: join(engineDir, "..foo"), engineDir })).toBe(
      join(repo, ".arsenal", "arsenal.db"),
    );
    // A real step up is outside engine/, so the data root keeps its own database.
    expect(databasePath({ dataRoot: join(engineDir, "..", "demo"), engineDir })).toBe(
      join(repo, "demo", ".arsenal", "arsenal.db"),
    );
  });

  it("follows a link into engine/ and still keeps the file out of it", () => {
    const repo = tempDir();
    const engineDir = join(repo, "engine");
    mkdirSync(join(engineDir, "data"), { recursive: true });
    // A junction on Windows needs no special rights; elsewhere this is a plain symlink.
    const link = join(repo, "link-to-data");
    symlinkSync(join(engineDir, "data"), link, "junction");
    const expected = join(repo, ".arsenal", "arsenal.db");
    expect(databasePath({ dataRoot: link, engineDir })).toBe(expected);
    expect(databasePath({ dataRoot: join(link, "not-yet-made"), engineDir })).toBe(expected);
    // And the other way round: engine/ reached through a link.
    const engineLink = join(repo, "engine-link");
    symlinkSync(engineDir, engineLink, "junction");
    expect(databasePath({ dataRoot: join(engineDir, "data"), engineDir: engineLink })).toBe(
      join(repo, ".arsenal", "arsenal.db"),
    );
  });

  it("refuses a database folder that is a link back into engine/", () => {
    const repo = tempDir();
    const engineDir = join(repo, "engine");
    const outside = join(repo, "data");
    mkdirSync(engineDir, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(engineDir, join(outside, ".arsenal"), "junction");
    expect(() => databasePath({ dataRoot: outside, engineDir })).toThrow(/inside .*engine/);
  });

  /** Makes a symlink, or skips the test where the system will not allow one. */
  function linkOrSkip(
    skip: () => void,
    target: string,
    path: string,
    type: "dir" | "file" = "file",
  ): void {
    try {
      // The type matters on Windows only, where a link to a missing target needs it spelled out.
      symlinkSync(target, path, type);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "EPERM" || code === "EACCES" || code === "UNKNOWN") skip();
      else throw error;
    }
  }

  it("follows a dangling link on the file itself into engine/", (ctx) => {
    const repo = tempDir();
    const engineDir = join(repo, "engine");
    const data = join(repo, "data");
    mkdirSync(engineDir, { recursive: true });
    mkdirSync(join(data, ".arsenal"), { recursive: true });
    // The link points at a file that does not exist yet; creating it would create it in engine/.
    linkOrSkip(
      () => ctx.skip(),
      join(engineDir, "arsenal.db"),
      join(data, ".arsenal", "arsenal.db"),
    );
    expect(() => databasePath({ dataRoot: data, engineDir })).toThrow(/inside .*engine/);
    // openDatabase asks again right before opening, and creates nothing in engine/.
    const file = join(data, ".arsenal", "arsenal.db");
    expect(() => openDatabase(file, { keepOutOf: engineDir })).toThrow(/inside .*engine/);
    expect(existsSync(join(engineDir, "arsenal.db"))).toBe(false);
  });

  it("follows a chain of links, and a dangling link to a folder", (ctx) => {
    const repo = tempDir();
    const engineDir = join(repo, "engine");
    const data = join(repo, "data");
    mkdirSync(engineDir, { recursive: true });
    mkdirSync(data, { recursive: true });
    const hop = join(repo, "hop");
    linkOrSkip(() => ctx.skip(), join(engineDir, "later"), hop, "dir");
    linkOrSkip(() => ctx.skip(), hop, join(data, ".arsenal"), "dir");
    expect(() => databasePath({ dataRoot: data, engineDir })).toThrow(/inside .*engine/);
    // Opening must refuse before it creates the missing folder inside engine/.
    const file = join(data, ".arsenal", "arsenal.db");
    expect(() => openDatabase(file, { keepOutOf: engineDir })).toThrow(/inside .*engine/);
    expect(existsSync(join(engineDir, "later"))).toBe(false);
  });

  it("refuses to guess about a link target that goes through ..", (ctx) => {
    const repo = tempDir();
    const engineDir = join(repo, "engine");
    const data = join(repo, "data");
    mkdirSync(join(engineDir, "inner"), { recursive: true });
    mkdirSync(join(data, ".arsenal"), { recursive: true });
    linkOrSkip(() => ctx.skip(), join(engineDir, "inner"), join(data, ".arsenal", "s"), "dir");
    // The system walks into engine/inner through s, then ".." goes up to engine/.
    linkOrSkip(() => ctx.skip(), "s/../x.db", join(data, ".arsenal", "arsenal.db"));
    expect(() => databasePath({ dataRoot: data, engineDir })).toThrow(/\.\./);
  });

  it("treats a backslash as part of a name outside Windows", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const repo = tempDir();
    const engineDir = join(repo, "engine");
    const data = join(repo, "data");
    mkdirSync(engineDir, { recursive: true });
    mkdirSync(join(data, ".arsenal"), { recursive: true });
    // On Linux and macOS this is one odd file name, with no ".." step in it.
    linkOrSkip(() => ctx.skip(), "archive\\..\\index.db", join(data, ".arsenal", "arsenal.db"));
    expect(databasePath({ dataRoot: data, engineDir })).toBe(join(data, ".arsenal", "arsenal.db"));
  });

  it("refuses a regular file as the data root", () => {
    const repo = tempDir();
    const engineDir = join(repo, "engine");
    mkdirSync(engineDir, { recursive: true });
    const file = join(repo, "not-a-folder");
    writeFileSync(file, "x");
    expect(() => databasePath({ dataRoot: file, engineDir })).toThrow(/not a folder/);
    expect(() => databasePath({ dataRoot: join(file, "sub"), engineDir })).toThrow(/not a folder/);
    expect(databasePath({ dataRoot: join(repo, "missing"), engineDir })).toBe(
      join(repo, "missing", ".arsenal", "arsenal.db"),
    );
  });

  // Guards Linux and macOS path resolution (Windows handles symlinks and .. differently).
  it("opens the same cleaned path it checked, so .. after a link cannot differ", (ctx) => {
    const repo = tempDir();
    const engineDir = join(repo, "engine");
    const data = join(repo, "data");
    mkdirSync(join(engineDir, "inner"), { recursive: true });
    mkdirSync(data, { recursive: true });
    linkOrSkip(() => ctx.skip(), join(engineDir, "inner"), join(data, "s"), "dir");
    // Left alone, the system would follow s into engine/inner and then step up to engine/.
    const location = `${join(data, "s")}${sep}..${sep}x.db`;
    const db = openDatabase(location, { keepOutOf: engineDir });
    try {
      expect(existsSync(join(data, "x.db"))).toBe(true);
      expect(existsSync(join(engineDir, "x.db"))).toBe(false);
    } finally {
      closeDatabase(db);
    }
  });

  it("refuses a dangling symlink whose target sits under a regular file", (ctx) => {
    const repo = tempDir();
    const engineDir = join(repo, "engine");
    mkdirSync(engineDir, { recursive: true });
    const file = join(repo, "blocker");
    writeFileSync(file, "x");
    const link = join(repo, "dangling-under-file");
    linkOrSkip(() => ctx.skip(), join(file, "sub"), link, "dir");
    expect(() => databasePath({ dataRoot: link, engineDir })).toThrow(/not a folder/);
  });

  it("reports a link loop instead of guessing", (ctx) => {
    const repo = tempDir();
    const engineDir = join(repo, "engine");
    mkdirSync(engineDir, { recursive: true });
    const a = join(repo, "a");
    const b = join(repo, "b");
    linkOrSkip(() => ctx.skip(), b, a, "dir");
    linkOrSkip(() => ctx.skip(), a, b, "dir");
    expect(() => databasePath({ dataRoot: a, engineDir })).toThrow(/ELOOP|Too many links/);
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
    expect(() => openDatabase(file)).toThrow(/unable to open database file/);
  });
});

describe("assertFts5", () => {
  it("passes on this Node, and says what to do when FTS5 is missing", () => {
    const db = openDatabase(":memory:");
    try {
      expect(() => assertFts5(db)).not.toThrow();
    } finally {
      closeDatabase(db);
    }
    const without = { prepare: () => ({ get: () => ({ used: 0 }) }) };
    expect(() => assertFts5(without as never)).toThrow(/no FTS5.*Node 22\.18/);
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
