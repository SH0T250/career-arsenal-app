import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeHealth } from "../arsenal/src/desktop/health.ts";
import { resolveDesktopPaths } from "../arsenal/src/desktop/paths.ts";
import { healthResponseSchema } from "../arsenal/src/desktop/schema.ts";
import {
  ForeignPortError,
  getDesktopStatus,
  startManagedServer,
  stopManagedServer,
} from "../arsenal/src/desktop/server-control.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer } from "../arsenal/src/server/app.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { LOOPBACK_HOST } from "../arsenal/src/server/security.ts";

const TEST_TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const WRONG_TOKEN = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

const repoRoot = repoRootFromImport(import.meta.url);
const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeDemoCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), "ca-desktop-int-"));
  tempDirs.push(dir);
  cpSync(resolve(repoRoot, "demo"), join(dir, "workspace"), { recursive: true });
  return join(dir, "workspace");
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.once("error", rejectPort);
    srv.listen(0, LOOPBACK_HOST, () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => rejectPort(new Error("Could not allocate port.")));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) rejectPort(err);
        else resolvePort(port);
      });
    });
  });
}

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("health identity and POST /api/desktop/shutdown route", () => {
  it("does not expose shutdown route when shutdownToken is not configured (npm start)", async () => {
    const srv = await startServer({
      port: 0,
      staticDir: resolve(repoRoot, "arsenal", "public"),
      routes: appRoutes(repoRoot, {
        desktop: {
          instanceId: "inst-manual-check-01",
          version: "0.1.0",
        },
      }),
    });
    closers.push(() => srv.close());

    const res = await fetch(`${srv.url}/api/desktop/shutdown`, {
      method: "POST",
      headers: {
        Origin: srv.url,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ instanceId: "inst-manual-check-01", shutdownToken: TEST_TOKEN }),
    });
    expect(res.status).toBe(404);
  });

  it("returns strict health identity (never leaking shutdownToken) and enforces shutdown auth", async () => {
    let shutdownCount = 0;
    const srv = await startServer({
      port: 0,
      staticDir: resolve(repoRoot, "arsenal", "public"),
      routes: appRoutes(repoRoot, {
        desktop: {
          instanceId: "inst-route-check-01",
          version: "0.1.0",
          shutdownToken: TEST_TOKEN,
          onShutdown: () => {
            shutdownCount += 1;
          },
        },
      }),
    });
    closers.push(() => srv.close());

    const healthRes = await fetch(`${srv.url}/api/health`);
    expect(healthRes.status).toBe(200);
    const rawHealth = await healthRes.text();
    expect(rawHealth).not.toContain(TEST_TOKEN);
    const health = healthResponseSchema.parse(JSON.parse(rawHealth));
    expect(health).toEqual({
      ok: true,
      app: "career-arsenal",
      version: "0.1.0",
      instanceId: "inst-route-check-01",
    });

    // Missing X-Dashboard header -> 403
    const noHeader = await fetch(`${srv.url}/api/desktop/shutdown`, {
      method: "POST",
      headers: { Origin: srv.url, "Content-Type": "application/json" },
      body: JSON.stringify({ instanceId: "inst-route-check-01", shutdownToken: TEST_TOKEN }),
    });
    expect(noHeader.status).toBe(403);

    // Wrong Origin -> 403
    const badOrigin = await fetch(`${srv.url}/api/desktop/shutdown`, {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ instanceId: "inst-route-check-01", shutdownToken: TEST_TOKEN }),
    });
    expect(badOrigin.status).toBe(403);

    // Extra field rejected by Zod .strict() -> 400
    const badBody = await fetch(`${srv.url}/api/desktop/shutdown`, {
      method: "POST",
      headers: { Origin: srv.url, "X-Dashboard": "1", "Content-Type": "application/json" },
      body: JSON.stringify({
        instanceId: "inst-route-check-01",
        shutdownToken: TEST_TOKEN,
        force: true,
      }),
    });
    expect(badBody.status).toBe(400);

    // Wrong shutdownToken -> 403
    const wrongToken = await fetch(`${srv.url}/api/desktop/shutdown`, {
      method: "POST",
      headers: { Origin: srv.url, "X-Dashboard": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ instanceId: "inst-route-check-01", shutdownToken: WRONG_TOKEN }),
    });
    expect(wrongToken.status).toBe(403);
    expect(shutdownCount).toBe(0);

    // Wrong instanceId -> 403
    const wrongId = await fetch(`${srv.url}/api/desktop/shutdown`, {
      method: "POST",
      headers: { Origin: srv.url, "X-Dashboard": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ instanceId: "inst-wrong-value-99", shutdownToken: TEST_TOKEN }),
    });
    expect(wrongId.status).toBe(403);
    expect(shutdownCount).toBe(0);

    // Matching instanceId + shutdownToken -> 200 and triggers shutdown callback
    const ok = await fetch(`${srv.url}/api/desktop/shutdown`, {
      method: "POST",
      headers: { Origin: srv.url, "X-Dashboard": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ instanceId: "inst-route-check-01", shutdownToken: TEST_TOKEN }),
    });
    expect(ok.status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(shutdownCount).toBe(1);
  });
});

describe("real launcher lifecycle integration", () => {
  it("starts, reuses, reports status, and cleanly stops a real server on a demo copy", async () => {
    const workspace = makeDemoCopy();
    const port = await allocateFreePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CAREER_OPS_ROOT: workspace,
      PORT: String(port),
    };
    const paths = resolveDesktopPaths(repoRoot, env, process.platform, tmpdir(), port);

    closers.push(async () => {
      await stopManagedServer(paths, { env });
    });

    const startRes = await startManagedServer(paths, { env });
    expect(startRes.status).toBe("started");
    expect(existsSync(paths.stateFile)).toBe(true);

    const status = await getDesktopStatus(paths, { env });
    expect(status.state).toBe("running_managed");

    const reuseRes = await startManagedServer(paths, { env });
    expect(reuseRes.status).toBe("reused");

    const stopRes = await stopManagedServer(paths, { env });
    expect(stopRes.status).toBe("stopped");
    expect(existsSync(paths.stateFile)).toBe(false);

    const afterProbe = await probeHealth(port);
    expect(afterProbe).toEqual({ kind: "free" });
  }, 30_000);

  it("refuses a port held by a foreign HTTP listener without disturbing it", async () => {
    const workspace = makeDemoCopy();
    const foreignServer: Server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("foreign-service");
    });
    await new Promise<void>((resolveListen) => {
      foreignServer.listen(0, LOOPBACK_HOST, () => resolveListen());
    });
    closers.push(
      () =>
        new Promise<void>((resolveClose) => {
          foreignServer.close(() => resolveClose());
        }),
    );

    const addr = foreignServer.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address.");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CAREER_OPS_ROOT: workspace,
      PORT: String(addr.port),
    };
    const paths = resolveDesktopPaths(repoRoot, env, process.platform, tmpdir(), addr.port);

    await expect(startManagedServer(paths, { env })).rejects.toBeInstanceOf(ForeignPortError);

    const stillUp = await fetch(`http://${LOOPBACK_HOST}:${addr.port}/`);
    expect(stillUp.status).toBe(200);
    expect(await stillUp.text()).toBe("foreign-service");
  });
});
