import { resolve } from "node:path";
import { RealDataRootError, seedDemo } from "../src/seed-demo.ts";
import { repoRootFromImport } from "../src/paths.ts";

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

const root = repoRootFromImport(import.meta.url);
const dir = resolve(root, argValue("--dir") ?? "demo");
const force = process.argv.includes("--force");

try {
  const written = seedDemo(dir, resolve(root, "engine"), force ? { force: true } : {});
  console.log(`Wrote ${written.length} demo files to ${dir}`);
} catch (error) {
  if (error instanceof RealDataRootError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
