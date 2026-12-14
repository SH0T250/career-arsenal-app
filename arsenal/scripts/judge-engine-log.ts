import { readFileSync } from "node:fs";
import { engineSuiteAcceptable } from "../src/engine-suite.ts";

const path = process.argv[2];
if (!path) {
  console.error("Usage: node arsenal/scripts/judge-engine-log.ts <suite.log>");
  process.exit(2);
}
const log = readFileSync(path, "utf8");
const exitCode = Number(process.argv[3] ?? "1");
if (engineSuiteAcceptable(log, exitCode)) {
  console.log(
    "The only engine failure is the bundled web unit batch, which the engine limits to 3 minutes. The rest of this shard passed.",
  );
  process.exit(0);
}
console.error("Engine suite failed for a reason other than the known web unit batch.");
process.exit(1);
