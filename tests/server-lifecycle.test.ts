import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PortInUseError, sendJson, startServer } from "../arsenal/src/server/app.ts";
import { findRepoRoot } from "../arsenal/src/paths.ts";
import { rawRequest } from "./http-client.ts";

const root = findRepoRoot(fileURLToPath(new URL(".", import.meta.url)));
const staticDir = mkdtempSync(join(tmpdir(), "arsenal-life-"));

describe("graceful shutdown", () => {
  it("finishes an open request, refuses new ones, then resolves", async () => {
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

    const slow = rawRequest(server.port, { path: "/api/slow" });
    await inFlight;
    const closed = server.close();
    await expect(rawRequest(server.port)).rejects.toThrow(/ECONNREFUSED|ECONNRESET/);
    release();
    expect((await slow).status).toBe(200);
    await closed;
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

/** Runs npm start's script with a port and collects its output until it exits or prints `until`. */
function runServe(port: number, until?: RegExp) {
  const child = spawn(process.execPath, [resolve(root, "arsenal/scripts/serve.ts")], {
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
  return { child, ready, exited, output: () => output };
}

describe("npm start", () => {
  it("serves on loopback and stops cleanly on SIGTERM", async () => {
    const probe = await startServer({ port: 0, staticDir });
    const port = probe.port;
    await probe.close();
    const run = runServe(port, /running at http:\/\/127\.0\.0\.1:\d+/);
    await run.ready;
    const health = await rawRequest(port, { path: "/api/health" });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ ok: true });
    run.child.kill("SIGTERM");
    const code = await run.exited;
    // Windows has no catchable SIGTERM: kill() ends the process at once.
    if (process.platform !== "win32") {
      expect(code).toBe(0);
      expect(run.output()).toContain("Stopped.");
    }
  });

  it("exits with the address-in-use message", async () => {
    const taken = await startServer({ port: 0, staticDir });
    try {
      const run = runServe(taken.port);
      expect(await run.exited).toBe(1);
      expect(run.output()).toContain(`Port ${taken.port} on 127.0.0.1 is already in use`);
    } finally {
      await taken.close();
    }
  });
});
