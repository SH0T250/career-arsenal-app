import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  listPresets,
  readParamFile,
  readTargetingParams,
  resetPreset,
  savePreset,
  slugifyPresetName,
  switchPreset,
  TargetingError,
  writeParamFile,
  type FileWriteOps,
} from "../arsenal/src/targeting/presets.ts";
import { MAX_PARAM_FILE_BYTES } from "../arsenal/src/targeting/schema.ts";

const dirs: string[] = [];

function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), "arsenal-targeting-"));
  dirs.push(root);
  mkdirSync(join(root, "modes"), { recursive: true });
  mkdirSync(join(root, "config"), { recursive: true });
  mkdirSync(join(root, "data"), { recursive: true });
  return root;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("slugifyPresetName", () => {
  it("normalizes names to idempotent lowercase ASCII slugs with no trailing hyphen", () => {
    expect(slugifyPresetName("  Platform Engineering (US Remote)  ")).toBe(
      "platform-engineering-us-remote",
    );
    expect(slugifyPresetName("!!!")).toBe("");
    const boundary = "a".repeat(39) + " b";
    const slug = slugifyPresetName(boundary);
    expect(slug.endsWith("-")).toBe(false);
    expect(slugifyPresetName(slug)).toBe(slug);
  });
});

describe("presets lifecycle", () => {
  it("preserves A when saving B, switches byte-exact, and resets cleanly", async () => {
    const root = makeWorkspace();
    const profileA = "# Profile A\r\nFocus on platform systems.\r\n";
    const briefA = "## Target Archetypes\r\n- Platform Engineer\r\n";
    const portalsA = "queries:\n  - name: Platform\n    query: platform engineer\n";
    writeFileSync(join(root, "modes", "_profile.md"), profileA, "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), briefA, "utf8");
    writeFileSync(join(root, "portals.yml"), portalsA, "utf8");

    const savedA = await savePreset(root, "Platform Track", {
      now: new Date("2026-12-20T10:00:00Z"),
    });
    expect(savedA).toEqual({ ok: true, slug: "platform-track" });

    // Edit live files and save as preset B (activates B without touching A's snapshot).
    const profileB = "# Profile B\nFocus on data analytics.\n";
    const briefB = "## Target Archetypes\n- Data Analyst\n";
    const portalsB = "queries:\n  - name: Analytics\n    query: data analyst\n";
    await writeParamFile(root, "modes/_profile.md", profileB);
    await writeParamFile(root, "modes/_brief.md", briefB);
    await writeParamFile(root, "portals.yml", portalsB);
    const savedB = await savePreset(root, "Data Track", { now: new Date("2026-12-21T10:00:00Z") });
    expect(savedB).toEqual({ ok: true, slug: "data-track" });

    // Switch to A -> restores A's original 3 files byte-exact!
    const switchedA = await switchPreset(root, "platform-track", {
      now: new Date("2026-12-22T12:00:00Z"),
    });
    expect(switchedA).toEqual({ ok: true, slug: "platform-track" });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe(profileA);
    expect(readFileSync(join(root, "modes", "_brief.md"), "utf8")).toBe(briefA);
    expect(readFileSync(join(root, "portals.yml"), "utf8")).toBe(portalsA);

    // Edit live while A is active, then reset -> discards live edit.
    await writeParamFile(root, "modes/_profile.md", "# Temp Edit\n");
    await resetPreset(root);
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe(profileA);

    // Switch back to B -> restores B byte-exact.
    await switchPreset(root, "data-track", { now: new Date("2026-12-23T12:00:00Z") });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe(profileB);
    expect(readFileSync(join(root, "modes", "_brief.md"), "utf8")).toBe(briefB);
    expect(readFileSync(join(root, "portals.yml"), "utf8")).toBe(portalsB);

    // Already-active switch returns note without duplicating history.
    const same = await switchPreset(root, "data-track", { now: new Date("2026-12-23T13:00:00Z") });
    expect(same).toEqual({ ok: true, slug: "data-track", note: "already active" });

    const listed = await listPresets(root);
    expect(listed.active).toBe("data-track");
    expect(listed.history).toEqual([
      { slug: "data-track", at: "2026-12-23T12:00:00.000Z" },
      { slug: "platform-track", at: "2026-12-22T12:00:00.000Z" },
    ]);
  });

  it("rolls back all live files when a switch fails midway", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), "A-brief", "utf8");
    writeFileSync(join(root, "portals.yml"), "A-portals", "utf8");
    await savePreset(root, "Preset A");

    await writeParamFile(root, "modes/_profile.md", "B-profile");
    await writeParamFile(root, "modes/_brief.md", "B-brief");
    await writeParamFile(root, "portals.yml", "B-portals");
    await savePreset(root, "Preset B");

    // Inject failure on the 5th write (2nd live file restored during switch to A).
    let writes = 0;
    const failingOps: FileWriteOps = {
      writeAtomic: async (targetPath, data) => {
        writes += 1;
        if (writes === 5) throw Object.assign(new Error("Simulated EPERM"), { code: "EPERM" });
        writeFileSync(targetPath, data);
      },
      removeFile: async (targetPath) => {
        rmSync(targetPath, { force: true });
      },
    };

    await expect(switchPreset(root, "preset-a", { ops: failingOps })).rejects.toThrow(
      "Simulated EPERM",
    );
    // Every live file and active manifest entry must still be B (no mixed A/B state).
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("B-profile");
    expect(readFileSync(join(root, "modes", "_brief.md"), "utf8")).toBe("B-brief");
    expect(readFileSync(join(root, "portals.yml"), "utf8")).toBe("B-portals");
    expect((await listPresets(root)).active).toBe("preset-b");
  });

  it("restores intentional file absence and rejects incomplete snapshots", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), "A-brief", "utf8");
    // portals.yml intentionally absent when saving A.
    await savePreset(root, "No Portals");

    await writeParamFile(root, "portals.yml", "queries: []\n");
    await resetPreset(root);
    expect(existsSync(join(root, "portals.yml"))).toBe(false);

    // Deleting a file recorded as present makes reset fail before touching live files.
    rmSync(join(root, "data", "presets", "no-portals", "_brief.md"));
    await expect(resetPreset(root)).rejects.toMatchObject({ code: "preset_incomplete" });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("A-profile");
  });

  it("rejects corrupt presets.json instead of wiping catalog and enforces collision overwrite", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "One", "utf8");
    await savePreset(root, "C++");
    // C# collides with slug 'c'.
    await expect(savePreset(root, "C#")).rejects.toMatchObject({
      status: 409,
      code: "preset_exists",
    });
    await expect(savePreset(root, "C#", { overwrite: true })).resolves.toEqual({
      ok: true,
      slug: "c",
    });

    // Corrupt manifest must throw manifest_corrupt and never be overwritten.
    const manifestFile = join(root, "data", "presets", "presets.json");
    writeFileSync(manifestFile, "{not-valid-json", "utf8");
    await expect(listPresets(root)).rejects.toMatchObject({ code: "manifest_corrupt" });
    await expect(savePreset(root, "Fresh")).rejects.toMatchObject({ code: "manifest_corrupt" });
    expect(readFileSync(manifestFile, "utf8")).toBe("{not-valid-json");
  });

  it("rejects empty names, unknown switch targets, reset without active, and oversized writes", async () => {
    const root = makeWorkspace();
    await expect(savePreset(root, "   !!!   ")).rejects.toThrow(TargetingError);
    await expect(switchPreset(root, "missing")).rejects.toThrow(TargetingError);
    await expect(resetPreset(root)).rejects.toThrow(TargetingError);

    const atCap = "x".repeat(MAX_PARAM_FILE_BYTES);
    await writeParamFile(root, "modes/_brief.md", atCap);
    const readBack = await readParamFile(root, "modes/_brief.md");
    expect(readBack.exists).toBe(true);
    expect(readBack.content.length).toBe(MAX_PARAM_FILE_BYTES);

    const overCap = "x".repeat(MAX_PARAM_FILE_BYTES + 1);
    await expect(writeParamFile(root, "modes/_brief.md", overCap)).rejects.toThrow(TargetingError);
  });

  it("blocks symlinks on POSIX and directory junctions on Windows", async () => {
    const root = makeWorkspace();
    const outside = mkdtempSync(join(tmpdir(), "arsenal-outside-"));
    dirs.push(outside);
    const secretFile = join(outside, "_profile.md");
    writeFileSync(secretFile, "outside", "utf8");

    if (process.platform === "win32") {
      rmSync(join(root, "modes"), { recursive: true, force: true });
      symlinkSync(outside, join(root, "modes"), "junction");
      await expect(readParamFile(root, "modes/_profile.md")).rejects.toThrow(TargetingError);
      await expect(writeParamFile(root, "modes/_profile.md", "safe")).rejects.toThrow(
        TargetingError,
      );
    } else {
      symlinkSync(secretFile, join(root, "portals.yml"));
      await expect(readParamFile(root, "portals.yml")).rejects.toThrow(TargetingError);
      await expect(writeParamFile(root, "portals.yml", "safe")).rejects.toThrow(TargetingError);
    }
  });
});

