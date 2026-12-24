import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { canonical, databasePath } from "../db/database.ts";
import { loadConfig } from "../server/config.ts";
import { LOOPBACK_HOST } from "../server/security.ts";

export interface DesktopPaths {
  readonly repoRoot: string;
  readonly engineDir: string;
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly port: number;
  readonly url: string;
  readonly appUrl: string;
  readonly stateDir: string;
  readonly stateFile: string;
  readonly lockFile: string;
  readonly logFile: string;
  readonly browserProfileDir: string;
  readonly defaultShortcutDir: string;
  readonly iconIcoPath: string;
  readonly iconPngPath: string;
}

/**
 * Deterministic, path-free fingerprint of a workspace data root so health checks
 * can verify workspace identity without exposing raw filesystem paths.
 */
export function computeWorkspaceId(dataRoot: string): string {
  let normalized: string;
  try {
    normalized = canonical(dataRoot);
  } catch {
    normalized = resolve(dataRoot);
  }
  const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
  return createHash("sha256").update(key, "utf8").digest("hex").slice(0, 32);
}

export function resolveBrowserProfileDir(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || join(homeDir, "AppData", "Local");
    return join(localAppData, "CareerArsenalApp");
  }
  if (platform === "darwin") {
    return join(homeDir, "Library", "Application Support", "CareerArsenalApp");
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(homeDir, ".config");
  return join(xdgConfig, "career-arsenal-app");
}

export function resolveDefaultShortcutDir(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string {
  if (platform === "win32") {
    return join(homeDir, "Desktop");
  }
  if (platform === "darwin") {
    return join(homeDir, "Desktop");
  }
  const xdgData = env.XDG_DATA_HOME?.trim() || join(homeDir, ".local", "share");
  return join(xdgData, "applications");
}

/**
 * Resolves all launcher paths using the same workspace and port rules as serve.ts.
 * State and lock files are scoped per port inside the ignored .arsenal/ directory,
 * never inside engine/.
 */
export function resolveDesktopPaths(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
  portOverride?: number,
): DesktopPaths {
  const effectiveEnv: NodeJS.ProcessEnv =
    portOverride !== undefined ? { ...env, PORT: String(portOverride) } : env;
  const config = loadConfig(effectiveEnv, repoRoot);
  const dbFile = databasePath({ dataRoot: config.dataRoot, engineDir: config.engineDir });
  const stateDir = dirname(dbFile);
  const url = `http://${LOOPBACK_HOST}:${config.port}`;
  return {
    repoRoot: resolve(repoRoot),
    engineDir: config.engineDir,
    dataRoot: config.dataRoot,
    workspaceId: computeWorkspaceId(config.dataRoot),
    port: config.port,
    url,
    appUrl: `${url}/#overview`,
    stateDir,
    stateFile: join(stateDir, `launcher-state-${config.port}.json`),
    lockFile: join(stateDir, `launcher-${config.port}.lock`),
    logFile: join(stateDir, `launcher-${config.port}.log`),
    browserProfileDir: resolveBrowserProfileDir(platform, env, homeDir),
    defaultShortcutDir: resolveDefaultShortcutDir(platform, env, homeDir),
    iconIcoPath: resolve(repoRoot, "arsenal", "assets", "icons", "career-arsenal.ico"),
    iconPngPath: resolve(repoRoot, "arsenal", "assets", "icons", "career-arsenal-256.png"),
  };
}
