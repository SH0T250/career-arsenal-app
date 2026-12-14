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
      // Browsers leave :80 out of Host and Origin, so the exact-port checks would refuse every page.
      .refine((port) => port !== 80, "PORT 80 is not supported, pick another port such as 7777")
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
 * The engine's order, so the dashboard and the engine read one folder:
 * CAREER_OPS_ROOT, then CAREER_OPS_DATA_DIR, then the marker file in the
 * engine directory (ignored when unreadable or blank, as the engine does),
 * then the engine directory. Relative values resolve from the engine directory.
 *
 * A supported subset of engine/path-resolver.mjs, not a copy. The engine has
 * two more rules. It refuses an explicit root (either variable or the marker)
 * inside a Claude Code plugin install wherever the engine runs, and it falls
 * back to a home folder only when it runs from a plugin install itself. This
 * app runs from a git checkout, so the fallback cannot apply. The refusal is
 * left out because PR 1 does not use dataRoot yet: serve.ts never passes it on.
 * shortcut: add the refusal when a route first reads or writes under dataRoot.
 */
export function resolveDataRoot(env: z.infer<typeof envSchema>, engineDir: string): string {
  const explicit = env.CAREER_OPS_ROOT ?? env.CAREER_OPS_DATA_DIR;
  if (explicit) return resolve(engineDir, explicit);
  const marker = resolve(engineDir, DATA_ROOT_MARKER);
  if (existsSync(marker)) {
    let named = "";
    try {
      named = readFileSync(marker, "utf8").trim();
    } catch {
      // Unreadable marker: ignored, like the engine. Its error message would print the full path.
    }
    if (named) return resolve(engineDir, named);
  }
  return engineDir;
}

export function loadConfig(rawEnv: NodeJS.ProcessEnv, repoRoot: string): ServerConfig {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    // Name the variable and our rule only. Never echo the value back.
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
    const portRule = parsed.error.issues.find((issue) => issue.code === "custom")?.message;
    throw new Error(
      `Invalid environment setting: ${names.join(", ")}.${portRule ? ` ${portRule}.` : ""} See .env.example.`,
    );
  }
  const engineDir = resolve(repoRoot, "engine");
  return {
    port: parsed.data.PORT,
    dataRoot: resolveDataRoot(parsed.data, engineDir),
    engineDir,
    staticDir: resolve(repoRoot, "arsenal", "public"),
  };
}
