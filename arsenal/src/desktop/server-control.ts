import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DASHBOARD_HEADER, LOOPBACK_HOST } from "../server/security.ts";
import { probeHealth, type PortProbeResult } from "./health.ts";
import {
  formatEarlyExit,
  formatForeignPort,
  formatInstanceMismatchRefused,
  formatNotRunning,
  formatServerReused,
  formatServerStarted,
  formatServerStopped,
  formatStaleStateCleared,
  formatStartupTimeout,
  formatStopFailed,
  formatUnmanagedServerRunning,
  formatWorkspaceMismatch,
} from "./messages.ts";
import type { DesktopPaths } from "./paths.ts";
import { LAUNCHER_STATE_VERSION, type HealthResponse, type LauncherState } from "./schema.ts";
import {
  acquireLauncherLock,
  ensurePrivateDir,
  isPidAlive,
  readLauncherState,
  removeLauncherState,
  writeLauncherState,
} from "./state.ts";

export class ForeignPortError extends Error {
  readonly port: number;
  constructor(port: number, reason?: string) {
    super(formatForeignPort(port, reason));
    this.name = "ForeignPortError";
    this.port = port;
  }
}

export class WorkspaceMismatchError extends Error {
  readonly port: number;
  constructor(port: number) {
    super(formatWorkspaceMismatch(port));
    this.name = "WorkspaceMismatchError";
    this.port = port;
  }
}

export class StartupTimeoutError extends Error {
  readonly port: number;
  readonly earlyExit: boolean;
  constructor(port: number, logTail: string, earlyExit = false) {
    super(earlyExit ? formatEarlyExit(port, logTail) : formatStartupTimeout(port, logTail));
    this.name = "StartupTimeoutError";
    this.port = port;
    this.earlyExit = earlyExit;
  }
}

export interface SpawnedServerHandle {
  readonly pid: number | undefined;
}

export interface ServerControlDeps {
  readonly probeHealthFn?: (port: number) => Promise<PortProbeResult>;
  readonly fetchImpl?: typeof fetch;
  readonly isPidAliveFn?: (pid: number) => boolean;
  readonly killPidFn?: (pid: number, signal?: NodeJS.Signals | number) => void;
  readonly spawnServerFn?: (opts: {
    repoRoot: string;
    port: number;
    instanceId: string;
    shutdownToken: string;
    logFile: string;
    env: NodeJS.ProcessEnv;
  }) => SpawnedServerHandle;
  readonly sleepFn?: (ms: number) => Promise<void>;
  readonly nowFn?: () => number;
  readonly uuidFn?: () => string;
  readonly tokenFn?: () => string;
  readonly startupTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export type StartOutcome =
  | {
      readonly status: "started";
      readonly url: string;
      readonly appUrl: string;
      readonly pid: number;
      readonly health: HealthResponse;
      readonly message: string;
    }
  | {
      readonly status: "reused";
      readonly url: string;
      readonly appUrl: string;
      readonly health: HealthResponse;
      readonly message: string;
    };

export type StopOutcome =
  | { readonly status: "stopped"; readonly message: string }
  | { readonly status: "stop_failed"; readonly message: string }
  | { readonly status: "not_running"; readonly message: string }
  | { readonly status: "stale_cleared"; readonly message: string }
  | { readonly status: "refused_unmanaged"; readonly message: string }
  | { readonly status: "refused_mismatch"; readonly message: string }
  | { readonly status: "refused_foreign"; readonly message: string };

export type DesktopStatusReport =
  | {
      readonly state: "running_managed";
      readonly port: number;
      readonly url: string;
      readonly pid: number;
      readonly instanceId: string;
      readonly version: string;
    }
  | {
      readonly state: "running_unmanaged";
      readonly port: number;
      readonly url: string;
      readonly instanceId: string;
      readonly version: string;
    }
  | { readonly state: "stopped"; readonly port: number }
  | { readonly state: "stale_state"; readonly port: number; readonly pid: number }
  | { readonly state: "foreign_port"; readonly port: number; readonly reason: string };

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolveWait) => setTimeout(resolveWait, ms));
}

function defaultKillPid(pid: number, signal?: NodeJS.Signals | number): void {
  if (signal !== undefined) {
    process.kill(pid, signal);
  } else {
    process.kill(pid);
  }
}

function defaultGenerateToken(): string {
  return randomBytes(32).toString("hex");
}

export function readLogTail(logFile: string, maxLines = 20): string {
  try {
    const content = readFileSync(logFile, "utf8");
    const lines = content.split(/\r?\n/).filter((line) => line.length > 0);
    return lines.slice(-maxLines).join("\n");
  } catch {
    return "";
  }
}

