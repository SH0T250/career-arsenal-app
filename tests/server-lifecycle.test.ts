import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { PortInUseError, sendJson, startServer } from "../arsenal/src/server/app.ts";
import { findRepoRoot } from "../arsenal/src/paths.ts";
import { openSocket, rawRequest } from "./http-client.ts";

const root = findRepoRoot(fileURLToPath(new URL(".", import.meta.url)));
const staticDir = mkdtempSync(join(tmpdir(), "arsenal-life-"));
afterAll(() => rmSync(staticDir, { recursive: true, force: true }));

/** A server with one route that waits until release() is called. */
async function slowServer() {
  let release = (): void => undefined;
  const gate = new Promise<void>((done) => (release = done));
  let started = (): void => undefined;
  const inFlight = new Promise<void>((done) => (started = done));
  const server = await startServer({
    port: 0,
    staticDir,
    routes: [
      {
        method: "GET",
        path: "/api/slow",
        handler: async (_req, res) => {
          started();
          await gate;
          sendJson(res, 200, { ok: true });
        },
      },
    ],
  });
  return { server, inFlight, release };
}

describe("graceful shutdown", () => {
  it("finishes an open request, refuses new connections, then resolves", async () => {
    const { server, inFlight, release } = await slowServer();
    const slow = rawRequest(server.port, { path: "/api/slow" });
    await inFlight;
    const closed = server.close();
    await expect(rawRequest(server.port)).rejects.toThrow(/ECONNREFUSED|ECONNRESET/);
    release();
    expect((await slow).status).toBe(200);
    await closed;
  });

  it("answers 503 to a request that arrives on a kept connection during the drain", async () => {
    const { server, inFlight, release } = await slowServer();
    const host = `Host: 127.0.0.1:${server.port}\r\n`;
    const socket = openSocket(server.port);
    socket.write(`GET /api/slow HTTP/1.1\r\n${host}\r\n`);
    await inFlight;
    const closed = server.close();
    // Same socket, already accepted: Node still dispatches this one after close() starts.
    socket.write(`GET /api/health HTTP/1.1\r\n${host}\r\n`);
    await new Promise((done) => setTimeout(done, 50));
    release();
    await socket.closed;
    expect(socket.text()).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(socket.text()).toContain("HTTP/1.1 503 Service Unavailable");
    expect(socket.text()).toContain('"code":"shutting_down"');
    await closed;
  });

  it("returns the same promise when close is called twice", async () => {
    const server = await startServer({ port: 0, staticDir });
    const first = server.close();
    expect(server.close()).toBe(first);
    await Promise.all([first, server.close()]);
  });

  it("logs a runtime server error instead of swallowing it in the startup handler", async () => {
    const server = await startServer({ port: 0, staticDir });
    const logged: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void logged.push(...args);
    try {
      server.server.emit("error", Object.assign(new Error("/private/path"), { code: "EMFILE" }));
    } finally {
      console.error = original;
      await server.close();
    }
    expect(logged).toEqual(["Server error: EMFILE"]);
  });
});

describe("time limits", () => {
  it("sets header, request, and idle limits", async () => {
    const server = await startServer({ port: 0, staticDir });
    try {
      expect(server.server.headersTimeout).toBe(10_000);
      expect(server.server.requestTimeout).toBe(30_000);
      expect(server.server.timeout).toBe(60_000);
    } finally {
      await server.close();
    }
  });

  it("drops a client that stops sending", async () => {
    const server = await startServer({ port: 0, staticDir, idleTimeoutMs: 200 });
    try {
      const socket = openSocket(server.port);
      socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n`);
      const outcome = await Promise.race([
        socket.closed.then(() => "closed"),
        new Promise((done) => setTimeout(() => done("still open"), 2000)),
      ]);
      socket.destroy();
      expect(outcome).toBe("closed");
    } finally {
      await server.close();
    }
  });
});

describe("port in use", () => {
  it("rejects with a clear message", async () => {
    const first = await startServer({ port: 0, staticDir });
    try {
      const second = startServer({ port: first.port, staticDir });
      await expect(second).rejects.toBeInstanceOf(PortInUseError);
      await expect(second).rejects.toThrow(/already in use/);
    } finally {
      await first.close();
    }
  });
});

/** npm's own script, so the test runs the real `npm start` without a shell in between. */
const npmCli = [
  process.env.npm_execpath ?? "",
  join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
  join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
].find((path) => path.endsWith("npm-cli.js") && existsSync(path));

/** Runs `npm start` with a port and collects its output until it exits or prints `until`. */
function npmStart(port: number, until?: RegExp) {
  const child = spawn(process.execPath, [npmCli ?? "", "start"], {
    cwd: root,
    // Its own process group outside Windows, so a signal reaches npm and the server like Ctrl+C does.
    detached: process.platform !== "win32",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT: String(port) },
  });
  let output = "";
  const ready = new Promise<void>((done, fail) => {
    const onData = (chunk: Buffer): void => {
      output += chunk.toString("utf8");
      if (until?.test(output)) done();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", () => (until ? fail(new Error(output)) : done()));
  });
  const exited = new Promise<number | null>((done) => child.on("exit", done));
  const signal = (name: NodeJS.Signals): void => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, name);
    } catch {
      // Already gone: it finished draining before this signal.
    }
  };
  /** Ends npm and the server under it, whatever state they are in. */
  const reap = (): void => {
    if (child.pid === undefined || child.exitCode !== null) return;
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  };
  return { ready, exited, signal, reap, output: () => output };
}

/** Starts `npm start` on a free port, retrying if another program takes the port first. */
async function startOnFreePort() {
  for (let attempt = 0; ; attempt++) {
    const probe = await startServer({ port: 0, staticDir });
    const port = probe.port;
    await probe.close();
    const run = npmStart(port, /running at http:\/\/127\.0\.0\.1:\d+/);
    try {
      await run.ready;
      return { run, port };
    } catch (error) {
      run.reap();
      if (attempt < 3 && run.output().includes("already in use")) continue;
      throw error;
    }
  }
}

describe.skipIf(!npmCli)("npm start", () => {
  it("serves on loopback", async () => {
    const { run, port } = await startOnFreePort();
    try {
      const health = await rawRequest(port, { path: "/api/health" });
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toEqual({ ok: true });
    } finally {
      run.reap();
    }
  });

  // Windows has no catchable SIGTERM: a kill there ends the process at once.
  it.skipIf(process.platform === "win32")(
    "drains on SIGTERM, ignores a second one, and exits 0",
    async () => {
      const { run, port } = await startOnFreePort();
      const slowClient = openSocket(port);
      try {
        // Half a request keeps the drain open until the grace period ends.
        slowClient.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
        await new Promise((done) => setTimeout(done, 100));
        run.signal("SIGTERM");
        await expect.poll(run.output).toContain("finishing open requests");
        run.signal("SIGTERM");
        expect(await run.exited).toBe(0);
        expect(run.output()).toContain("Stopped.");
      } finally {
        slowClient.destroy();
        run.reap();
      }
    },
    15_000,
  );

  it("exits with the address-in-use message", async () => {
    const taken = await startServer({ port: 0, staticDir });
    const run = npmStart(taken.port);
    try {
      expect(await run.exited).toBe(1);
      expect(run.output()).toContain(`Port ${taken.port} on 127.0.0.1 is already in use`);
    } finally {
      run.reap();
      await taken.close();
    }
  });
});
