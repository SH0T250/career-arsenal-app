import { describe, expect, it } from "vitest";
import { engineSuiteAcceptable } from "../arsenal/src/engine-suite.ts";

const webLine =
  "  • test-all.mjs\n      web pdf write-scope unit suites failed (killed: SIGTERM) (run: node --test web/tests/lib/example.test.mjs)";

describe("engine suite log", () => {
  it("accepts a clean run", () => {
    expect(engineSuiteAcceptable("Results: 10 passed, 0 failed", 0)).toBe(true);
  });

  it("accepts a shard whose only failure is the bundled web batch", () => {
    const log = `── What failed (1 in 1 place), and how to rerun just that ──\n${webLine}\n📊 Results: 100 passed, 1 failed`;
    expect(engineSuiteAcceptable(log, 1)).toBe(true);
  });

  it("rejects a shard that also fails another suite", () => {
    const log = `── What failed (2 in 2 places), and how to rerun just that ──\n${webLine}\n      tests/reply-watch.test.mjs: node:test suite failed (exit 1)\n📊 Results: 100 passed, 2 failed`;
    expect(engineSuiteAcceptable(log, 1)).toBe(false);
  });

  it("rejects a failure it does not recognize", () => {
    const log = "── What failed ──\n      something else broke\n📊 Results: 1 failed";
    expect(engineSuiteAcceptable(log, 1)).toBe(false);
  });
});
