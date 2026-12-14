import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

export const knownEngineFailureSchema = z.object({
  file: z.string().min(1),
  os: z.enum(["win32", "linux", "darwin"]),
  signature: z.string().min(1),
  reason: z.string().min(1),
  upstream: z.string().url(),
});

export const knownEngineFailuresSchema = z.object({
  failures: z.array(knownEngineFailureSchema),
});

export type KnownEngineFailure = z.infer<typeof knownEngineFailureSchema>;

export function loadKnownEngineFailures(root: string): KnownEngineFailure[] {
  const path = resolve(root, "arsenal/known-engine-failures.json");
  if (!existsSync(path)) return [];
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  return knownEngineFailuresSchema.parse(raw).failures;
}

export function formatKnownEngineFailures(failures: readonly KnownEngineFailure[]): string {
  const lines = ["Known engine failures accepted only for the listed machine and error text:"];
  for (const failure of failures) {
    lines.push(`- ${failure.file} on ${failure.os} when the error contains "${failure.signature}"`);
    lines.push(`  ${failure.reason}`);
    lines.push(`  ${failure.upstream}`);
  }
  if (failures.length === 0) lines.push("- none");
  return lines.join("\n");
}
