import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findRepoRoot } from "../arsenal/src/paths.ts";
import { DEMO_MARKER, RealDataRootError, seedDemo } from "../arsenal/src/seed-demo.ts";

const root = findRepoRoot(fileURLToPath(new URL(".", import.meta.url)));
const engine = resolve(root, "engine");

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "arsenal-demo-"));
}

describe("demo seed", () => {
  it("writes the same bytes every time and matches the committed demo", () => {
    const first = tempDir();
    const second = tempDir();
    const files = seedDemo(first, engine);
    seedDemo(second, engine);
    expect(files.length).toBeGreaterThan(5);
    for (const rel of files) {
      const bytes = readFileSync(resolve(first, rel));
      expect(readFileSync(resolve(second, rel))).toEqual(bytes);
      expect(readFileSync(resolve(root, "demo", rel))).toEqual(bytes);
    }
  });

  it("refuses a data root that is not this demo unless force is set", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "config"), { recursive: true });
    const profile = join(dir, "config", "profile.yml");
    const original = `name: Pat\nemail: ${["pat", "gmail.com"].join("@")}\n`;
    writeFileSync(profile, original);
    expect(() => seedDemo(dir, engine)).toThrow(RealDataRootError);
    expect(readFileSync(profile, "utf8")).toBe(original);
    seedDemo(dir, engine, { force: true });
    expect(readFileSync(profile, "utf8")).toContain(DEMO_MARKER);
  });
});
