import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  DEADLINE_CHECK_MS,
  PortInUseError,
  readJson,
  sendJson,
  startServer,
} from "../arsenal/src/server/app.ts";
import { findRepoRoot } from "../arsenal/src/paths.ts";
import { expectError, openSocket, parseResponses, rawRequest } from "./http-client.ts";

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
    const dispatched = new Promise<void>((done) =>
      server.server.on("request", (req: IncomingMessage) => {
        if (req.url === "/api/health") done();
      }),
    );
    const host = `Host: 127.0.0.1:${server.port}\r\n`;
    // Keep-alive: the client never asks to close, so a closed socket means the server closed it.
    const socket = openSocket(server.port);
    socket.write(`GET /api/slow HTTP/1.1\r\n${host}\r\n`);
    await inFlight;
    const closed = server.close();
    // Same socket, already accepted: Node still dispatches this one after close() starts.
    socket.write(`GET /api/health HTTP/1.1\r\n${host}\r\n`);
    await dispatched;
    release();
    await socket.closedWithin();
    const [first, second, ...rest] = parseResponses(socket.text());
    expect(first?.status).toBe(200);
    expect(rest).toEqual([]);
    if (second === undefined) throw new Error(`No second response: ${socket.text()}`);
    expectError(second, 503, "shutting_down");
    expect(second.headers.connection).toBe("close");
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
    try {
      // Only the runtime logger is left: the startup handler was removed after listening.
      expect(server.server.listenerCount("error")).toBe(1);
      console.error = (...args: unknown[]) => void logged.push(...args);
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
    const server = await startServer({ port: 0, staticDir, timeouts: { idleMs: 200 } });
    try {
      const socket = openSocket(server.port);
      socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n`);
      await socket.closedWithin(2000);
    } finally {
      await server.close();
    }
  });

  /**
   * Sends `head`, then more bytes every 50 ms so the idle limit never fires,
   * and returns how long the server took to close. Node sends a 408 first, but
   * Windows can drop it when the reset meets bytes still in flight, so only the
   * timing is checked.
   */
  async function timeToDeadline(port: number, head: string, trickle: string): Promise<number> {
    const socket = openSocket(port);
    const started = Date.now();
    socket.write(head);
    const timer = setInterval(() => socket.write(trickle), 50);
    try {
      await socket.closedWithin(DEADLINE_CHECK_MS + 3000);
    } finally {
      clearInterval(timer);
    }
    expect(socket.text()).toMatch(/^(HTTP\/1\.1 408 [\s\S]*)?$/);
    return Date.now() - started;
  }

  it("enforces the header deadline within one check interval", async () => {
    const server = await startServer({
      port: 0,
      staticDir,
      timeouts: { headersMs: 300, requestMs: 5000 },
    });
    try {
      const elapsed = await timeToDeadline(
        server.port,
        `GET / HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n`,
        "a:1\r\n",
      );
      expect(elapsed).toBeGreaterThanOrEqual(300);
    } finally {
      await server.close();
    }
  });

  it("enforces the whole-request deadline within one check interval", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const server = await startServer({
      port: 0,
      staticDir,
      timeouts: { headersMs: 300, requestMs: 800 },
      routes: [
        {
          method: "POST",
          path: "/api/echo",
          handler: async (req, res) => sendJson(res, 200, await readJson(req, 1024)),
        },
      ],
    });
    try {
      const origin = `127.0.0.1:${server.port}`;
      const elapsed = await timeToDeadline(
        server.port,
        `POST /api/echo HTTP/1.1\r\nHost: ${origin}\r\nOrigin: http://${origin}\r\n` +
          `X-Dashboard: 1\r\nContent-Length: 1000\r\n\r\n`,
        " ",
      );
      expect(elapsed).toBeGreaterThanOrEqual(800);
    } finally {
      await server.close();
      spy.mockRestore();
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

const serveScript = join(root, "arsenal", "scripts", "serve.ts");
const spawnedRoots: string[] = [];
afterAll(() => {
  for (const dir of spawnedRoots) rmSync(dir, { recursive: true, force: true });
});
const BANNER = /running at http:\/\/127\.0\.0\.1:\d+/;
/** One budget for startup and every retry, and one for an exit. */
const START_MS = 10_000;
/** Added to a test's own waits so reap() and the finally blocks finish before Vitest gives up. */
const REAP_MS = 5000;

/** Runs node with these arguments and a port, collecting everything it prints. */
function spawnNode(args: string[], port: number, cwd = root) {
  const dataRoot = mkdtempSync(join(tmpdir(), "arsenal-lifecycle-"));
  spawnedRoots.push(dataRoot);
  const child = spawn(process.execPath, args, {
    cwd,
    // Its own process group outside Windows, so reap() also ends what npm started.
    detached: process.platform !== "win32",
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      PORT: String(port),
      CAREER_OPS_ROOT: dataRoot,
    },
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  /** Settles once: after every byte of output has arrived, or when the spawn itself fails. */
  const closed = new Promise<{ code: number | null; signal: string | null; error?: Error }>(
    (done) => {
      child.once("error", (error) => done({ code: null, signal: null, error }));
      child.once("close", (code, signal) => done({ code, signal }));
    },
  );
  /** Resolves when the process has closed, or rejects after timeoutMs. */
  const exitedWithin = (timeoutMs: number): Promise<Awaited<typeof closed>> => {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      closed,
      new Promise<never>((_, fail) => {
        timer = setTimeout(
          () => fail(new Error(`Still running after ${timeoutMs} ms: ${output}`)),
          timeoutMs,
        );
      }),
    ]).finally(() => clearTimeout(timer));
  };
  /** Resolves when the output matches. Rejects on exit, spawn failure, or after timeoutMs. */
  const waitFor = (pattern: RegExp, timeoutMs = START_MS): Promise<void> =>
    new Promise((done, fail) => {
      const timer = setTimeout(
        () => fail(new Error(`No ${pattern} after ${timeoutMs} ms: ${output}`)),
        timeoutMs,
      );
      const check = (): void => {
        if (!pattern.test(output)) return;
        clearTimeout(timer);
        done();
      };
      child.stdout.on("data", check);
      child.stderr.on("data", check);
      check();
      void closed.then((result) => {
        clearTimeout(timer);
        fail(result.error ?? new Error(`Exited before ${pattern}: ${output}`));
      });
    });
  /** Sends a signal to this one process. True when it was delivered. */
  const signal = (name: NodeJS.Signals): boolean => child.kill(name);
  /** Ends the process and anything it started, then waits until it is gone. */
  const reap = async (): Promise<void> => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
    await closed;
  };
  return { closed, exitedWithin, waitFor, signal, reap, output: () => output };
}

