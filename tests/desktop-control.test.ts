import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeHealth } from "../arsenal/src/desktop/health.ts";
import { resolveDesktopPaths } from "../arsenal/src/desktop/paths.ts";
import {
  ForeignPortError,
  getDesktopStatus,
  startManagedServer,
  StartupTimeoutError,
  stopManagedServer,
  WorkspaceMismatchError,
} from "../arsenal/src/desktop/server-control.ts";
import {
  acquireLauncherLock,
  readLauncherState,
  removeLauncherState,
  writeLauncherState,
} from "../arsenal/src/desktop/state.ts";

const TEST_TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_WORKSPACE = "abcdef0123456789abcdef0123456789";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ca-desktop-ctrl-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("probeHealth", () => {
  it("classifies free, ours, foreign, rejects redirects, and retries once on timeout", async () => {
    const connRefusedFetch: typeof fetch = async (_input, init) => {
      expect(init?.redirect).toBe("error");
      const err = new Error("fetch failed") as Error & { cause?: { code: string } };
      err.cause = { code: "ECONNREFUSED" };
      throw err;
    };
    expect(await probeHealth(7777, { fetchImpl: connRefusedFetch })).toEqual({ kind: "free" });

    let attempts = 0;
    const retryTimeoutFetch: typeof fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        const abortErr = new Error("aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      return new Response(
        JSON.stringify({
          ok: true,
          app: "career-arsenal",
          version: "0.1.0",
          instanceId: "inst-12345678",
          workspaceId: TEST_WORKSPACE,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const ours = await probeHealth(7777, { fetchImpl: retryTimeoutFetch });
    expect(ours.kind).toBe("ours");
    expect(attempts).toBe(2);

    const badPayloadFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: true, extra: "nope" }), { status: 200 });
    expect((await probeHealth(7777, { fetchImpl: badPayloadFetch })).kind).toBe("foreign");

    const http500Fetch: typeof fetch = async () => new Response("err", { status: 500 });
    expect((await probeHealth(7777, { fetchImpl: http500Fetch })).kind).toBe("foreign");
  });
});

describe("launcher state and single-instance lock", () => {
  it("writes atomically with 0600 permissions and rejects corrupt JSON", () => {
    const dir = makeTempDir();
    const stateFile = join(dir, ".arsenal", "launcher-state-7777.json");
    expect(readLauncherState(stateFile)).toEqual({ kind: "missing" });

    writeLauncherState(stateFile, {
      version: 1,
      pid: 4242,
      startedAt: "2026-12-24T12:00:00.000Z",
      instanceId: "inst-abcdef12",
      shutdownToken: TEST_TOKEN,
      port: 7777,
      dataRoot: dir,
      workspaceId: TEST_WORKSPACE,
    });
    const readBack = readLauncherState(stateFile);
    expect(readBack.kind).toBe("ok");
    if (process.platform !== "win32") {
      expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    }

    writeFileSync(stateFile, JSON.stringify({ version: 1, pid: 42, extra: true }), "utf8");
    expect(readLauncherState(stateFile)).toEqual({ kind: "corrupt" });

    removeLauncherState(stateFile);
    expect(existsSync(stateFile)).toBe(false);
  });

  it("recovers stale locks, does not break brand-new empty locks, and serializes waiters", async () => {
    const dir = makeTempDir();
    const lockFile = join(dir, ".arsenal", "launcher-7777.lock");
    writeLauncherState(join(dir, ".arsenal", "dummy.json"), {
      version: 1,
      pid: 1,
      startedAt: "2026-12-24T12:00:00.000Z",
      instanceId: "inst-abcdef12",
      shutdownToken: TEST_TOKEN,
      port: 7777,
      dataRoot: dir,
      workspaceId: TEST_WORKSPACE,
    });
    writeFileSync(
      lockFile,
      JSON.stringify({
        pid: 999999,
        acquiredAt: "2026-12-24T12:00:00.000Z",
        token: "stale-token-1234",
      }),
      "utf8",
    );

    const release = await acquireLauncherLock(lockFile, {
      isPidAliveFn: () => false,
    });
    expect(existsSync(lockFile)).toBe(true);

    let secondAcquired = false;
    const secondPromise = acquireLauncherLock(lockFile, {
      pollMs: 10,
      timeoutMs: 2_000,
      isPidAliveFn: () => true,
    }).then((rel2) => {
      secondAcquired = true;
      rel2();
    });

    await new Promise((r) => setTimeout(r, 35));
    expect(secondAcquired).toBe(false);
    release();
    await secondPromise;
    expect(secondAcquired).toBe(true);
  });
});

