import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const renames = vi.hoisted(() => [] as string[]);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (
      from: Parameters<typeof actual.renameSync>[0],
      to: Parameters<typeof actual.renameSync>[1],
    ) => {
      const target = String(to);
      if (/websites-directory\.(json|csv|xlsx)$/.test(target)) renames.push(target.slice(-4));
      if (target.endsWith("websites-directory.json") && existsSync(target + ".fail-once")) {
        rmSync(target + ".fail-once");
        throw new Error("simulated JSON publish failure");
      }
      actual.renameSync(from, to);
    },
  };
});

const { SAMPLE_WEBSITE_ROWS, buildDirectoryFromRows, writeWebsitesDirectory } =
  await import("../arsenal/src/websites/builder.ts");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("websites publish order and rollback", () => {
  it("publishes JSON last and restores the previous files when the JSON rename fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "arsenal-websites-order-"));
    tempDirs.push(dir);
    const { directory } = buildDirectoryFromRows(SAMPLE_WEBSITE_ROWS, { generated: "2026-12-23" });
    writeWebsitesDirectory(dir, directory);
    const dataDir = join(dir, "data");
    const before = ["json", "csv", "xlsx"].map((ext) =>
      readFileSync(join(dataDir, "websites-directory." + ext)),
    );
    renames.length = 0;
    writeFileSync(join(dataDir, "websites-directory.json.fail-once"), "");
    expect(() => writeWebsitesDirectory(dir, { ...directory, generated: "2026-12-24" })).toThrow(
      /simulated JSON publish failure/,
    );
    // CSV and XLSX were renamed before the JSON rename failed, so rollback had to restore them.
    expect(renames).toEqual([".csv", "xlsx", "json"]);
    const after = ["json", "csv", "xlsx"].map((ext) =>
      readFileSync(join(dataDir, "websites-directory." + ext)),
    );
    expect(after).toEqual(before);
    expect(existsSync(join(dataDir, ".websites-directory.publish.lock"))).toBe(false);
  });
});
