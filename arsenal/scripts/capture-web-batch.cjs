/* eslint-disable @typescript-eslint/no-require-imports, no-undef */
/**
 * Loaded with NODE_OPTIONS=--require on the Ubuntu engine job.
 * The suite clips a failed child's log. This keeps the full output of the
 * one child that runs every web unit test, so a later failure can be read.
 */
const { execFileSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");

const destination = process.env.CAREER_ARSENAL_WEB_BATCH_LOG;
if (destination) {
  const original = execFileSync;
  require("node:child_process").execFileSync = function captureWebBatch(file, args) {
    const list = Array.isArray(args) ? args.map((arg) => String(arg)) : [];
    const webBatch =
      list.includes("--test") &&
      list.some((arg) => arg.includes("web/tests/lib") || arg.includes("web\\tests\\lib"));
    if (!webBatch) return original.apply(this, arguments);
    try {
      const result = original.apply(this, arguments);
      writeFileSync(destination, `status 0\n${result ?? ""}`);
      return result;
    } catch (error) {
      const stdout = error && error.stdout != null ? String(error.stdout) : "";
      const stderr = error && error.stderr != null ? String(error.stderr) : "";
      const status = error && error.status != null ? error.status : "";
      const signal = error && error.signal != null ? error.signal : "";
      const code = error && error.code != null ? error.code : "";
      writeFileSync(
        destination,
        `status ${status}\nsignal ${signal}\ncode ${code}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}\n`,
      );
      throw error;
    }
  };
}
