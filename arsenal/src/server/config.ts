import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

/** The one place that reads the environment for the server. */

export const DEFAULT_PORT = 7777;

/** Marker file the engine also reads: its trimmed text names the data root. */
export const DATA_ROOT_MARKER = ".career-ops-data";

/** Subdirectories under Claude Code's plugins root that Claude Code overwrites on updates. */
const PLUGIN_COPY_SUBDIRS = ["cache", "marketplaces", "synced"] as const;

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
 * Thrown when an explicit data root (environment variable or marker file)
 * resolves inside a Claude Code plugin install copy, which Claude Code replaces
 * on plugin updates. Never includes the raw filesystem path in its message.
 */
export class UnsafeDataRootError extends Error {
  readonly code = "CAREER_OPS_UNSAFE_DATA_ROOT";
  readonly source: string;

  constructor(source: string) {
    super(
      `${source} points inside a Claude Code plugin install, which Claude Code replaces on updates. Set it to a folder outside ~/.claude/plugins.`,
    );
    this.name = "UnsafeDataRootError";
    this.source = source;
  }
}

function claudePluginsRoots(env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  const cacheDir = env.CLAUDE_CODE_PLUGIN_CACHE_DIR?.trim();
  if (cacheDir) roots.push(resolve(cacheDir));
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  roots.push(join(configDir ? resolve(configDir) : join(homedir(), ".claude"), "plugins"));
  return roots;
}

function realSpelling(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    // Path does not exist yet: resolve its nearest existing ancestor.
  }
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return null;
    missing.unshift(basename(current));
    current = parent;
    try {
      return join(realpathSync.native(current), ...missing);
    } catch {
      // Keep walking up.
    }
  }
}

function spellings(path: string): string[] {
  const out = [resolve(path)];
  const real = realSpelling(path);
  if (real) out.push(real);
  return process.platform === "win32" ? out.map((entry) => entry.toLowerCase()) : out;
}

function isWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** True when `dir` lands inside a Claude Code plugin install copy. */
export function isPluginInstallCopy(dir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const candidates = spellings(dir);
  return claudePluginsRoots(env).some((root) =>
    PLUGIN_COPY_SUBDIRS.some((sub) => {
      const parents = spellings(join(root, sub));
      return candidates.some((candidate) => parents.some((parent) => isWithin(candidate, parent)));
    }),
  );
}

function assertSafeExplicitRoot(root: string, source: string, env: NodeJS.ProcessEnv): string {
  if (isPluginInstallCopy(root, env)) throw new UnsafeDataRootError(source);
  return root;
}

/**
 * The engine's order, so the dashboard and the engine read one folder:
 * CAREER_OPS_ROOT, then CAREER_OPS_DATA_DIR, then the marker file in the
 * engine directory (ignored when unreadable or blank, as the engine does),
 * then the engine directory. Relative values resolve from the engine directory.
 *
 * Explicit roots pointing inside a Claude Code plugin install copy are refused
 * so user files are never written where plugin updates would wipe them.
 */
export function resolveDataRoot(
  env: z.infer<typeof envSchema>,
  engineDir: string,
  pluginEnv: NodeJS.ProcessEnv = process.env,
): string {
  if (env.CAREER_OPS_ROOT) {
    return assertSafeExplicitRoot(
      resolve(engineDir, env.CAREER_OPS_ROOT),
      "CAREER_OPS_ROOT",
      pluginEnv,
    );
  }
  if (env.CAREER_OPS_DATA_DIR) {
    return assertSafeExplicitRoot(
      resolve(engineDir, env.CAREER_OPS_DATA_DIR),
      "CAREER_OPS_DATA_DIR",
      pluginEnv,
    );
  }
  const marker = resolve(engineDir, DATA_ROOT_MARKER);
  if (existsSync(marker)) {
    let named = "";
    try {
      named = readFileSync(marker, "utf8").trim();
    } catch {
      // Unreadable marker: ignored, like the engine. Its error message would print the full path.
    }
    if (named) {
      return assertSafeExplicitRoot(resolve(engineDir, named), DATA_ROOT_MARKER, pluginEnv);
    }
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
    dataRoot: resolveDataRoot(parsed.data, engineDir, rawEnv),
    engineDir,
    staticDir: resolve(repoRoot, "arsenal", "public"),
  };
}
