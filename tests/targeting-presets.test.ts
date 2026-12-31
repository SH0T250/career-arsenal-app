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
  paramFileRevision,
  readTargetingState,
  readParamFile,
  readTargetingParams,
  withWorkspaceLock,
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

function listPresetsLocked(root: string) {
  return withWorkspaceLock(root, () => listPresets(root));
}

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

  it("rejects inherited object keys such as constructor as switch targets without touching live files", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), "A-brief", "utf8");
    writeFileSync(join(root, "portals.yml"), "A-portals", "utf8");
    await savePreset(root, "Preset A");
    for (const slug of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      await expect(switchPreset(root, slug)).rejects.toMatchObject({
        status: 404,
        code: "preset_not_found",
      });
    }
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("A-profile");
    expect(readFileSync(join(root, "modes", "_brief.md"), "utf8")).toBe("A-brief");
    expect(readFileSync(join(root, "portals.yml"), "utf8")).toBe("A-portals");
  });

  it("treats structurally corrupt manifests as manifest_corrupt", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    await savePreset(root, "A");
    mkdirSync(join(root, "data", "presets", "b"), { recursive: true });
    const manifestFile = join(root, "data", "presets", "presets.json");
    const bad = [
      { active: "a", presets: { a: null }, history: [] },
      { active: "a", presets: { a: { name: "A", saved: "", files: ["evil.txt"] } }, history: [] },
      { active: "missing", presets: { a: { name: "A", saved: "" } }, history: [] },
      { active: "a", presets: { a: { name: "A", saved: "" } }, history: [{ slug: "A!", at: "x" }] },
      { active: "a", presets: { A: { name: "A", saved: "" } }, history: [] },
    ];
    for (const manifest of bad) {
      writeFileSync(manifestFile, JSON.stringify(manifest), "utf8");
      await expect(listPresets(root)).rejects.toMatchObject({ code: "manifest_corrupt" });
      await expect(savePreset(root, "B")).rejects.toMatchObject({ code: "manifest_corrupt" });
    }
  });

  it("never deletes live files for legacy presets without recorded presence", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "Live-profile", "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), "Live-brief", "utf8");
    writeFileSync(join(root, "portals.yml"), "Live-portals", "utf8");
    mkdirSync(join(root, "data", "presets"), { recursive: true });
    const manifestFile = join(root, "data", "presets", "presets.json");
    writeFileSync(
      manifestFile,
      JSON.stringify({ active: "legacy", presets: { legacy: { name: "Legacy", saved: "" } } }),
      "utf8",
    );
    await expect(resetPreset(root)).rejects.toMatchObject({ code: "preset_incomplete" });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("Live-profile");
    expect(readFileSync(join(root, "portals.yml"), "utf8")).toBe("Live-portals");

    mkdirSync(join(root, "data", "presets", "legacy"), { recursive: true });
    writeFileSync(join(root, "data", "presets", "legacy", "_profile.md"), "Legacy-profile", "utf8");
    await resetPreset(root);
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("Legacy-profile");
    // Missing legacy snapshot files are not treated as intentional deletions.
    expect(readFileSync(join(root, "modes", "_brief.md"), "utf8")).toBe("Live-brief");
    expect(readFileSync(join(root, "portals.yml"), "utf8")).toBe("Live-portals");
  });

  it("rejects stray snapshot files that the manifest records as absent", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), "A-brief", "utf8");
    await savePreset(root, "A");
    writeFileSync(join(root, "data", "presets", "a", "portals.yml"), "stray", "utf8");
    await expect(resetPreset(root)).rejects.toMatchObject({ code: "preset_incomplete" });
    expect(existsSync(join(root, "portals.yml"))).toBe(false);
  });

  it("refuses to switch when no preset is active and live files exist", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    await savePreset(root, "A");
    await savePreset(root, "B");
    const manifestFile = join(root, "data", "presets", "presets.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as { active: string | null };
    manifest.active = null;
    writeFileSync(manifestFile, JSON.stringify(manifest), "utf8");
    writeFileSync(join(root, "modes", "_profile.md"), "Unsaved live edit", "utf8");
    await expect(switchPreset(root, "a")).rejects.toMatchObject({
      status: 409,
      code: "no_active_preset",
    });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("Unsaved live edit");
  });

  it("reports rollback_failed, keeps a recovery journal, and recovers on the next operation", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), "A-brief", "utf8");
    writeFileSync(join(root, "portals.yml"), "A-portals", "utf8");
    await savePreset(root, "Preset A");
    await writeParamFile(root, "modes/_profile.md", "B-profile");
    await writeParamFile(root, "modes/_brief.md", "B-brief");
    await writeParamFile(root, "portals.yml", "B-portals");
    await savePreset(root, "Preset B");

    let writes = 0;
    const brokenOps: FileWriteOps = {
      writeAtomic: async (targetPath, data) => {
        writes += 1;
        if (writes >= 5) throw Object.assign(new Error("Disk failure"), { code: "EIO" });
        writeFileSync(targetPath, data);
      },
      removeFile: async () => {
        throw Object.assign(new Error("Disk failure"), { code: "EIO" });
      },
    };
    await expect(switchPreset(root, "preset-a", { ops: brokenOps })).rejects.toThrow(
      "Disk failure",
    );
    const journal = join(root, "data", "presets", ".targeting-tx.json");
    // Rollback through the injected ops failed, but the journal restored the files.
    expect(existsSync(journal)).toBe(false);
    expect((await listPresetsLocked(root)).active).toBe("preset-b");
    expect(existsSync(journal)).toBe(false);
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("B-profile");
    expect(readFileSync(join(root, "modes", "_brief.md"), "utf8")).toBe("B-brief");
    expect(readFileSync(join(root, "portals.yml"), "utf8")).toBe("B-portals");
  });

  it("rejects stale editor saves when the active preset or file content changed", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    await savePreset(root, "Preset A");
    await writeParamFile(root, "modes/_profile.md", "B-profile");
    await savePreset(root, "Preset B");
    await switchPreset(root, "preset-a");

    const loaded = await readParamFile(root, "modes/_profile.md");
    expect(loaded.active).toBe("preset-a");
    await switchPreset(root, "preset-b");
    await expect(
      writeParamFile(root, "modes/_profile.md", "Stale A draft", {
        expected: { expectedActive: loaded.active, expectedRevision: loaded.revision },
      }),
    ).rejects.toMatchObject({ status: 409, code: "preset_changed" });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("B-profile");

    const loadedB = await readParamFile(root, "modes/_profile.md");
    await writeParamFile(root, "modes/_profile.md", "Outside edit");
    await expect(
      writeParamFile(root, "modes/_profile.md", "Stale draft", {
        expected: { expectedActive: loadedB.active, expectedRevision: loadedB.revision },
      }),
    ).rejects.toMatchObject({ status: 409, code: "file_changed" });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("Outside edit");

    const fresh = await readParamFile(root, "modes/_profile.md");
    const saved = await writeParamFile(root, "modes/_profile.md", "Fresh save", {
      expected: { expectedActive: fresh.active, expectedRevision: fresh.revision },
    });
    expect(saved.revision).toBe((await readParamFile(root, "modes/_profile.md")).revision);
  });

  it("refuses targeting mutations when the workspace is the protected engine directory", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "Engine profile", "utf8");
    await expect(savePreset(root, "Nope", { engineDir: root })).rejects.toMatchObject({
      status: 403,
      code: "protected_path",
    });
    await expect(
      writeParamFile(root, "modes/_profile.md", "Changed", { engineDir: root }),
    ).rejects.toMatchObject({ status: 403, code: "protected_path" });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("Engine profile");
    expect(existsSync(join(root, "data", "presets"))).toBe(false);
  });

  it("surfaces invalid YAML instead of reporting an empty summary", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "portals.yml"), "queries: [unclosed\n", "utf8");
    await expect(readTargetingParams(root)).rejects.toMatchObject({ code: "yaml_invalid" });
  });

  it("ignores company board entries without a nonempty name", async () => {
    const root = makeWorkspace();
    writeFileSync(
      join(root, "portals.yml"),
      [
        "companies:",
        "  - name: Northwind",
        "  - careers_url: https://example.com",
        "  - name: '  '",
      ].join("\n"),
      "utf8",
    );
    const params = await readTargetingParams(root);
    expect(params.boardsTotal).toBe(1);
    expect(params.boardsEnabled).toBe(1);
  });

  it("recovers a pending journal left behind by a crash or failed rollback", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "B-profile", "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), "B-brief", "utf8");
    writeFileSync(join(root, "portals.yml"), "B-portals", "utf8");
    await savePreset(root, "Preset B");
    const presetsDir = join(root, "data", "presets");
    const journal = join(presetsDir, ".targeting-tx.json");
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        state: "pending",
        entries: [
          {
            rel: ["modes", "_profile.md"],
            prev: Buffer.from("B-profile", "utf8").toString("base64"),
            next: "70d949b738b8695ffbe3b89cfed6f00a",
          },
          {
            rel: ["modes", "_brief.md"],
            prev: Buffer.from("B-brief", "utf8").toString("base64"),
            next: "2e518524b2b5331ff9c88b4f510f6299",
          },
          { rel: ["portals.yml"], prev: null, next: "cceafffea30b54d38529b49407c8798c" },
        ],
      }),
      "utf8",
    );
    // Mixed state left by an interrupted switch.
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    writeFileSync(join(root, "portals.yml"), "A-portals", "utf8");

    expect((await listPresetsLocked(root)).active).toBe("preset-b");
    expect(existsSync(journal)).toBe(false);
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("B-profile");
    expect(readFileSync(join(root, "modes", "_brief.md"), "utf8")).toBe("B-brief");
    expect(existsSync(join(root, "portals.yml"))).toBe(false);
  });

  it("rejects non-canonical switch identifiers such as __proto__ even when proto exists", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "Proto profile", "utf8");
    await savePreset(root, "Proto");
    await savePreset(root, "Other");
    await expect(switchPreset(root, "__proto__")).rejects.toMatchObject({
      status: 404,
      code: "preset_not_found",
    });
    expect((await listPresetsLocked(root)).active).toBe("other");
  });

  it("rejects stale reset, switch, and overwrite confirmations with 409 preset_changed", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    await savePreset(root, "Preset A");
    await writeParamFile(root, "modes/_profile.md", "B-profile");
    await savePreset(root, "Preset B");

    await expect(resetPreset(root, { expectedActive: "preset-a" })).rejects.toMatchObject({
      status: 409,
      code: "preset_changed",
    });
    await expect(
      switchPreset(root, "preset-a", { expectedActive: "preset-a" }),
    ).rejects.toMatchObject({ status: 409, code: "preset_changed" });
    await expect(
      savePreset(root, "Preset A", { overwrite: true, expectedActive: "preset-a" }),
    ).rejects.toMatchObject({ status: 409, code: "preset_changed" });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("B-profile");
    expect((await listPresetsLocked(root)).active).toBe("preset-b");
    await expect(resetPreset(root, { expectedActive: "preset-b" })).resolves.toMatchObject({
      ok: true,
    });
  });

  it("rejects manifests that omit the presets map", async () => {
    const root = makeWorkspace();
    mkdirSync(join(root, "data", "presets"), { recursive: true });
    writeFileSync(join(root, "data", "presets", "presets.json"), JSON.stringify({ active: null }));
    await expect(listPresets(root)).rejects.toMatchObject({ code: "manifest_corrupt" });
  });

  it("rejects reserved Windows preset names", async () => {
    const root = makeWorkspace();
    await expect(savePreset(root, "CON")).rejects.toMatchObject({ code: "invalid_name" });
    await expect(savePreset(root, "lpt1")).rejects.toMatchObject({ code: "invalid_name" });
  });

  it("keeps an invalid recovery journal instead of emptying live files", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "Live profile", "utf8");
    mkdirSync(join(root, "data", "presets"), { recursive: true });
    const journal = join(root, "data", "presets", ".targeting-tx.json");
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        state: "pending",
        entries: [
          { rel: ["modes", "_profile.md"], prev: "!!!!", next: "edacf26908bc86df1c25718050f2aacb" },
        ],
      }),
      "utf8",
    );
    await expect(listPresetsLocked(root)).rejects.toMatchObject({ code: "rollback_failed" });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("Live profile");
    expect(existsSync(journal)).toBe(true);
  });

  it("retains the journal and reports rollback_failed when rollback and journal restore both fail", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), "A-brief", "utf8");
    await savePreset(root, "Preset A");
    await writeParamFile(root, "modes/_profile.md", "B-profile");
    await savePreset(root, "Preset B");

    const journal = join(root, "data", "presets", ".targeting-tx.json");
    let calls = 0;
    const failAlways: FileWriteOps = {
      writeAtomic: async (targetPath, data) => {
        calls += 1;
        if (calls === 1) {
          writeFileSync(targetPath, data);
          return;
        }
        // Block rollback and journal restore too: turn the snapshot file this step was
        // writing into a directory so it cannot be rewritten.
        rmSync(targetPath, { force: true });
        mkdirSync(targetPath);
        throw Object.assign(new Error("Disk failure"), { code: "EIO" });
      },
      removeFile: async () => {
        throw Object.assign(new Error("Disk failure"), { code: "EIO" });
      },
    };
    await expect(switchPreset(root, "preset-a", { ops: failAlways })).rejects.toMatchObject({
      code: "rollback_failed",
    });
    expect(existsSync(journal)).toBe(true);
    rmSync(join(root, "data", "presets", "preset-b", "_brief.md"), {
      recursive: true,
      force: true,
    });

    // Once the fault clears, a valid journal is recovered by the next operation.
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        state: "pending",
        entries: [
          {
            rel: ["modes", "_profile.md"],
            prev: Buffer.from("B-profile", "utf8").toString("base64"),
            next: paramFileRevision(Buffer.from("B-profile")),
          },
          {
            rel: ["modes", "_brief.md"],
            prev: Buffer.from("A-brief", "utf8").toString("base64"),
            next: paramFileRevision(Buffer.from("A-brief")),
          },
        ],
      }),
      "utf8",
    );
    expect((await listPresetsLocked(root)).active).toBe("preset-b");
    expect(existsSync(journal)).toBe(false);
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("B-profile");
  });
});

