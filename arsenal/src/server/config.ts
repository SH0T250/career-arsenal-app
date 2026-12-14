import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

/** The one place that reads the environment for the server. */

export const DEFAULT_PORT = 7777;

/** Marker file the engine also reads: its trimmed text names the data root. */
export const DATA_ROOT_MARKER = ".career-ops-data";

const blankToUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

export const envSchema = z.object({
  PORT: z.preprocess(
    blankToUndefined,
    z
      .string()
      .trim()
      .regex(/^\d{1,5}$/, "PORT must be a whole number")
      .transform(Number)
      .pipe(z.number().int().min(1).max(65535))
      .default(DEFAULT_PORT),
  ),
  CAREER_OPS_ROOT: z.preprocess(blankToUndefined, z.string().trim().optional()),
  CAREER_OPS_DATA_DIR: z.preprocess(blankToUndefined, z.string().trim().optional()),
});

export interface ServerConfig {
  port: number;
  dataRoot: string;
  engineDir: string;
  staticDir: string;
}

/**
 * Same rule as the engine, so the dashboard and the engine read one folder:
 * CAREER_OPS_ROOT, then CAREER_OPS_DATA_DIR, then the marker file in the
 * engine directory, then the engine directory. Relative values resolve from
 * the engine directory.
 */
export function resolveDataRoot(env: z.infer<typeof envSchema>, engineDir: string): string {
  const explicit = env.CAREER_OPS_ROOT ?? env.CAREER_OPS_DATA_DIR;
  if (explicit) return resolve(engineDir, explicit);
  const marker = resolve(engineDir, DATA_ROOT_MARKER);
  if (existsSync(marker)) {
    const named = readFileSync(marker, "utf8").trim();
    if (named) return resolve(engineDir, named);
  }
  return engineDir;
}

export function loadConfig(rawEnv: NodeJS.ProcessEnv, repoRoot: string): ServerConfig {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    // Name the variable only. Never echo the value back.
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
    throw new Error(`Invalid environment setting: ${names.join(", ")}. See .env.example.`);
  }
  const engineDir = resolve(repoRoot, "engine");
  return {
    port: parsed.data.PORT,
    dataRoot: resolveDataRoot(parsed.data, engineDir),
    engineDir,
    staticDir: resolve(repoRoot, "arsenal", "public"),
  };
}