describe("startManagedServer, stopManagedServer, and getDesktopStatus", () => {
  it("starts a server, writes state, reuses matching workspace, and refuses mismatched workspace", async () => {
    const dir = makeTempDir();
    const paths = resolveDesktopPaths(dir, {}, "linux", dir, 7791);
    let probeCount = 0;
    const startRes = await startManagedServer(paths, {
      uuidFn: () => "inst-start-0001",
      tokenFn: () => TEST_TOKEN,
      spawnServerFn: () => ({ pid: 5555 }),
      isPidAliveFn: (pid) => pid === 5555,
      sleepFn: async () => {},
      probeHealthFn: async () => {
        probeCount += 1;
        if (probeCount === 1) return { kind: "free" };
        return {
          kind: "ours",
          health: {
            ok: true,
            app: "career-arsenal",
            version: "0.1.0",
            instanceId: "inst-start-0001",
            workspaceId: paths.workspaceId,
          },
        };
      },
    });
    expect(startRes.status).toBe("started");
    expect(readLauncherState(paths.stateFile).kind).toBe("ok");

    const reuseRes = await startManagedServer(paths, {
      probeHealthFn: async () => ({
        kind: "ours",
        health: {
          ok: true,
          app: "career-arsenal",
          version: "0.1.0",
          instanceId: "inst-start-0001",
          workspaceId: paths.workspaceId,
        },
      }),
    });
    expect(reuseRes.status).toBe("reused");

    await expect(
      startManagedServer(paths, {
        probeHealthFn: async () => ({
          kind: "ours",
          health: {
            ok: true,
            app: "career-arsenal",
            version: "0.1.0",
            instanceId: "inst-start-0001",
            workspaceId: "00000000000000000000000000000000",
          },
        }),
      }),
    ).rejects.toBeInstanceOf(WorkspaceMismatchError);

    const status = await getDesktopStatus(paths, {
      probeHealthFn: async () => ({
        kind: "ours",
        health: {
          ok: true,
          app: "career-arsenal",
          version: "0.1.0",
          instanceId: "inst-start-0001",
          workspaceId: paths.workspaceId,
        },
      }),
    });
    expect(status.state).toBe("running_managed");
  });

  it("refuses foreign ports and distinguishes early exit from startup timeout", async () => {
    const dir = makeTempDir();
    const paths = resolveDesktopPaths(dir, {}, "linux", dir, 7792);

    await expect(
      startManagedServer(paths, {
        probeHealthFn: async () => ({ kind: "foreign", reason: "HTTP 404" }),
      }),
    ).rejects.toBeInstanceOf(ForeignPortError);

    // Early child exit
    await expect(
      startManagedServer(paths, {
        uuidFn: () => "inst-early-0001",
        tokenFn: () => TEST_TOKEN,
        spawnServerFn: () => ({ pid: 7770 }),
        isPidAliveFn: () => false,
        sleepFn: async () => {},
        probeHealthFn: async () => ({ kind: "free" }),
      }),
    ).rejects.toThrow(/exited before responding/i);

    // Genuine timeout
    const killed: number[] = [];
    let clock = 1_000;
    await expect(
      startManagedServer(paths, {
        uuidFn: () => "inst-timeout-01",
        tokenFn: () => TEST_TOKEN,
        spawnServerFn: () => ({ pid: 7771 }),
        isPidAliveFn: () => true,
        killPidFn: (pid) => {
          killed.push(pid);
        },
        nowFn: () => clock,
        sleepFn: async () => {
          clock += 10_000;
        },
        startupTimeoutMs: 15_000,
        probeHealthFn: async () => ({ kind: "free" }),
      }),
    ).rejects.toBeInstanceOf(StartupTimeoutError);
    expect(killed).toEqual([7771]);
  });

  it("refuses unmanaged/mismatched/reused-PID stops and never blindly kills PID when shutdown fails", async () => {
    const dir = makeTempDir();
    const paths = resolveDesktopPaths(dir, {}, "linux", dir, 7793);
    const killed: number[] = [];

    // 1. No state file, server running -> unmanaged
    const unmanaged = await stopManagedServer(paths, {
      killPidFn: (pid) => killed.push(pid),
      probeHealthFn: async () => ({
        kind: "ours",
        health: { ok: true, app: "career-arsenal", version: "0.1.0", instanceId: "inst-manual-01" },
      }),
    });
    expect(unmanaged.status).toBe("refused_unmanaged");
    expect(killed).toEqual([]);

    // 2. State file exists, instanceId differs -> refused_mismatch
    writeLauncherState(paths.stateFile, {
      version: 1,
      pid: 8888,
      startedAt: "2026-12-24T12:00:00.000Z",
      instanceId: "inst-recorded-01",
      shutdownToken: TEST_TOKEN,
      port: 7793,
      dataRoot: paths.dataRoot,
      workspaceId: paths.workspaceId,
    });
    const mismatch = await stopManagedServer(paths, {
      killPidFn: (pid) => killed.push(pid),
      probeHealthFn: async () => ({
        kind: "ours",
        health: {
          ok: true,
          app: "career-arsenal",
          version: "0.1.0",
          instanceId: "inst-other-0002",
        },
      }),
    });
    expect(mismatch.status).toBe("refused_mismatch");
    expect(killed).toEqual([]);

    // 3. Shutdown endpoint fails -> stop_failed, state file retained, zero blind PID kills!
    const failedStop = await stopManagedServer(paths, {
      killPidFn: (pid) => killed.push(pid),
      fetchImpl: async () => new Response("denied", { status: 403 }),
      probeHealthFn: async () => ({
        kind: "ours",
        health: {
          ok: true,
          app: "career-arsenal",
          version: "0.1.0",
          instanceId: "inst-recorded-01",
        },
      }),
    });
    expect(failedStop.status).toBe("stop_failed");
    expect(killed).toEqual([]);
    expect(existsSync(paths.stateFile)).toBe(true);

    // 4. Port is free, PID 8888 alive (reused PID) -> clear state, NEVER kill!
    const stale = await stopManagedServer(paths, {
      isPidAliveFn: () => true,
      killPidFn: (pid) => killed.push(pid),
      probeHealthFn: async () => ({ kind: "free" }),
    });
    expect(stale.status).toBe("stale_cleared");
    expect(killed).toEqual([]);
    expect(existsSync(paths.stateFile)).toBe(false);
  });

  it("stops a matching managed server gracefully with private shutdownToken", async () => {
    const dir = makeTempDir();
    const paths = resolveDesktopPaths(dir, {}, "linux", dir, 7794);
    writeLauncherState(paths.stateFile, {
      version: 1,
      pid: 9001,
      startedAt: "2026-12-24T12:00:00.000Z",
      instanceId: "inst-graceful-01",
      shutdownToken: TEST_TOKEN,
      port: 7794,
      dataRoot: paths.dataRoot,
      workspaceId: paths.workspaceId,
    });

    let shutdownCalled = false;
    let alive = true;

    const stopRes = await stopManagedServer(paths, {
      isPidAliveFn: () => alive,
      sleepFn: async () => {},
      fetchImpl: async (input, init) => {
        expect(String(input)).toBe("http://127.0.0.1:7794/api/desktop/shutdown");
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("error");
        const body = JSON.parse(String(init?.body)) as {
          instanceId: string;
          shutdownToken: string;
        };
        expect(body.instanceId).toBe("inst-graceful-01");
        expect(body.shutdownToken).toBe(TEST_TOKEN);
        shutdownCalled = true;
        alive = false;
        return new Response(JSON.stringify({ ok: true, stopping: true }), { status: 200 });
      },
      probeHealthFn: async () =>
        shutdownCalled
          ? { kind: "free" }
          : {
              kind: "ours",
              health: {
                ok: true,
                app: "career-arsenal",
                version: "0.1.0",
                instanceId: "inst-graceful-01",
              },
            },
    });

    expect(stopRes.status).toBe("stopped");
    expect(shutdownCalled).toBe(true);
    expect(existsSync(paths.stateFile)).toBe(false);
  });
});
