import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

export const upstreamConfigSchema = z.object({
  remoteName: z.string().regex(/^[A-Za-z0-9._-]+$/),
  remoteUrl: z.string().url(),
  tagPrefix: z.string().min(1),
  engineDir: z.string().min(1),
  versionFile: z.string().min(1),
  prBase: z.literal("main"),
  prTitlePrefix: z.string().min(1),
});

export type UpstreamConfig = z.infer<typeof upstreamConfigSchema>;

export function loadUpstreamConfig(root: string): UpstreamConfig {
  const raw: unknown = JSON.parse(
    readFileSync(resolve(root, "arsenal/upstream.config.json"), "utf8"),
  );
  return upstreamConfigSchema.parse(raw);
}

export function readRecordedVersion(root: string, config: UpstreamConfig): string {
  return readFileSync(resolve(root, config.versionFile), "utf8").trim();
}
