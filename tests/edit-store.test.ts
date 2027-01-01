import {
  existsSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyLayoutOp,
  applyToolPrefOp,
  cleanFollowups,
  compactWarroomLayout,
  createEditStore,
  EditStoreError,
  FOLLOWUPS_REL_PATH,
  HISTORY_REL_DIR,
  LAYOUT_REL_PATH,
  resolveWarroomLayout,
  TOOLS_PREFS_REL_PATH,
} from "../arsenal/src/edit/store.ts";
import { isRealIsoDate } from "../arsenal/src/edit/schema.ts";

const tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "ca-edit-store-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "data"), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("edit store pure helpers", () => {
  it("validates real ISO calendar dates and rejects impossible ones", () => {
    expect(isRealIsoDate("2026-12-24")).toBe(true);
    expect(isRealIsoDate("2024-02-29")).toBe(true);
    expect(isRealIsoDate("2026-02-29")).toBe(false);
    expect(isRealIsoDate("2026-04-31")).toBe(false);
    expect(isRealIsoDate("1999-12-31")).toBe(false);
    expect(isRealIsoDate("2026-13-01")).toBe(false);
    expect(isRealIsoDate("not-a-date")).toBe(false);
  });

  it("resolves and compacts War Room layouts and ignores unknown panels", () => {
    const resolved = resolveWarroomLayout({
      version: 1,
      panels: {
        attention: { title: "Priority queue", hidden: true },
        activity: { order: 0 },
        breakdown: { order: 1 },
        unknownPanel: { hidden: true },
      },
    });
    expect(Object.keys(resolved).sort()).toEqual([
      "activity",
      "attention",
      "breakdown",
      "hero",
      "kpis",
    ]);
    expect(resolved.attention.title).toBe("Priority queue");
    expect(resolved.attention.hidden).toBe(true);
    expect(resolved.activity.order).toBe(0);
    expect(resolved.breakdown.order).toBe(1);

    const compact = compactWarroomLayout(resolved);
    expect(compact.version).toBe(1);
    expect(compact.panels.attention).toEqual({ title: "Priority queue", hidden: true });
    expect(compact.panels.activity).toEqual({ order: 0 });
    expect(compact.panels.breakdown).toEqual({ order: 1 });
    expect(compact.panels.hero).toBeUndefined();
  });

  it("applies panel rename, hide, move, and reset operations with validation", () => {
    const r1 = applyLayoutOp(null, {
      op: "panel-title",
      id: "attention",
      title: "Action queue",
    });
    expect(r1.layout.panels.attention?.title).toBe("Action queue");
    expect(r1.label).toContain("Action queue");

    const r2 = applyLayoutOp(r1.layout, { op: "panel-move", id: "activity", dir: "up" });
    expect(r2.layout.panels.activity?.order).toBe(0);
    expect(r2.layout.panels.breakdown?.order).toBe(1);

    expect(() => applyLayoutOp(r2.layout, { op: "panel-move", id: "activity", dir: "up" })).toThrow(
      EditStoreError,
    );
    expect(() =>
      applyLayoutOp(r2.layout, { op: "panel-title", id: "hero", title: "Nope" }),
    ).toThrow(EditStoreError);
    expect(() =>
      applyLayoutOp(r2.layout, { op: "panel-title", id: "attention", title: "<script>" }),
    ).toThrow(EditStoreError);

    const r3 = applyLayoutOp(r2.layout, { op: "reset-layout" });
    expect(r3.layout).toEqual({ version: 1, panels: {} });
  });

  it("applies tool row hide, show, and note operations matching tools-panel.json", () => {
    const r1 = applyToolPrefOp(null, { op: "hide", id: "node" });
    expect(r1.prefs).toEqual({ version: 1, rows: { node: { hidden: true } } });

    const r2 = applyToolPrefOp(r1.prefs, { op: "note", id: "node", note: "Local LTS" });
    expect(r2.prefs).toEqual({ version: 1, rows: { node: { hidden: true, note: "Local LTS" } } });

    const r3 = applyToolPrefOp(r2.prefs, { op: "show", id: "node" });
    expect(r3.prefs).toEqual({ version: 1, rows: { node: { note: "Local LTS" } } });

    const r4 = applyToolPrefOp(r3.prefs, { op: "note", id: "node", note: "" });
    expect(r4.prefs).toEqual({ version: 1, rows: {} });
  });

  it("cleans follow-up dates and drops invalid keys or dates", () => {
    expect(
      cleanFollowups({
        version: 1,
        dates: {
          "1": "2026-12-30",
          "bad id": "2026-12-30",
          "2": "2026-02-30",
        },
      }),
    ).toEqual({ "1": "2026-12-30" });
  });
});

