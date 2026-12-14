import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const capture = fileURLToPath(new URL("../arsenal/scripts/capture-web-batch.cjs", import.meta.url));

describe("web batch capture", () => {
  it("writes the full child output when that batch exits 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "arsenal-capture-"));
    const log = join(dir, "batch.txt");
    const marker = "full-assertion-text";
    const script = `
      const { execFileSync } = require("node:child_process");
      try {
        execFileSync(process.execPath, ["-e", "process.stdout.write(process.argv[1]); process.exit(1)", ${JSON.stringify(marker)}, "--test", "web/tests/lib/x.test.mjs"], { encoding: "utf8" });
      } catch (error) {}
    `;
    const result = spawnSync(process.execPath, ["-e", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_OPTIONS: `--require ${capture}`,
        CAREER_ARSENAL_WEB_BATCH_LOG: log,
      },
    });
    expect(result.status).toBe(0);
    expect(readFileSync(log, "utf8")).toContain(marker);
  });
});
