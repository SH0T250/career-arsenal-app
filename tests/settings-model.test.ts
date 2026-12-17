import { describe, expect, it } from "vitest";
import {
  ACCENTS,
  DEFAULT_ACCENT,
  DEFAULT_SETTINGS,
  MAX_SETTINGS_BYTES,
  STORAGE_KEY,
  accentIds,
  clearSettings,
  isAccentId,
  loadSettings,
  normalizeAccent,
  parseSettings,
  saveSettings,
  serializeSettings,
} from "../arsenal/public/js/settings-model.js";
import { readPublic } from "./shell-paths.ts";

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string): string | null {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
    },
    removeItem(key: string): void {
      map.delete(key);
    },
    dump(): Record<string, string> {
      return Object.fromEntries(map);
    },
  };
}

function throwingStorage() {
  return {
    getItem(): string | null {
      throw new Error("storage blocked");
    },
    setItem(): void {
      throw new Error("quota exceeded");
    },
    removeItem(): void {
      throw new Error("storage blocked");
    },
  };
}

describe("accent list and validation", () => {
  it("lists all six War Room accents with Mint as default, frozen", () => {
    expect(accentIds()).toEqual(["mint", "ice", "amber", "silver", "red", "blue"]);
    expect(DEFAULT_ACCENT).toBe("mint");
    expect(DEFAULT_SETTINGS).toEqual({ accent: "mint" });
    expect(Object.isFrozen(ACCENTS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_SETTINGS)).toBe(true);
    for (const option of ACCENTS) {
      expect(Object.isFrozen(option)).toBe(true);
      expect(option.label.length).toBeGreaterThan(0);
      expect(option.description.length).toBeGreaterThan(0);
    }
  });

  it("validates exact accent ids and falls back to Mint for anything else", () => {
    for (const id of accentIds()) {
      expect(isAccentId(id)).toBe(true);
      expect(normalizeAccent(id)).toBe(id);
    }
    for (const bad of ["", "Mint", "MINT", "neon", "purple", "__proto__", "toString", null, 42]) {
      expect(isAccentId(bad)).toBe(false);
      expect(normalizeAccent(bad)).toBe("mint");
    }
  });
});

describe("parseSettings and serializeSettings", () => {
  it("round-trips every valid accent", () => {
    for (const id of accentIds()) {
      const json = serializeSettings({ accent: id });
      expect(parseSettings(json)).toEqual({ accent: id });
    }
  });

  it.each([
    [null],
    [undefined],
    [""],
    ["not json"],
    ["[]"],
    ["null"],
    ["42"],
    ['"blue"'],
    ["{}"],
    ['{"accent":"unknown"}'],
    ['{"accent":"Ice"}'],
    ['{"accent":123}'],
    ['{"__proto__":{"accent":"red"}}'],
    ['{"constructor":{"prototype":{"accent":"red"}}}'],
  ])("falls back to Mint for %j", (raw) => {
    expect(parseSettings(raw)).toEqual({ accent: "mint" });
  });

  it("enforces the byte length cap at exactly MAX_SETTINGS_BYTES", () => {
    expect(MAX_SETTINGS_BYTES).toBe(512);
    const prefix = '{"accent":"ice","pad":"';
    const suffix = '"}';
    const atCap = prefix + "a".repeat(MAX_SETTINGS_BYTES - prefix.length - suffix.length) + suffix;
    const overCap =
      prefix + "a".repeat(MAX_SETTINGS_BYTES - prefix.length - suffix.length + 1) + suffix;
    expect(atCap.length).toBe(MAX_SETTINGS_BYTES);
    expect(overCap.length).toBe(MAX_SETTINGS_BYTES + 1);
    expect(parseSettings(atCap)).toEqual({ accent: "ice" });
    expect(parseSettings(overCap)).toEqual({ accent: "mint" });
  });
});

describe("storage helpers", () => {
  it("loads, saves and clears settings in storage", () => {
    const store = fakeStorage();
    expect(loadSettings(store)).toEqual({ accent: "mint" });

    const saved = saveSettings(store, { accent: "blue" });
    expect(saved).toEqual({ ok: true, settings: { accent: "blue" } });
    expect(store.dump()).toEqual({ [STORAGE_KEY]: '{"accent":"blue"}' });
    expect(loadSettings(store)).toEqual({ accent: "blue" });

    expect(clearSettings(store)).toBe(true);
    expect(store.dump()).toEqual({});
    expect(loadSettings(store)).toEqual({ accent: "mint" });
  });

  it("falls back safely when storage is missing or throws", () => {
    expect(loadSettings(null)).toEqual({ accent: "mint" });
    expect(loadSettings(undefined)).toEqual({ accent: "mint" });
    expect(loadSettings(throwingStorage())).toEqual({ accent: "mint" });

    expect(saveSettings(null, { accent: "red" })).toEqual({
      ok: false,
      settings: { accent: "red" },
    });
    expect(saveSettings(throwingStorage(), { accent: "amber" })).toEqual({
      ok: false,
      settings: { accent: "amber" },
    });

    expect(clearSettings(null)).toBe(false);
    expect(clearSettings(throwingStorage())).toBe(false);
  });
});

describe("boot.js alignment with settings-model.js", () => {
  it("uses the same storage key, cap, default and accent list as settings-model.js", () => {
    const boot = readPublic("js/boot.js");
    expect(boot).toContain(`STORAGE_KEY = "${STORAGE_KEY}"`);
    expect(boot).toContain(`MAX_BYTES = ${MAX_SETTINGS_BYTES}`);
    expect(boot).toContain(`DEFAULT_ACCENT = "${DEFAULT_ACCENT}"`);
    const listMatch = /VALID_ACCENTS\s*=\s*\[([^\]]+)\]/.exec(boot);
    expect(listMatch).not.toBeNull();
    const bootIds = [...(listMatch?.[1] ?? "").matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
    expect(bootIds).toEqual(accentIds());
  });
});
