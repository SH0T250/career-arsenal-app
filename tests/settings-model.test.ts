import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  ACCENTS,
  DEFAULT_ACCENT,
  DEFAULT_SETTINGS,
  MAX_SETTINGS_LENGTH,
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

const BAD_INPUTS: readonly unknown[] = [
  null,
  undefined,
  "",
  "not json",
  "[]",
  "null",
  "42",
  '"blue"',
  "{}",
  '{"accent":"unknown"}',
  '{"accent":"Ice"}',
  '{"accent":123}',
  '{"__proto__":{"accent":"red"}}',
  '{"constructor":{"prototype":{"accent":"red"}}}',
];

function runBootScript(storage: { getItem(key: string): unknown } | "throw-getter"): string | null {
  const bootSource = readPublic("js/boot.js");
  let applied: string | null = null;
  const win: Record<string, unknown> = {};
  if (storage === "throw-getter") {
    Object.defineProperty(win, "localStorage", {
      get() {
        throw new Error("localStorage access denied");
      },
    });
  } else {
    win.localStorage = storage;
  }
  const sandbox = {
    window: win,
    document: {
      documentElement: {
        setAttribute(name: string, value: string) {
          if (name === "data-accent") applied = value;
        },
      },
    },
  };
  runInNewContext(bootSource, sandbox, { filename: "boot.js" });
  return applied;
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

  it.each(BAD_INPUTS.map((raw) => [raw]))("falls back to Mint for %j", (raw) => {
    expect(parseSettings(raw)).toEqual({ accent: "mint" });
  });

  it("enforces the character length cap at exactly MAX_SETTINGS_LENGTH", () => {
    expect(MAX_SETTINGS_LENGTH).toBe(512);
    const prefix = '{"accent":"ice","pad":"';
    const suffix = '"}';
    const atCap = prefix + "a".repeat(MAX_SETTINGS_LENGTH - prefix.length - suffix.length) + suffix;
    const overCap =
      prefix + "a".repeat(MAX_SETTINGS_LENGTH - prefix.length - suffix.length + 1) + suffix;
    expect(atCap.length).toBe(MAX_SETTINGS_LENGTH);
    expect(overCap.length).toBe(MAX_SETTINGS_LENGTH + 1);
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

describe("boot.js execution parity with settings-model.js", () => {
  it("applies every valid accent when executed directly in node:vm", () => {
    for (const id of accentIds()) {
      const store = fakeStorage({ [STORAGE_KEY]: serializeSettings({ accent: id }) });
      expect(runBootScript(store), id).toBe(id);
    }
  });

  it.each(BAD_INPUTS.map((raw) => [raw]))("falls back to Mint in boot.js for %j", (raw) => {
    const applied = runBootScript({ getItem: () => raw });
    expect(applied).toBe("mint");
  });

  it("enforces the exact MAX_SETTINGS_LENGTH cap in boot.js", () => {
    const prefix = '{"accent":"red","pad":"';
    const suffix = '"}';
    const atCap = prefix + "a".repeat(MAX_SETTINGS_LENGTH - prefix.length - suffix.length) + suffix;
    const overCap =
      prefix + "a".repeat(MAX_SETTINGS_LENGTH - prefix.length - suffix.length + 1) + suffix;
    expect(runBootScript(fakeStorage({ [STORAGE_KEY]: atCap }))).toBe("red");
    expect(runBootScript(fakeStorage({ [STORAGE_KEY]: overCap }))).toBe("mint");
  });

  it("falls back to Mint when localStorage throws on getter or getItem", () => {
    expect(runBootScript("throw-getter")).toBe("mint");
    expect(runBootScript(throwingStorage())).toBe("mint");
  });

  it("declares the exact same VALID_ACCENTS list in boot.js as settings-model.js (two-way parity)", () => {
    const bootSource = readPublic("js/boot.js");
    const match = /VALID_ACCENTS\s*=\s*(\[[^\]]+\])/.exec(bootSource);
    expect(match).not.toBeNull();
    const bootIds = runInNewContext(match?.[1] ?? "[]", {}) as unknown[];
    expect(bootIds).toEqual(accentIds());
  });

  it("rejects an inherited accent property on Object.prototype in both boot.js and parseSettings", () => {
    // Positive control: prove polluting the isolated sandbox prototype reaches JSON.parse("{}").
    expect(runInNewContext('Object.prototype.accent = "red"; JSON.parse("{}").accent;', {})).toBe(
      "red",
    );

    const bootSource = readPublic("js/boot.js");
    let applied: string | null = null;
    const sandbox = {
      window: { localStorage: fakeStorage({ [STORAGE_KEY]: "{}" }) },
      document: {
        documentElement: {
          setAttribute(name: string, value: string) {
            if (name === "data-accent") applied = value;
          },
        },
      },
    };
    // Pollute only the isolated vm sandbox's Object.prototype, never Node's global Object.prototype.
    runInNewContext(`Object.prototype.accent = "red";\n${bootSource}`, sandbox, {
      filename: "boot-proto.js",
    });
    expect(applied).toBe("mint");

    // Exercise parseSettings's own-property check in an isolated vm context too.
    const modelSource = readPublic("js/settings-model.js").replace(/^export /gm, "");
    const parsedAccent = runInNewContext(
      `Object.prototype.accent = "red";\n${modelSource}\nparseSettings("{}").accent;`,
      {},
      { filename: "model-proto.js" },
    );
    expect(parsedAccent).toBe("mint");
  });
});
