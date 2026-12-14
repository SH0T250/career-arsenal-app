import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Walk up from a file or directory until the Career Arsenal package root. */
export function findRepoRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(resolve(dir, "package.json")) && existsSync(resolve(dir, "arsenal"))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("Could not find the Career Arsenal repository root.");
}

export function repoRootFromImport(importMetaUrl: string): string {
  return findRepoRoot(dirname(fileURLToPath(importMetaUrl)));
}