/**
 * Starts the server script on a free port, retrying if another program takes the port first.
 * All attempts share one deadline, so a slow start cannot outlast the test's own time limit.
 */
async function startOnFreePort(args: (port: number) => string[], budgetMs = START_MS) {
  const deadline = Date.now() + budgetMs;
  for (let attempt = 0; ; attempt++) {
    const probe = await startServer({ port: 0, staticDir });
    const port = probe.port;
    await probe.close();
    const run = spawnNode(args(port), port);
    try {
      await run.waitFor(BANNER, Math.max(1, deadline - Date.now()));
      return { run, port };
    } catch (error) {
      await run.reap();
      if (attempt < 3 && Date.now() < deadline && run.output().includes("already in use")) {
        continue;
      }
      throw error;
    }
  }
}

describe("the process helper used below", () => {
  it("stops waiting for a banner that never comes, and ends the process", async () => {
    const run = spawnNode(["-e", "setInterval(() => undefined, 1000)"], 0);
    try {
      await expect(run.waitFor(BANNER, 300)).rejects.toThrow(/after 300 ms/);
    } finally {
      await run.reap();
    }
    expect((await run.closed).code).not.toBe(0);
  });

  it("stops waiting for an exit that never comes", async () => {
    const run = spawnNode(["-e", "setInterval(() => undefined, 1000)"], 0);
    try {
      await expect(run.exitedWithin(300)).rejects.toThrow(/after 300 ms/);
    } finally {
      await run.reap();
    }
  });

  it("gives every start attempt one shared deadline", async () => {
    const started = Date.now();
    await expect(
      startOnFreePort(() => ["-e", "setInterval(() => undefined, 1000)"], 300),
    ).rejects.toThrow(/No .* after \d+ ms/);
    expect(Date.now() - started).toBeLessThan(START_MS);
  });

  it("reports a process that cannot start instead of crashing", async () => {
    const run = spawnNode(["-e", ""], 0, join(staticDir, "no-such-folder"));
    await expect(run.waitFor(BANNER)).rejects.toThrow(/ENOENT/);
    expect((await run.closed).error).toBeInstanceOf(Error);
  });
});

describe("the server script", () => {
  // Windows has no catchable SIGTERM: a kill there ends the process at once.
  it.skipIf(process.platform === "win32")(
    "drains on SIGTERM, ignores a second one, and exits 0",
    async () => {
      const { run, port } = await startOnFreePort(() => [serveScript]);
      const client = openSocket(port);
      try {
        // A body that never comes: the answer proves the server has this request open, however
        // TCP splits the bytes, and the missing body holds the connection until the grace period.
        client.write(
          `GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 10\r\n\r\n`,
        );
        await client.waitFor(/\{"ok":true,"app":"career-arsenal"/);
        expect(run.signal("SIGTERM")).toBe(true);
        await run.waitFor(/finishing open requests/, 3000);
        expect(client.isClosed()).toBe(false);
        expect(run.signal("SIGTERM")).toBe(true);
        // The 5 s grace period, plus room.
        expect(await run.exitedWithin(8000)).toEqual({ code: 0, signal: null });
        expect(run.output()).toContain("Stopped.");
        await client.closedWithin(2000);
      } finally {
        client.destroy();
        await run.reap();
      }
    },
    START_MS + 3000 + 8000 + 2000 + REAP_MS,
  );
});

describe.skipIf(!npmCli)("npm start", () => {
  it(
    "serves on loopback",
    async () => {
      const { run, port } = await startOnFreePort(() => [npmCli ?? "", "start"]);
      try {
        const health = await rawRequest(port, { path: "/api/health" });
        expect(health.status).toBe(200);
        expect(JSON.parse(health.body)).toMatchObject({ ok: true, app: "career-arsenal" });
      } finally {
        await run.reap();
      }
    },
    START_MS + REAP_MS,
  );

  it(
    "exits with the address-in-use message",
    async () => {
      const taken = await startServer({ port: 0, staticDir });
      const run = spawnNode([npmCli ?? "", "start"], taken.port);
      try {
        expect((await run.exitedWithin(START_MS)).code).toBe(1);
        expect(run.output()).toContain(`Port ${taken.port} on 127.0.0.1 is already in use`);
      } finally {
        await run.reap();
        await taken.close();
      }
    },
    START_MS + REAP_MS,
  );
});