describe("targeting Round 5 hardening", () => {
  const journalPath = (root: string) => join(root, "data", "presets", ".targeting-tx.json");

  async function twoPresets(): Promise<string> {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "Same profile", "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), "Same brief", "utf8");
    writeFileSync(join(root, "portals.yml"), "queries: []\n", "utf8");
    await savePreset(root, "Preset A");
    await savePreset(root, "Preset B");
    return root;
  }

  it("rejects a stale editor draft after switching between presets with identical files", async () => {
    const root = await twoPresets();
    await switchPreset(root, "preset-a");
    const loaded = await readParamFile(root, "modes/_profile.md");
    await switchPreset(root, "preset-b");
    const after = await readParamFile(root, "modes/_profile.md");
    expect(after.revision).toBe(loaded.revision);
    expect(after.generation).toBe(loaded.generation + 1);
    await expect(
      writeParamFile(root, "modes/_profile.md", "Stale A draft", {
        expected: {
          expectedActive: loaded.active,
          expectedRevision: loaded.revision,
          expectedGeneration: loaded.generation,
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: "preset_changed" });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("Same profile");
  });

  it("keeps the generation unchanged when saving a preset so dirty drafts stay saveable", async () => {
    const root = await twoPresets();
    const loaded = await readParamFile(root, "modes/_profile.md");
    await savePreset(root, "Preset C");
    const saved = await writeParamFile(root, "modes/_profile.md", "Draft", {
      expected: {
        expectedActive: loaded.active,
        expectedRevision: loaded.revision,
        expectedGeneration: loaded.generation,
      },
    });
    expect(saved.generation).toBe(loaded.generation);
  });

  it("rejects reset when live files changed inside the same active preset", async () => {
    const root = await twoPresets();
    const state = await withWorkspaceLock(root, () => readTargetingState(root));
    await writeParamFile(root, "modes/_brief.md", "Edited elsewhere");
    await expect(
      resetPreset(root, {
        expectedActive: state.active,
        expectedLiveRevision: state.liveRevision,
      }),
    ).rejects.toMatchObject({ status: 409, code: "live_files_changed" });
    expect(readFileSync(join(root, "modes", "_brief.md"), "utf8")).toBe("Edited elsewhere");
  });

  it("rejects a save bound to a different active preset even without overwrite", async () => {
    const root = await twoPresets();
    await expect(
      savePreset(root, "Preset D", { expectedActive: "preset-a" }),
    ).rejects.toMatchObject({ status: 409, code: "preset_changed" });
  });

  it("rejects padded switch identifiers", async () => {
    const root = await twoPresets();
    await expect(switchPreset(root, " preset-a ")).rejects.toMatchObject({
      status: 404,
      code: "preset_not_found",
    });
  });

  it("does not restore a pending journal over edits made after a crash", async () => {
    const root = await twoPresets();
    writeFileSync(
      journalPath(root),
      JSON.stringify({
        version: 2,
        state: "pending",
        entries: [
          {
            rel: ["modes", "_profile.md"],
            prev: Buffer.from("Old profile").toString("base64"),
            next: paramFileRevision(Buffer.from("Same profile")),
          },
        ],
      }),
    );
    writeFileSync(join(root, "modes", "_profile.md"), "Edited after crash", "utf8");
    await expect(listPresetsLocked(root)).rejects.toMatchObject({ code: "rollback_failed" });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("Edited after crash");
    expect(existsSync(journalPath(root))).toBe(true);
  });

  it("only removes a committed journal without undoing the committed change", async () => {
    const root = await twoPresets();
    writeFileSync(
      journalPath(root),
      JSON.stringify({
        version: 2,
        state: "committed",
        entries: [
          {
            rel: ["modes", "_profile.md"],
            prev: Buffer.from("Old profile").toString("base64"),
            next: paramFileRevision(Buffer.from("Same profile")),
          },
        ],
      }),
    );
    expect((await listPresetsLocked(root)).active).toBe("preset-b");
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("Same profile");
    expect(existsSync(journalPath(root))).toBe(false);
  });

  it("rejects journal paths whose components are joined into one string before changing files", async () => {
    const root = await twoPresets();
    writeFileSync(
      journalPath(root),
      JSON.stringify({
        version: 2,
        state: "pending",
        entries: [
          {
            rel: ["portals.yml"],
            prev: Buffer.from("queries: []\n").toString("base64"),
            next: paramFileRevision(Buffer.from("queries: []\n")),
          },
          {
            rel: ["modes/_brief.md"],
            prev: null,
            next: paramFileRevision(null),
          },
        ],
      }),
    );
    await expect(listPresetsLocked(root)).rejects.toMatchObject({ code: "rollback_failed" });
    expect(readFileSync(join(root, "portals.yml"), "utf8")).toBe("queries: []\n");
    expect(existsSync(journalPath(root))).toBe(true);
  });
});

describe("targeting Round 6 hardening", () => {
  it("returns 409 and removes the journal when an outside edit hits a later untouched live file", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "B-profile", "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), "B-brief", "utf8");
    writeFileSync(join(root, "portals.yml"), "B-portals", "utf8");
    await savePreset(root, "Preset B");
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), "A-brief", "utf8");
    writeFileSync(join(root, "portals.yml"), "A-portals", "utf8");
    await savePreset(root, "Preset A");
    await switchPreset(root, "preset-b");

    let writes = 0;
    const interfering: FileWriteOps = {
      writeAtomic: async (targetPath, data) => {
        writes += 1;
        writeFileSync(targetPath, data);
        if (writes === 1) {
          // Outside edit to a live file this switch has not reached yet.
          writeFileSync(join(root, "portals.yml"), "Outside portals", "utf8");
        }
      },
      removeFile: async (targetPath) => {
        rmSync(targetPath, { force: true });
      },
    };
    await expect(switchPreset(root, "preset-a", { ops: interfering })).rejects.toMatchObject({
      status: 409,
      code: "live_files_changed",
    });
    expect(existsSync(join(root, "data", "presets", ".targeting-tx.json"))).toBe(false);
    expect(readFileSync(join(root, "portals.yml"), "utf8")).toBe("Outside portals");
    expect((await listPresetsLocked(root)).active).toBe("preset-b");
  });

  it("rejects an overwrite whose destination snapshot changed since the collision", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    await savePreset(root, "Preset A");
    writeFileSync(join(root, "modes", "_profile.md"), "B-profile", "utf8");
    await savePreset(root, "Preset B");
    await switchPreset(root, "preset-a");
    const shown = (await listPresetsLocked(root)).presets.find((p) => p.slug === "preset-b");
    expect(shown?.revision).toMatch(/^[0-9a-f]{32}$/);

    // Another tab switches to B, edits it, and switches back to A, updating B's snapshot.
    await switchPreset(root, "preset-b");
    await writeParamFile(root, "modes/_profile.md", "B newer");
    await switchPreset(root, "preset-a");

    await expect(
      savePreset(root, "Preset B", {
        overwrite: true,
        expectedActive: "preset-a",
        expectedSnapshotRevision: shown?.revision ?? null,
      }),
    ).rejects.toMatchObject({ status: 409, code: "preset_changed" });
    await switchPreset(root, "preset-b");
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("B newer");
  });

  it("refuses writeParamFile before touching disk when a sibling live file exceeds 500 KB", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "Original profile", "utf8");
    writeFileSync(join(root, "portals.yml"), "x".repeat(500_001), "utf8");

    await expect(
      writeParamFile(root, "modes/_profile.md", "Updated profile"),
    ).rejects.toMatchObject({ status: 413, code: "file_too_large" });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe("Original profile");
  });

  it("returns previousLiveRevision matching the pre-write live files on writeParamFile", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "Profile v1", "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), "Brief v1", "utf8");
    const before = await readParamFile(root, "modes/_profile.md");
    const saved = await writeParamFile(root, "modes/_profile.md", "Profile v2");
    const after = await readParamFile(root, "modes/_profile.md");

    expect(saved.previousLiveRevision).toBe(before.liveRevision);
    expect(saved.liveRevision).toBe(after.liveRevision);
    expect(saved.liveRevision).not.toBe(saved.previousLiveRevision);
  });
});

