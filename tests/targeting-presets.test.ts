import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  it("normalizes names to safe lowercase ASCII slugs capped at 40 chars", () => {
    expect(slugifyPresetName("  Platform Engineering (US Remote)  ")).toBe(
      "platform-engineering-us-remote",
    );
    expect(slugifyPresetName("!!!")).toBe("");
    expect(slugifyPresetName("a".repeat(60))).toHaveLength(40);
  });
});

describe("presets lifecycle", () => {
  it("performs byte-exact snapshot, switch, and reset round trips", async () => {
    const root = makeWorkspace();
    const profileA = "# Profile A\r\nFocus on platform systems.\r\n";
    const briefA = "## Target Archetypes\r\n- Platform Engineer\r\n";
    const portalsA = "queries:\n  - name: Platform\n    query: platform engineer\n";
    writeFileSync(join(root, "modes", "_profile.md"), profileA, "utf8");
    writeFileSync(join(root, "modes", "_brief.md"), briefA, "utf8");
    writeFileSync(join(root, "portals.yml"), portalsA, "utf8");

    const savedA = await savePreset(root, "Platform Track", new Date("2026-12-20T10:00:00Z"));
    expect(savedA).toEqual({ ok: true, slug: "platform-track" });

    // Edit live files and save as preset B.
    const profileB = "# Profile B\nFocus on data analytics.\n";
    const briefB = "## Target Archetypes\n- Data Analyst\n";
    const portalsB = "queries:\n  - name: Analytics\n    query: data analyst\n";
    await writeParamFile(root, "modes/_profile.md", profileB);
    await writeParamFile(root, "modes/_brief.md", briefB);
    await writeParamFile(root, "portals.yml", portalsB);
    const savedB = await savePreset(root, "Data Track", new Date("2026-12-21T10:00:00Z"));
    expect(savedB).toEqual({ ok: true, slug: "data-track" });

    // Restore A first so active is still platform-track, then edit A and switch to B.
    await resetPreset(root);
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe(profileA);
    expect(readFileSync(join(root, "modes", "_brief.md"), "utf8")).toBe(briefA);
    expect(readFileSync(join(root, "portals.yml"), "utf8")).toBe(portalsA);

    // Make an edit while A is active, then switch to B: A must keep the edit.
    const profileAEdited = profileA + "Extra note.\r\n";
    await writeParamFile(root, "modes/_profile.md", profileAEdited);
    const switchedB = await switchPreset(root, "data-track", new Date("2026-12-22T12:00:00Z"));
    expect(switchedB).toEqual({ ok: true, slug: "data-track" });
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe(profileB);
    expect(readFileSync(join(root, "portals.yml"), "utf8")).toBe(portalsB);

    // Switch back to A: edited A returns byte-exact.
    await switchPreset(root, "platform-track", new Date("2026-12-23T12:00:00Z"));
    expect(readFileSync(join(root, "modes", "_profile.md"), "utf8")).toBe(profileAEdited);

    // Switching to already-active preset returns note without adding duplicate history.
    const same = await switchPreset(root, "platform-track", new Date("2026-12-23T13:00:00Z"));
    expect(same).toEqual({ ok: true, slug: "platform-track", note: "already active" });

    const listed = await listPresets(root);
    expect(listed.active).toBe("platform-track");
    expect(listed.presets.map((p) => p.slug)).toEqual(["platform-track", "data-track"]);
    expect(listed.history).toEqual([
      { slug: "platform-track", at: "2026-12-23T12:00:00.000Z" },
      { slug: "data-track", at: "2026-12-22T12:00:00.000Z" },
    ]);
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

  it("blocks symlinks in targeting file paths", async () => {
    if (process.platform === "win32") return;
    const root = makeWorkspace();
    const outside = mkdtempSync(join(tmpdir(), "arsenal-outside-"));
    dirs.push(outside);
    const secretFile = join(outside, "secret.txt");
    writeFileSync(secretFile, "outside", "utf8");
    symlinkSync(secretFile, join(root, "portals.yml"));

    await expect(readParamFile(root, "portals.yml")).rejects.toThrow(TargetingError);
    await expect(writeParamFile(root, "portals.yml", "safe")).rejects.toThrow(TargetingError);
  });
});

describe("readTargetingParams", () => {
  it("reads both live workspace YAML and demo YAML formats", async () => {
    const liveRoot = makeWorkspace();
    writeFileSync(
      join(liveRoot, "config", "profile.yml"),
      [
        "identity:",
        "  target_roles:",
        "    - Staff Platform Engineer",
        "    - title: Principal SRE",
        "  location_flexibility: Remote US",
        "compensation:",
        '  target_range: "$160k - $195k"',
      ].join("\n"),
    );
    writeFileSync(
      join(liveRoot, "portals.yml"),
      [
        "queries:",
        "  - name: Platform Remote",
        "    query: platform engineer remote",
        "    enabled: true",
        "  - name: Disabled Query",
        "    query: intern",
        "    enabled: false",
        "companies:",
        "  - name: Northwind",
        "    enabled: true",
        "  - name: Harbor",
        "    enabled: false",
      ].join("\n"),
    );

    const liveParams = await readTargetingParams(liveRoot);
    expect(liveParams).toEqual({
      target_roles: ["Staff Platform Engineer", "Principal SRE"],
      comp: "$160k - $195k",
      location: "Remote US",
      queriesEnabled: 1,
      boardsEnabled: 1,
      boardsTotal: 2,
      queries: [{ name: "Platform Remote", query: "platform engineer remote" }],
    });

    const demoRoot = makeWorkspace();
    writeFileSync(
      join(demoRoot, "config", "profile.yml"),
      [
        "location: Riverton, Exampleland",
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