describe("readTargetingParams", () => {
  it("reads live workspace, shipped profile.example.yml, and demo YAML formats with scanner board semantics", async () => {
    const exampleRoot = makeWorkspace();
    writeFileSync(
      join(exampleRoot, "config", "profile.yml"),
      [
        "candidate:",
        "  location: San Francisco, CA",
        "target_roles:",
        "  primary:",
        "    - Senior AI Engineer",
        "    - Staff ML Engineer",
        "compensation:",
        '  target_range: "$150K-200K"',
        '  location_flexibility: "Remote preferred"',
      ].join("\n"),
    );
    writeFileSync(
      join(exampleRoot, "portals.yml"),
      [
        "queries:",
        "  - name: Platform Remote",
        "    query: platform engineer remote",
        "  - name: Disabled Query",
        "    query: intern",
        "    enabled: false",
        "companies:",
        "  - name: Explicit True",
        "    enabled: true",
        "  - name: Omitted Enabled",
        "  - name: Explicit False",
        "    enabled: false",
      ].join("\n"),
    );

    const exampleParams = await readTargetingParams(exampleRoot);
    expect(exampleParams).toEqual({
      target_roles: ["Senior AI Engineer", "Staff ML Engineer"],
      comp: "$150K-200K",
      location: "Remote preferred",
      queriesEnabled: 1,
      boardsEnabled: 2,
      boardsTotal: 3,
      queries: [{ name: "Platform Remote", query: "platform engineer remote" }],
    });

    const demoRoot = makeWorkspace();
    writeFileSync(
      join(demoRoot, "config", "profile.yml"),
      [
        "location:",
        "  city: Riverton",
        "  country: Exampleland",
        "target_roles:",
        "  - Platform Engineer",
        "salary_target:",
        "  min: 90000",
        "  max: 120000",
        "  currency: USD",
      ].join("\n"),
    );
    writeFileSync(
      join(demoRoot, "portals.yml"),
      ["tracked_companies:", "  - name: Northwind Labs", "    enabled: false"].join("\n"),
    );

    const demoParams = await readTargetingParams(demoRoot);
    expect(demoParams.comp).toBe("$90,000 - $120,000");
    expect(demoParams.location).toBe("Riverton, Exampleland");
    expect(demoParams.target_roles).toEqual(["Platform Engineer"]);
    expect(demoParams.boardsEnabled).toBe(0);
    expect(demoParams.boardsTotal).toBe(1);
  });
});