describe("overwrite binding from review round 14", () => {
  it("returns the destination revision with a name collision and binds the confirmation to it", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    await savePreset(root, "Preset A");
    writeFileSync(join(root, "modes", "_profile.md"), "B-profile", "utf8");
    await savePreset(root, "Preset B");
    await switchPreset(root, "preset-a");
    const shown = (await listPresetsLocked(root)).presets.find((p) => p.slug === "preset-b");
    let reported: string | undefined;
    try {
      await savePreset(root, "Preset B", { expectedActive: "preset-a" });
    } catch (error) {
      reported = (error as { snapshotRevision?: string }).snapshotRevision;
      expect(error).toMatchObject({ status: 409, code: "preset_exists" });
    }
    expect(reported).toBe(shown?.revision);
  });

  it("binds an unlisted snapshot folder overwrite to the folder revision reported at the collision", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    await savePreset(root, "Preset A");
    const folder = join(root, "data", "presets", "hand-copied");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "_profile.md"), "Hand copied", "utf8");

    let reported: string | undefined;
    try {
      await savePreset(root, "Hand Copied", { expectedActive: "preset-a" });
    } catch (error) {
      reported = (error as { snapshotRevision?: string }).snapshotRevision;
      expect(error).toMatchObject({ status: 409, code: "preset_exists" });
    }
    expect(reported).toMatch(/^[0-9a-f]{32}$/);

    // A null confirmation no longer replaces an unlisted folder.
    await expect(
      savePreset(root, "Hand Copied", {
        overwrite: true,
        expectedActive: "preset-a",
        expectedSnapshotRevision: null,
      }),
    ).rejects.toMatchObject({ status: 409, code: "preset_changed" });

    // Files added to the folder after the collision are not overwritten by the old confirmation.
    writeFileSync(join(folder, "_brief.md"), "Added later", "utf8");
    await expect(
      savePreset(root, "Hand Copied", {
        overwrite: true,
        expectedActive: "preset-a",
        expectedSnapshotRevision: reported ?? null,
      }),
    ).rejects.toMatchObject({ status: 409, code: "preset_changed" });
    expect(readFileSync(join(folder, "_brief.md"), "utf8")).toBe("Added later");
  });

  it("lets a confirmed overwrite replace an unlisted folder that holds only non-preset files", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    await savePreset(root, "Preset A");
    const folder = join(root, "data", "presets", "side-notes");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "notes.txt"), "Not a preset file", "utf8");

    let reported: string | undefined;
    try {
      await savePreset(root, "Side Notes", { expectedActive: "preset-a" });
    } catch (error) {
      reported = (error as { snapshotRevision?: string }).snapshotRevision;
      expect(error).toMatchObject({ status: 409, code: "preset_exists" });
    }
    expect(reported).toMatch(/^[0-9a-f]{32}$/);

    await expect(
      savePreset(root, "Side Notes", {
        overwrite: true,
        expectedActive: "preset-a",
        expectedSnapshotRevision: reported ?? null,
      }),
    ).resolves.toBeDefined();
    expect(readFileSync(join(folder, "_profile.md"), "utf8")).toBe("A-profile");
    expect(readFileSync(join(folder, "notes.txt"), "utf8")).toBe("Not a preset file");
  });

  it("refuses a preset list that is not valid UTF-8 instead of rewriting damaged names", async () => {
    const root = makeWorkspace();
    writeFileSync(join(root, "modes", "_profile.md"), "A-profile", "utf8");
    await savePreset(root, "Preset A");
    const manifestFile = join(root, "data", "presets", "presets.json");
    const text = readFileSync(manifestFile);
    const at = text.indexOf(Buffer.from("Preset A", "utf8"));
    expect(at).toBeGreaterThan(0);
    const damaged = Buffer.concat([
      text.subarray(0, at),
      Buffer.from([0xff]),
      text.subarray(at + 1),
    ]);
    writeFileSync(manifestFile, damaged);
    await expect(savePreset(root, "Preset B")).rejects.toMatchObject({ code: "manifest_corrupt" });
    expect(readFileSync(manifestFile).equals(damaged)).toBe(true);
  });
});
