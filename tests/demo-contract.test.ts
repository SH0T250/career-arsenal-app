import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateDemoWorkspace } from "../arsenal/src/demo-contract.ts";
import { findRepoRoot } from "../arsenal/src/paths.ts";

const root = findRepoRoot(fileURLToPath(new URL(".", import.meta.url)));

describe("demo data contract", () => {
  it("parses the fictional demo with the engine's own readers", () => {
    const issues = validateDemoWorkspace(resolve(root, "demo"), resolve(root, "engine"));
    expect(issues).toEqual([]);
  });
});

describe("license notice", () => {
  it("keeps the upstream MIT notice in NOTICE and the new copyright line in LICENSE", () => {
    const ours = readFileSync(resolve(root, "LICENSE"), "utf8");
    const notice = readFileSync(resolve(root, "NOTICE"), "utf8");
    const engine = readFileSync(resolve(root, "engine/LICENSE"), "utf8");
    const engineCopyright = "Copyright (c) 2026 Santiago Fernández de Valderrama";
    const engineHash = createHash("sha256").update(engine).digest("hex");
    expect(engineHash).toBe("51989d2589b2aa87ca6cbb253391bcb476a21cbafdc71eea4410548538510870");
    expect(engine).toContain("Copyright (c) 2026 Santiago Fernández de Valderrama");
    expect(engine).not.toContain("SH0T250");
    expect(ours).toContain("Copyright (c) 2026 SH0T250");
    expect(ours).toContain("Permission is hereby granted, free of charge");
    expect(ours).not.toContain("\u2014");
    // GitHub detects the license from LICENSE alone, so it must hold one MIT text.
    expect(ours.trimEnd()).toBe(
      engine.replace(engineCopyright, "Copyright (c) 2026 SH0T250").trimEnd(),
    );
    expect(ours).not.toContain(engineCopyright);
    expect(notice).toContain(engineCopyright);
    expect(notice.trimEnd().endsWith(engine.trimEnd())).toBe(true);
  });
});
