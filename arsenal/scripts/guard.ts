import { loadGuardConfig, scanRepository } from "../src/guard.ts";
import { repoRootFromImport } from "../src/paths.ts";

const root = repoRootFromImport(import.meta.url);
const config = loadGuardConfig(root);
const findings = scanRepository(root, config);
if (findings.length === 0) {
  console.log("Guard passed.");
  process.exit(0);
}
for (const finding of findings) {
  console.error(`${finding.path}:${finding.line} ${finding.rule}: ${finding.detail}`);
}
console.error(`${findings.length} guard finding(s).`);
process.exit(1);
