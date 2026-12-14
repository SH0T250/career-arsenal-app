import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { engineSuiteAcceptable } from "../arsenal/src/engine-suite.ts";
import { loadKnownEngineFailures } from "../arsenal/src/known-engine-failures.ts";
import { findRepoRoot } from "../arsenal/src/paths.ts";

const header = "── What failed (1 in 1 place), and how to rerun just that ──";
const timeoutLine =
  "      web pdf write-scope unit suites failed (killed: SIGTERM) (run: node --test web/tests/lib/example.test.mjs)";
const exitLine =
  "      web pdf write-scope unit suites failed (run: node --test web/tests/lib/example.test.mjs) (exit 1)";

describe("engine suite log", () => {
  it("accepts a clean run", () => {
    expect(engineSuiteAcceptable("Results: 10 passed, 0 failed", 0)).toBe(true);
  });

  it("accepts only a timeout of the bundled web batch when it is the sole failure", () => {
    const log = [
      header,
      "  • test-all.mjs",
      timeoutLine,
      "      rerun: node test-all.mjs",
      "==================================================",
      "📊 Results: 100 passed, 1 failed, 2 warnings",
    ].join("\n");
    expect(engineSuiteAcceptable(log, 1)).toBe(true);
  });

  it("rejects an ordinary exit 1 from the web batch", () => {
    const log = `${header}\n  • test-all.mjs\n${exitLine}\nResults: 100 passed, 1 failed`;
    expect(engineSuiteAcceptable(log, 1)).toBe(false);
  });

  it("rejects a timeout when another inline failure is in the recap", () => {
    const log = `${header}\n  • test-all.mjs\n${timeoutLine}\n      canonical status list drifted\nResults: 100 passed, 1 failed`;
    expect(engineSuiteAcceptable(log, 1)).toBe(false);
  });

  it("rejects a timeout when the results count more than one failure", () => {
    const log = `${header}\n${timeoutLine}\nResults: 100 passed, 2 failed`;
    expect(engineSuiteAcceptable(log, 1)).toBe(false);
  });

  it("rejects a discovered suite failure", () => {
    const log = `${header}\n      tests/reply-watch.test.mjs: node:test suite failed (exit 1)\nResults: 100 passed, 1 failed`;
    expect(engineSuiteAcceptable(log, 1)).toBe(false);
  });

  it("rejects a failure it does not recognize", () => {
    const log = `${header}\n      something else broke\nResults: 1 failed`;
    expect(engineSuiteAcceptable(log, 1)).toBe(false);
  });

  it("accepts a listed Windows environment failure and still rejects a different error on that file", () => {
    const root = findRepoRoot(fileURLToPath(new URL(".", import.meta.url)));
    const known = loadKnownEngineFailures(root);
    const dash = String.fromCharCode(0x2014);
    const mark = String.fromCharCode(0x274c);
    const left = ["care", "er"].join("");
    const right = ["op", "s"].join("");
    const tempName = [left, right, "reply-watch-abc"].join("-");
    const failed = `node:test suite failed (exit 1)`;
    const busy = [
      header,
      "  • tests/reply-watch.test.mjs",
      `      tests\\reply-watch.test.mjs ${dash} ${failed}`,
      "      rerun: node test-all.mjs --only reply-watch.test.mjs",
      "==================================================",
      "📊 Results: 100 passed, 1 failed, 2 warnings",
      `${mark} tests\\reply-watch.test.mjs ${dash} ${failed}`,
      `        error: "EBUSY: resource busy or locked, rmdir 'D:\\\\a\\\\_temp\\\\tmp\\\\${tempName}'"`,
    ].join("\n");
    expect(engineSuiteAcceptable(busy, 1, { platform: "win32", known })).toBe(true);
    expect(engineSuiteAcceptable(busy, 1, { platform: "linux", known })).toBe(false);
    const other = busy.replace(
      "EBUSY: resource busy or locked, rmdir",
      "Expected values to be strictly equal",
    );
    expect(engineSuiteAcceptable(other, 1, { platform: "win32", known })).toBe(false);
    const slow = [
      header,
      "  • tests/render-lint-tokenizer.test.mjs",
      `      tests\\render-lint-tokenizer.test.mjs ${dash} ${failed}`,
      "📊 Results: 10 passed, 1 failed",
      `${mark} tests\\render-lint-tokenizer.test.mjs ${dash} ${failed}`,
      "        +   '13662 ms: <p>example'",
    ].join("\n");
    expect(engineSuiteAcceptable(slow, 1, { platform: "win32", known })).toBe(true);
    const mismatch = slow.replace("13662 ms: <p>example", "actual html tags");
    expect(engineSuiteAcceptable(mismatch, 1, { platform: "win32", known })).toBe(false);
  });
});