function defaultSpawnServer(opts: {
  repoRoot: string;
  port: number;
  instanceId: string;
  shutdownToken: string;
  logFile: string;
  env: NodeJS.ProcessEnv;
}): SpawnedServerHandle {
  const serveScript = resolve(opts.repoRoot, "arsenal", "scripts", "serve.ts");
  const logFd = openSync(opts.logFile, "a", 0o600);
  try {
    const child = spawn(process.execPath, [serveScript], {
      cwd: opts.repoRoot,
      detached: true,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...opts.env,
        PORT: String(opts.port),
        CAREER_ARSENAL_INSTANCE_ID: opts.instanceId,
        CAREER_ARSENAL_SHUTDOWN_TOKEN: opts.shutdownToken,
      },
    });
    // Attach an error handler so async spawn failures never become uncaught exceptions.
    child.on("error", () => {});
    child.unref();
    return { pid: child.pid };
  } finally {
    closeSync(logFd);
  }
}

export async function requestGracefulShutdown(
  port: number,
  instanceId: string,
  shutdownToken: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 3_000,
): Promise<{ readonly ok: boolean; readonly status?: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const origin = `http://${LOOPBACK_HOST}:${port}`;
    const res = await fetchImpl(`${origin}/api/desktop/shutdown`, {
      method: "POST",
      redirect: "error",
      headers: {
        Origin: origin,
        [DASHBOARD_HEADER]: "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ instanceId, shutdownToken }),
      signal: controller.signal,
    });
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

export async function startManagedServer(
  paths: DesktopPaths,
  deps: ServerControlDeps = {},
): Promise<StartOutcome> {
  const probe =
    deps.probeHealthFn ??
    ((p: number) => probeHealth(p, deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const aliveCheck = deps.isPidAliveFn ?? isPidAlive;
  const killPid = deps.killPidFn ?? defaultKillPid;
  const spawnServer = deps.spawnServerFn ?? defaultSpawnServer;
  const sleep = deps.sleepFn ?? defaultSleep;
  const now = deps.nowFn ?? (() => Date.now());
  const uuid = deps.uuidFn ?? randomUUID;
  const generateToken = deps.tokenFn ?? defaultGenerateToken;
  const startupTimeoutMs = deps.startupTimeoutMs ?? 30_000;
  const pollIntervalMs = deps.pollIntervalMs ?? 500;
  const env = deps.env ?? process.env;

  const release = await acquireLauncherLock(paths.lockFile, {
    now,
    isPidAliveFn: aliveCheck,
  });

  try {
    const initial = await probe(paths.port);
    if (initial.kind === "ours") {
      if (initial.health.workspaceId !== paths.workspaceId) {
        throw new WorkspaceMismatchError(paths.port);
      }
      return {
        status: "reused",
        url: paths.url,
        appUrl: paths.appUrl,
        health: initial.health,
        message: formatServerReused(paths.url),
      };
    }
    if (initial.kind === "foreign") {
      throw new ForeignPortError(paths.port, initial.reason);
    }

    const existing = readLauncherState(paths.stateFile);
    if (
      existing.kind === "corrupt" ||
      (existing.kind === "ok" && !aliveCheck(existing.state.pid))
    ) {
      removeLauncherState(paths.stateFile);
    }

    ensurePrivateDir(paths.stateDir);
    const expectedInstanceId = uuid();
    const shutdownToken = generateToken();
    const startedAt = new Date(now()).toISOString();
    const handle = spawnServer({
      repoRoot: paths.repoRoot,
      port: paths.port,
      instanceId: expectedInstanceId,
      shutdownToken,
      logFile: paths.logFile,
      env,
    });

    if (!handle.pid || handle.pid <= 0) {
      throw new Error("Could not spawn the Career Arsenal server process.");
    }

    const deadline = now() + startupTimeoutMs;
    while (now() < deadline) {
      const check = await probe(paths.port);
      if (check.kind === "ours" && check.health.instanceId === expectedInstanceId) {
        const state: LauncherState = {
          version: LAUNCHER_STATE_VERSION,
          pid: handle.pid,
          startedAt,
          instanceId: expectedInstanceId,
          shutdownToken,
          port: paths.port,
          dataRoot: paths.dataRoot,
          workspaceId: paths.workspaceId,
        };
        try {
          writeLauncherState(paths.stateFile, state);
        } catch (writeError) {
          // Shut down the newly spawned server and wait briefly for exit so it is not left unmanaged.
          const rb = await requestGracefulShutdown(
            paths.port,
            expectedInstanceId,
            shutdownToken,
            fetchImpl,
          );
          if (rb.ok) {
            const rbDeadline = now() + 3_000;
            while (now() < rbDeadline) {
              if (!aliveCheck(handle.pid)) break;
              await sleep(100);
            }
          }
          throw writeError;
        }
        return {
          status: "started",
          url: paths.url,
          appUrl: paths.appUrl,
          pid: handle.pid,
          health: check.health,
          message: formatServerStarted(paths.url, handle.pid),
        };
      }
      if (check.kind === "foreign") {
        if (aliveCheck(handle.pid)) {
          try {
            killPid(handle.pid);
          } catch {
            // Ignore cleanup failure.
          }
        }
        throw new ForeignPortError(paths.port, check.reason);
      }
      if (!aliveCheck(handle.pid)) {
        throw new StartupTimeoutError(paths.port, readLogTail(paths.logFile), true);
      }
      await sleep(pollIntervalMs);
    }

    if (aliveCheck(handle.pid)) {
      try {
        killPid(handle.pid);
      } catch {
        // Ignore cleanup failure.
      }
    }
    throw new StartupTimeoutError(paths.port, readLogTail(paths.logFile), false);
  } finally {
    release();
  }
}

export async function stopManagedServer(
  paths: DesktopPaths,
  deps: ServerControlDeps = {},
): Promise<StopOutcome> {
  const probe =
    deps.probeHealthFn ??
    ((p: number) => probeHealth(p, deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const aliveCheck = deps.isPidAliveFn ?? isPidAlive;
  const sleep = deps.sleepFn ?? defaultSleep;
  const now = deps.nowFn ?? (() => Date.now());
  const shutdownTimeoutMs = deps.shutdownTimeoutMs ?? 10_000;
  const pollIntervalMs = deps.pollIntervalMs ?? 200;

  const release = await acquireLauncherLock(paths.lockFile, {
    now,
    isPidAliveFn: aliveCheck,
  });

  try {
    const stateResult = readLauncherState(paths.stateFile);
    const probeResult = await probe(paths.port);

    if (stateResult.kind !== "ok") {
      if (stateResult.kind === "corrupt") {
        removeLauncherState(paths.stateFile);
      }
      if (probeResult.kind === "ours") {
        return {
          status: "refused_unmanaged",
          message: formatUnmanagedServerRunning(paths.port),
        };
      }
      if (probeResult.kind === "foreign") {
        return {
          status: "refused_foreign",
          message: formatForeignPort(paths.port, probeResult.reason),
        };
      }
      return {
        status: "not_running",
        message: formatNotRunning(paths.port),
      };
    }

    const { state } = stateResult;

    if (state.port !== paths.port) {
      if (probeResult.kind === "ours") {
        return {
          status: "refused_unmanaged",
          message: formatUnmanagedServerRunning(paths.port),
        };
      }
      if (probeResult.kind === "foreign") {
        return {
          status: "refused_foreign",
          message: formatForeignPort(paths.port, probeResult.reason),
        };
      }
      return {
        status: "not_running",
        message: formatNotRunning(paths.port),
      };
    }

    if (probeResult.kind === "free") {
      // Never kill state.pid when the port is free: the OS may have reused that PID.
      removeLauncherState(paths.stateFile);
      return {
        status: "stale_cleared",
        message: formatStaleStateCleared(paths.port),
      };
    }

    if (probeResult.kind === "foreign") {
      return {
        status: "refused_foreign",
        message: formatForeignPort(paths.port, probeResult.reason),
      };
    }

    if (probeResult.health.instanceId !== state.instanceId) {
      return {
        status: "refused_mismatch",
        message: formatInstanceMismatchRefused(paths.port),
      };
    }

    // Request authenticated graceful shutdown over loopback; never fall back to blind PID kill.
    const shutdownRes = await requestGracefulShutdown(
      paths.port,
      state.instanceId,
      state.shutdownToken,
      fetchImpl,
    );
    if (!shutdownRes.ok) {
      return {
        status: "stop_failed",
        message: formatStopFailed(paths.port, state.pid),
      };
    }

    const deadline = now() + shutdownTimeoutMs;
    while (now() < deadline) {
      const check = await probe(paths.port);
      if (check.kind === "free" && !aliveCheck(state.pid)) {
        removeLauncherState(paths.stateFile);
        return {
          status: "stopped",
          message: formatServerStopped(paths.port),
        };
      }
      await sleep(pollIntervalMs);
    }

    // Keep state file intact when shutdown could not be confirmed.
    return {
      status: "stop_failed",
      message: formatStopFailed(paths.port, state.pid),
    };
  } finally {
    release();
  }
}

export async function getDesktopStatus(
  paths: DesktopPaths,
  deps: ServerControlDeps = {},
): Promise<DesktopStatusReport> {
  const probe =
    deps.probeHealthFn ??
    ((p: number) => probeHealth(p, deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}));

  const probeResult = await probe(paths.port);
  const stateResult = readLauncherState(paths.stateFile);

  if (probeResult.kind === "foreign") {
    return { state: "foreign_port", port: paths.port, reason: probeResult.reason };
  }

  if (probeResult.kind === "ours") {
    if (
      stateResult.kind === "ok" &&
      stateResult.state.instanceId === probeResult.health.instanceId &&
      stateResult.state.port === paths.port
    ) {
      return {
        state: "running_managed",
        port: paths.port,
        url: paths.url,
        pid: stateResult.state.pid,
        instanceId: probeResult.health.instanceId,
        version: probeResult.health.version,
      };
    }
    return {
      state: "running_unmanaged",
      port: paths.port,
      url: paths.url,
      instanceId: probeResult.health.instanceId,
      version: probeResult.health.version,
    };
  }

  if (stateResult.kind === "ok") {
    return { state: "stale_state", port: paths.port, pid: stateResult.state.pid };
  }

  return { state: "stopped", port: paths.port };
}
