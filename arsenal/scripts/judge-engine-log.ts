import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { engineSuiteAcceptable } from "../src/engine-suite.ts";
import { loadKnownEngineFailures } from "../src/known-engine-failures.ts";

const path = process.argv[2];
if (!path) {
  console.error("Usage: node arsenal/scripts/judge-engine-log.ts <suite.log>");
  process.exit(2);
}
const log = readFileSync(path, "utf8");
const exitCode = Number(process.argv[3] ?? "1");
const root = fileURLToPath(new URL("../..", import.meta.url));
const known = loadKnownEngineFailures(root);
if (engineSuiteAcceptable(log, exitCode, { platform: process.platform, known })) {
  console.log(
    "Engine suite failures are only the web unit batch timeout, or a listed environment failure. The rest of this shard passed.",
  );
  process.exit(0);
}
console.error(
  "Engine suite failed for a reason other than the web unit batch timeout or a listed environment failure.",
);
process.exit(1);
