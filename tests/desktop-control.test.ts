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
} from "../arsenal/src/desktop/server-control.ts";
import {
  acquireLauncherLock,
  readLauncherState,
  removeLauncherState,
  writeLauncherState,
} from "../arsenal/src/desktop/state.ts";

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
  it("classifies free, ours, and foreign listeners strictly", async () => {
    const connRefusedFetch: typeof fetch = async () => {
      const err = new Error("fetch failed") as Error & { cause?: { code: string } };
      err.cause = { code: "ECONNREFUSED" };
      throw err;
    };
    expect(await probeHealth(7777, { fetchImpl: connRefusedFetch })).toEqual({ kind: "free" });

    const oursFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          ok: true,
          app: "career-arsenal",
          version: "0.1.0",
          instanceId: "inst-12345678",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const ours = await probeHealth(7777, { fetchImpl: oursFetch });
    expect(ours.kind).toBe("ours");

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
    const stateFile = join(dir, ".arsenal", "launcher-state.json");
    expect(readLauncherState(stateFile)).toEqual({ kind: "missing" });

    writeLauncherState(stateFile, {
      version: 1,
      pid: 4242,
      startedAt: "2026-12-24T12:00:00.000Z",
      instanceId: "inst-abcdef12",
      port: 7777,
      dataRoot: dir,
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

  it("recovers stale locks and serializes concurrent acquisitions", async () => {
    const dir = makeTempDir();
    const lockFile = join(dir, ".arsenal", "launcher.lock");
    writeLauncherState(join(dir, ".arsenal", "dummy.json"), {
      version: 1,
      pid: 1,
      startedAt: "2026-12-24T12:00:00.000Z",
      instanceId: "inst-abcdef12",
      port: 7777,
      dataRoot: dir,
    });
    writeFileSync(
      lockFile,
      JSON.stringify({ pid: 999999, acquiredAt: "2026-12-24T12:00:00.000Z" }),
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
  it("starts a server, writes state, and reuses an already running instance", async () => {
    const dir = makeTempDir();
    const paths = resolveDesktopPaths(dir, {}, "linux", dir, 7791);
    let probeCount = 0;
    const startRes = await startManagedServer(paths, {
      uuidFn: () => "inst-start-0001",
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
        },
      }),
    });
    expect(reuseRes.status).toBe("reused");

    const status = await getDesktopStatus(paths, {
      probeHealthFn: async () => ({
        kind: "ours",
        health: {
          ok: true,
          app: "career-arsenal",
          version: "0.1.0",
          instanceId: "inst-start-0001",
        },
      }),
    });
    expect(status.state).toBe("running_managed");
  });

  it("refuses foreign ports and kills only its own child on startup timeout", async () => {
    const dir = makeTempDir();
    const paths = resolveDesktopPaths(dir, {}, "linux", dir, 7792);

    await expect(
      startManagedServer(paths, {
        probeHealthFn: async () => ({ kind: "foreign", reason: "HTTP 404" }),
      }),
    ).rejects.toBeInstanceOf(ForeignPortError);

    const killed: number[] = [];
    let clock = 1_000;
    await expect(
      startManagedServer(paths, {
        uuidFn: () => "inst-timeout-01",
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

  it("refuses to stop unmanaged servers, mismatched instances, foreign ports, or reused PIDs", async () => {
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
      port: 7793,
      dataRoot: paths.dataRoot,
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

    // 3. State file exists, port is free, PID 8888 is alive (OS reused PID!) -> clear state, NEVER kill!
    const stale = await stopManagedServer(paths, {
      isPidAliveFn: () => true,
      killPidFn: (pid) => killed.push(pid),
      probeHealthFn: async () => ({ kind: "free" }),
    });
    expect(stale.status).toBe("stale_cleared");
    expect(killed).toEqual([]);
    expect(existsSync(paths.stateFile)).toBe(false);
  });

  it("stops a matching managed server gracefully via POST /api/desktop/shutdown", async () => {
    const dir = makeTempDir();
    const paths = resolveDesktopPaths(dir, {}, "linux", dir, 7794);
    writeLauncherState(paths.stateFile, {
      version: 1,
      pid: 9001,
      startedAt: "2026-12-24T12:00:00.000Z",
      instanceId: "inst-graceful-01",
      port: 7794,
      dataRoot: paths.dataRoot,
    });

    let shutdownCalled = false;
    let alive = true;
    const killed: number[] = [];

    const stopRes = await stopManagedServer(paths, {
      isPidAliveFn: () => alive,
      killPidFn: (pid) => killed.push(pid),
      sleepFn: async () => {},
      fetchImpl: async (input, init) => {
        expect(String(input)).toBe("http://127.0.0.1:7794/api/desktop/shutdown");
        expect(init?.method).toBe("POST");
        const body = JSON.parse(String(init?.body)) as { instanceId: string };
        expect(body.instanceId).toBe("inst-graceful-01");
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
    expect(killed).toEqual([]);
    expect(existsSync(paths.stateFile)).toBe(false);
  });
});