describe("createEditStore persistence, backups, undo, and confinement", () => {
  it("writes layout, tool prefs, and follow-ups with backup snapshots and supports multi-step undo", async () => {
    const root = makeTempWorkspace();
    let tick = 0;
    const store = createEditStore({
      dataRoot: root,
      now: () => new Date(Date.UTC(2026, 11, 24, 8, 0, ++tick)),
    });

    expect(store.getState()).toEqual({
      layout: { version: 1, panels: {} },
      followups: {},
      history: [],
      nextUndo: null,
    });

    // 1. Rename panel (creates data/warroom-layout.json)
    const e1 = await store.editLayout({
      op: "panel-title",
      id: "attention",
      title: "Focus items",
    });
    expect(e1.state.layout.panels.attention?.title).toBe("Focus items");
    expect(existsSync(join(root, LAYOUT_REL_PATH))).toBe(true);

    // 2. Save tool note (creates data/tools-panel.json)
    const e2 = await store.editTool({ op: "note", id: "database", note: "WAL enabled" });
    expect(e2.state.history.length).toBe(2);
    const prefsDisk = JSON.parse(readFileSync(join(root, TOOLS_PREFS_REL_PATH), "utf8"));
    expect(prefsDisk).toEqual({ version: 1, rows: { database: { note: "WAL enabled" } } });

    // 3. Set follow-up date (creates data/row-followups.json)
    const e3 = await store.editFollowup({ id: "42", date: "2026-12-31" });
    expect(e3.state.followups["42"]).toBe("2026-12-31");
    expect(existsSync(join(root, FOLLOWUPS_REL_PATH))).toBe(true);

    // Undo #3 -> removes newly created followups file
    const u1 = await store.undoLast();
    expect(u1.file).toBe(FOLLOWUPS_REL_PATH);
    expect(existsSync(join(root, FOLLOWUPS_REL_PATH))).toBe(false);
    expect(u1.state.followups).toEqual({});

    // Undo #2 -> removes newly created tools-panel file
    const u2 = await store.undoLast();
    expect(u2.file).toBe(TOOLS_PREFS_REL_PATH);
    expect(existsSync(join(root, TOOLS_PREFS_REL_PATH))).toBe(false);

    // Undo #1 -> removes newly created layout file
    const u3 = await store.undoLast();
    expect(u3.file).toBe(LAYOUT_REL_PATH);
    expect(existsSync(join(root, LAYOUT_REL_PATH))).toBe(false);

    // Undo again -> nothing left to undo
    await expect(store.undoLast()).rejects.toThrow(EditStoreError);
  });

  it("restores prior file content on undo when the file already existed", async () => {
    const root = makeTempWorkspace();
    const store = createEditStore({ dataRoot: root });

    await store.editLayout({ op: "panel-title", id: "breakdown", title: "Stage mix" });
    await store.editLayout({ op: "panel-title", id: "breakdown", title: "Pipeline stages" });
    expect(store.getState().layout.panels.breakdown?.title).toBe("Pipeline stages");

    await store.undoLast();
    expect(store.getState().layout.panels.breakdown?.title).toBe("Stage mix");
  });

  it("prunes backup history beyond 100 entries", { timeout: 15_000 }, async () => {
    const root = makeTempWorkspace();
    let tick = 0;
    const store = createEditStore({
      dataRoot: root,
      now: () => new Date(Date.UTC(2026, 11, 24, 9, 0, ++tick)),
    });

    // Create one real backup, then seed the rest of the history. Every edit writes
    // and flushes three files to disk, which is slow on Windows and unnecessary
    // for setting up a history that is already at the retention limit.
    await store.editLayout({ op: "panel-hidden", id: "hero", hidden: true });
    const historyDir = join(root, HISTORY_REL_DIR);
    const firstFile = readdirSync(historyDir).find((f) => f.endsWith(".json"));
    if (!firstFile) throw new Error("The first edit did not create a backup.");
    const firstPath = join(historyDir, firstFile);
    const first = JSON.parse(readFileSync(firstPath, "utf8")) as Record<string, unknown> & {
      id: string;
    };
    const backupName = (seq: number): string => "s" + String(seq).padStart(12, "0") + "-seeded";
    rmSync(firstPath);
    for (let seq = 1; seq <= 100; seq++) {
      const id = backupName(seq);
      writeFileSync(join(historyDir, id + ".json"), JSON.stringify({ ...first, id }));
    }
    const unrelated = join(historyDir, "unrelated-notes.json");
    writeFileSync(unrelated, JSON.stringify({ note: "Keep this file." }));

    await store.editLayout({ op: "panel-hidden", id: "hero", hidden: false });
    const all = readdirSync(historyDir)
      .filter((f) => f.endsWith(".json"))
      .sort();
    expect(existsSync(unrelated)).toBe(true);
    const files = all.filter((f) => f !== "unrelated-notes.json");
    expect(files).toHaveLength(100);
    expect(files.slice(0, 99)).toEqual(
      Array.from({ length: 99 }, (_, i) => backupName(i + 2) + ".json"),
    );
    expect(files[99]?.startsWith("s000000000101-")).toBe(true);
  });

  it("refuses symlinks and writes inside engine/", async () => {
    const root = makeTempWorkspace();
    const outside = mkdtempSync(join(tmpdir(), "ca-edit-outside-"));
    tempDirs.push(outside);
    const outsideFile = join(outside, "target.json");
    writeFileSync(outsideFile, "{}", "utf8");

    // Symlink at data/warroom-layout.json
    try {
      symlinkSync(outsideFile, join(root, LAYOUT_REL_PATH));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        // Windows without Developer Mode cannot create file symlinks; the junction test below covers reparse points.
      } else {
        throw error;
      }
    }
    if (existsSync(join(root, LAYOUT_REL_PATH))) {
      const store = createEditStore({ dataRoot: root });
      await expect(
        store.editLayout({ op: "panel-hidden", id: "hero", hidden: true }),
      ).rejects.toThrow(EditStoreError);
    }
    // Refuses when engineDir covers dataRoot
    const engStore = createEditStore({ dataRoot: root, engineDir: root });
    await expect(engStore.editTool({ op: "hide", id: "node" })).rejects.toThrow(EditStoreError);
  });

  it("refuses Undo with 409 when the file changed outside Edit mode", async () => {
    const root = makeTempWorkspace();
    const store = createEditStore({ dataRoot: root });
    await store.editLayout({ op: "panel-title", id: "attention", title: "Focus items" });
    const external = JSON.stringify({
      version: 1,
      panels: { attention: { title: "Hand edited" } },
    });
    writeFileSync(join(root, LAYOUT_REL_PATH), external, "utf8");

    await expect(store.undoLast()).rejects.toMatchObject({ status: 409, code: "file_changed" });
    expect(readFileSync(join(root, LAYOUT_REL_PATH), "utf8")).toBe(external);
  });

  it("refuses to overwrite a target file that is not valid JSON", async () => {
    const root = makeTempWorkspace();
    writeFileSync(join(root, LAYOUT_REL_PATH), "{ not json", "utf8");
    const store = createEditStore({ dataRoot: root });

    await expect(
      store.editLayout({ op: "panel-title", id: "attention", title: "Focus items" }),
    ).rejects.toMatchObject({ status: 409, code: "corrupt_file" });
    expect(readFileSync(join(root, LAYOUT_REL_PATH), "utf8")).toBe("{ not json");
  });

  it("refuses engine/ writes before creating any folder inside engine/", async () => {
    const protectedRoot = makeTempWorkspace();
    const engineStore = createEditStore({
      dataRoot: protectedRoot,
      engineDir: join(protectedRoot, "data"),
    });
    await expect(
      engineStore.editLayout({ op: "panel-title", id: "attention", title: "Focus items" }),
    ).rejects.toMatchObject({ code: "engine_protected" });
    expect(existsSync(join(protectedRoot, HISTORY_REL_DIR))).toBe(false);
    expect(existsSync(join(protectedRoot, LAYOUT_REL_PATH))).toBe(false);
  });

  it("ignores a malformed backup that claims the file existed but has no snapshot", async () => {
    const root = makeTempWorkspace();
    const store = createEditStore({ dataRoot: root });
    await store.editFollowup({ id: "9", date: "2026-12-30" });
    const dir = join(root, HISTORY_REL_DIR);
    const [name] = readdirSync(dir).filter((f) => f.endsWith(".json"));
    const rec = JSON.parse(readFileSync(join(dir, name!), "utf8")) as Record<string, unknown>;
    rec.existed = true;
    rec.before = null;
    writeFileSync(join(dir, name!), JSON.stringify(rec), "utf8");

    await expect(store.undoLast()).rejects.toMatchObject({ code: "nothing_to_undo" });
    expect(existsSync(join(root, FOLLOWUPS_REL_PATH))).toBe(true);
  });

  it("promotes an uncommitted backup when its target already holds the edit", async () => {
    const root = makeTempWorkspace();
    const store = createEditStore({ dataRoot: root });
    await store.editTool({ op: "note", id: "node", note: "Checked" });
    const dir = join(root, HISTORY_REL_DIR);
    const [name] = readdirSync(dir).filter((f) => f.endsWith(".json"));
    const rec = JSON.parse(readFileSync(join(dir, name!), "utf8")) as Record<string, unknown>;
    rec.committed = false;
    writeFileSync(join(dir, name!), JSON.stringify(rec), "utf8");
    // A fresh store models the next server start after an interrupted commit.
    const restarted = createEditStore({ dataRoot: root });

    // Reads show the landed edit without writing; the marker is promoted by the next write.
    expect(restarted.getState().history.length).toBe(1);
    expect(restarted.getState().nextUndo?.id).toBe(rec.id);
    expect(
      (JSON.parse(readFileSync(join(dir, name!), "utf8")) as Record<string, unknown>).committed,
    ).toBe(false);
    const undone = await restarted.undoLast();
    expect(undone.file).toBe(TOOLS_PREFS_REL_PATH);
    expect(existsSync(join(root, TOOLS_PREFS_REL_PATH))).toBe(false);
  });

  it("keeps the Undo chain intact when a later edit returns a file to earlier contents", async () => {
    const root = makeTempWorkspace();
    let tick = 0;
    const store = createEditStore({
      dataRoot: root,
      now: () => new Date(Date.UTC(2026, 11, 24, 10, 0, ++tick)),
    });
    await store.editLayout({ op: "panel-hidden", id: "kpis", hidden: true });
    const l0 = readFileSync(join(root, LAYOUT_REL_PATH), "utf8");
    await store.editLayout({ op: "panel-hidden", id: "hero", hidden: true });
    await store.editLayout({ op: "panel-hidden", id: "hero", hidden: false });
    expect(readFileSync(join(root, LAYOUT_REL_PATH), "utf8")).toBe(l0);

    const history = store.getState().history;
    expect(history.length).toBe(3);
    expect(history.every((h) => !h.undone)).toBe(true);

    await store.undoLast();
    await store.undoLast();
    expect(readFileSync(join(root, LAYOUT_REL_PATH), "utf8")).toBe(l0);
    await store.undoLast();
    expect(existsSync(join(root, LAYOUT_REL_PATH))).toBe(false);
    expect(store.listHistory().every((h) => h.undone)).toBe(true);
  });

  it("does not rewrite history while reading state", async () => {
    const root = makeTempWorkspace();
    const store = createEditStore({ dataRoot: root });
    await store.editTool({ op: "note", id: "node", note: "Checked" });
    const dir = join(root, HISTORY_REL_DIR);
    const [name] = readdirSync(dir).filter((f) => f.endsWith(".json"));
    const path = join(dir, name!);
    const rec = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    rec.committed = false;
    const raw = JSON.stringify(rec);
    writeFileSync(path, raw, "utf8");
    const restarted = createEditStore({ dataRoot: root });

    restarted.getState();
    restarted.listHistory();
    expect(readFileSync(path, "utf8")).toBe(raw);

    // The next queued write promotes the record because the target holds the edit.
    await restarted.editFollowup({ id: "3", date: "2026-12-30" });
    expect((JSON.parse(readFileSync(path, "utf8")) as { committed: boolean }).committed).toBe(true);
  });

  it("serializes concurrent edits without losing updates", async () => {
    const root = makeTempWorkspace();
    const store = createEditStore({ dataRoot: root });

    await Promise.all([
      store.editFollowup({ id: "1", date: "2026-12-26" }),
      store.editFollowup({ id: "2", date: "2026-12-27" }),
      store.editFollowup({ id: "3", date: "2026-12-28" }),
    ]);

    expect(store.getState().followups).toEqual({
      "1": "2026-12-26",
      "2": "2026-12-27",
      "3": "2026-12-28",
    });
  });

  it("treats a workspace folder whose name starts with two dots as inside engine/", async () => {
    const engine = mkdtempSync(join(tmpdir(), "ca-edit-engine-"));
    tempDirs.push(engine);
    const root = join(engine, "..workspace");
    mkdirSync(join(root, "data"), { recursive: true });
    const store = createEditStore({ dataRoot: root, engineDir: engine });
    await expect(
      store.editLayout({ op: "panel-hidden", id: "hero", hidden: true }),
    ).rejects.toMatchObject({ code: "engine_protected" });
    expect(existsSync(join(root, LAYOUT_REL_PATH))).toBe(false);
  });

  it("does not record a backup when a save leaves the file unchanged", async () => {
    const root = makeTempWorkspace();
    const store = createEditStore({ dataRoot: root });
    await store.editTool({ op: "note", id: "database", note: "Same note" });
    const again = await store.editTool({ op: "note", id: "database", note: "Same note" });
    expect(again.label).toBe("No changes to save");
    expect(again.state.history.length).toBe(1);
  });

  it("reads a BOM-prefixed Tools preferences file and keeps the BOM bytes for Undo", async () => {
    const root = makeTempWorkspace();
    const prefs = join(root, TOOLS_PREFS_REL_PATH);
    const original = "\uFEFF" + JSON.stringify({ version: 1, rows: {} }, null, 2) + "\n";
    writeFileSync(prefs, original, "utf8");
    const store = createEditStore({ dataRoot: root });
    await store.editTool({ op: "note", id: "database", note: "After BOM" });
    await store.undoLast();
    expect(readFileSync(prefs, "utf8")).toBe(original);
  });

  it("refuses to overwrite a file that is not valid UTF-8", async () => {
    const root = makeTempWorkspace();
    const layout = join(root, LAYOUT_REL_PATH);
    const bad = Buffer.concat([
      Buffer.from('{"version":1,"panels":{"hero":{"title":"'),
      Buffer.from([0xff]),
      Buffer.from('"}}}'),
    ]);
    writeFileSync(layout, bad);
    const store = createEditStore({ dataRoot: root });
    await expect(
      store.editLayout({ op: "panel-hidden", id: "hero", hidden: true }),
    ).rejects.toMatchObject({ code: "corrupt_file" });
    expect(readFileSync(layout).equals(bad)).toBe(true);
  });

  it("orders history by a rising sequence even when the clock steps backwards", async () => {
    const root = makeTempWorkspace();
    let clock = new Date("2026-12-24T10:00:00Z");
    const store = createEditStore({ dataRoot: root, now: () => clock });
    await store.editLayout({ op: "panel-hidden", id: "hero", hidden: true });
    clock = new Date("2026-12-24T09:00:00Z");
    await store.editTool({ op: "note", id: "database", note: "Later edit" });
    expect(store.getState().nextUndo?.label).toContain("database");
    const undone = await store.undoLast();
    expect(undone.file).toBe(TOOLS_PREFS_REL_PATH);
  });

  it("lets older edits be undone after a blocked change is skipped", async () => {
    const root = makeTempWorkspace();
    const store = createEditStore({ dataRoot: root });
    await store.editLayout({ op: "panel-hidden", id: "hero", hidden: true });
    await store.editTool({ op: "note", id: "database", note: "Tool note" });
    const blockedId = store.getState().nextUndo!.id;
    writeFileSync(
      join(root, TOOLS_PREFS_REL_PATH),
      JSON.stringify({ version: 1, rows: { database: { note: "Edited outside" } } }),
      "utf8",
    );
    await expect(store.undoLast(blockedId)).rejects.toMatchObject({ code: "file_changed" });
    const skipped = await store.dismissBlockedUndo(blockedId);
    expect(skipped.dismissed).toContain("database");
    const undone = await store.undoLast();
    expect(undone.file).toBe(LAYOUT_REL_PATH);
  });

  it("refuses to skip a change that can still be undone", async () => {
    const root = makeTempWorkspace();
    const store = createEditStore({ dataRoot: root });
    await store.editLayout({ op: "panel-hidden", id: "hero", hidden: true });
    const id = store.getState().nextUndo!.id;
    await expect(store.dismissBlockedUndo(id)).rejects.toMatchObject({ code: "undo_available" });
  });

  it("refuses a data folder or history folder that is a junction or directory link", async () => {
    for (const linked of ["data", HISTORY_REL_DIR]) {
      const root = mkdtempSync(join(tmpdir(), "ca-edit-store-"));
      tempDirs.push(root);
      const outside = mkdtempSync(join(tmpdir(), "ca-edit-outside-"));
      tempDirs.push(outside);
      if (linked === "data") {
        symlinkSync(outside, join(root, "data"), "junction");
      } else {
        mkdirSync(join(root, "data"), { recursive: true });
        symlinkSync(outside, join(root, HISTORY_REL_DIR), "junction");
      }
      const store = createEditStore({ dataRoot: root });
      await expect(
        store.editLayout({ op: "panel-hidden", id: "hero", hidden: true }),
      ).rejects.toThrow(EditStoreError);
      expect(readdirSync(outside)).toEqual([]);
    }
  });
});
