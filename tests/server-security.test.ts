import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { OutgoingHttpHeaders } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  HttpError,
  readJson,
  sendJson,
  startServer,
  type RunningServer,
} from "../arsenal/src/server/app.ts";
import { CONTENT_SECURITY_POLICY, safeRelativePath } from "../arsenal/src/server/security.ts";
import {
  expectError,
  finalResponse,
  openSocket,
  parseResponses,
  rawRequest,
  writeHeaders,
} from "./http-client.ts";

const SECRET = "OUTSIDE-SECRET-7f3a";
const BODY_CAP = 1024;

let dir: string;
let server: RunningServer;
let port: number;
let fileLinkMade = false;

/** Links a folder. A junction on Windows needs no admin rights. */
function linkDir(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "arsenal-server-"));
  const pub = join(dir, "public");
  const outside = join(dir, "outside");
  mkdirSync(join(pub, "sub"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(pub, "index.html"), "<h1>Quinn Hale demo</h1>");
  writeFileSync(join(pub, "sub", "inner.txt"), "inside");
  writeFileSync(join(dir, "secret.txt"), SECRET);
  writeFileSync(join(outside, "secret.txt"), SECRET);
  linkDir(outside, join(pub, "escape"));
  linkDir(join(pub, "sub"), join(pub, "inner-link"));
  try {
    symlinkSync(join(outside, "secret.txt"), join(pub, "leak.txt"), "file");
    fileLinkMade = true;
  } catch (error) {
    // File symlinks need Developer Mode or admin on Windows. Any other failure is a real error.
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM")
      throw error;
  }
  server = await startServer({
    port: 0,
    staticDir: pub,
    routes: [
      {
        method: "POST",
        path: "/api/echo",
        handler: async (req, res) =>
          sendJson(res, 200, { ok: true, got: await readJson(req, BODY_CAP) }),
      },
      {
        method: "GET",
        path: "/api/boom",
        handler: () => {
          throw new Error(`internal failure ${SECRET}`);
        },
      },
      {
        method: "GET",
        path: "/api/bad-status",
        handler: () => {
          throw new HttpError(1000, "teapot", "A route used a status Node cannot send.");
        },
      },
      {
        method: "GET",
        path: "/api/named",
        handler: () => {
          throw Object.assign(new Error("x"), { name: SECRET, code: SECRET });
        },
      },
      {
        method: "GET",
        path: "/api/code-lookalike",
        handler: () => {
          // Shaped like a system code, but app text: only codes the platform defines are logged.
          throw Object.assign(new Error("x"), { code: "ESECRET_7F3A" });
        },
      },
      {
        method: "GET",
        path: "/api/bad-code",
        handler: () => {
          throw {
            get code(): string {
              throw new Error(SECRET);
            },
          };
        },
      },
      {
        method: "GET",
        path: "/api/proxy",
        handler: () => {
          const trap = (): never => {
            throw new Error(SECRET);
          };
          throw new Proxy({}, { get: trap, getPrototypeOf: trap, has: trap });
        },
      },
    ],
  });
  port = server.port;
});

afterAll(async () => {
  try {
    // Unset when setup failed before the server started.
    await (server as RunningServer | undefined)?.close();
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** 2000 short header lines: Node's default count limit, which would drop whatever follows. */
const FILLER_HEADERS = Array.from({ length: 2000 }, (_, i) => `${i.toString(36)}:1\r\n`).join("");

describe("SEC1: loopback only", () => {
  it("is bound to 127.0.0.1 by the operating system", () => {
    expect(server.server.address()).toEqual({ address: "127.0.0.1", family: "IPv4", port });
    expect(server.url).toBe(`http://127.0.0.1:${port}`);
  });

  const external = Object.values(networkInterfaces())
    .flat()
    .find((info) => info && info.family === "IPv4" && !info.internal)?.address;

  it.skipIf(!external)("refuses a connection on a non-loopback address", async (ctx) => {
    const outcome = await new Promise<string>((resolve) => {
      const socket = connect({ host: external ?? "", port });
      socket.setTimeout(1000);
      socket.on("connect", () => {
        socket.destroy();
        resolve("connected");
      });
      socket.on("timeout", () => {
        socket.destroy();
        resolve("timeout");
      });
      socket.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
    });
    expect(outcome).not.toBe("connected");
    // A firewall that drops the packet proves nothing either way.
    if (outcome !== "ECONNREFUSED") ctx.skip();
  });
});

describe("SEC2: Host allow-list blocks DNS rebinding", () => {
  it.each(["localhost", "127.0.0.1", "[::1]"])("serves %s on our port", async (name) => {
    const res = await rawRequest(port, { headers: { host: `${name}:${port}` } });
    expect(res.status).toBe(200);
  });

  it.each([
    () => "attacker.example",
    () => `attacker.example:${port}`,
    () => `localhost.attacker.example:${port}`,
    () => `127.0.0.1:${port + 1}`,
    () => "localhost",
  ])("refuses a rebound or wrong Host (%#)", async (host) => {
    const res = await rawRequest(port, { headers: { host: host() } });
    expectError(res, 403, "host_not_allowed");
    expect(res.body).not.toContain("Quinn Hale");
  });

  it("refuses a rebound Host on writes even when the Origin matches it", async () => {
    const res = await rawRequest(port, {
      method: "POST",
      path: "/api/echo",
      headers: {
        ...writeHeaders(port),
        host: `attacker.example:${port}`,
        origin: `http://attacker.example:${port}`,
      },
      body: "{}",
    });
    expectError(res, 403, "host_not_allowed");
  });

  it("refuses a request with a second, conflicting Host line", async () => {
    const socket = openSocket(port);
    socket.write(
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: attacker.example\r\nConnection: close\r\n\r\n`,
    );
    await socket.closedWithin();
    expectError(finalResponse(socket.text()), 403, "host_not_allowed");
  });

  it("serves a request with a legal header named like an object property", async () => {
    // On Node 22.18, req.headersDistinct throws on these names, so reading Host from it would 500.
    const res = await rawRequest(port, { headers: { constructor: "1" } });
    expect(res.status).toBe(200);
  });

  it("sees a second Host line after 2000 other header lines", async () => {
    const socket = openSocket(port);
    socket.write(
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${FILLER_HEADERS}Host: attacker.example\r\nConnection: close\r\n\r\n`,
    );
    await socket.closedWithin();
    expectError(finalResponse(socket.text()), 403, "host_not_allowed");
  });
});

describe("SEC3: writes need same Origin and X-Dashboard", () => {
  it("accepts a same-page write", async () => {
    const res = await rawRequest(port, {
      method: "POST",
      path: "/api/echo",
      headers: writeHeaders(port),
      body: '{"name":"Quinn Hale"}',
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, got: { name: "Quinn Hale" } });
  });

  it.each([
    ["a cross-origin page", () => "http://attacker.example"],
    ["the same host on another port", () => `http://127.0.0.1:${port + 1}`],
    ["the same host over https", () => `https://127.0.0.1:${port}`],
    ["an opaque origin", () => "null"],
    ["no Origin header", () => undefined],
  ])("refuses a write from %s", async (_label, origin) => {
    const headers: OutgoingHttpHeaders = { ...writeHeaders(port), origin: origin() };
    if (headers.origin === undefined) delete headers.origin;
    const res = await rawRequest(port, { method: "POST", path: "/api/echo", headers, body: "{}" });
    expectError(res, 403, "origin_not_allowed");
  });

  it.each([undefined, "0", "true"])("refuses a write with X-Dashboard %s", async (value) => {
    const headers: OutgoingHttpHeaders = { ...writeHeaders(port), "x-dashboard": value };
    if (value === undefined) delete headers["x-dashboard"];
    const res = await rawRequest(port, { method: "POST", path: "/api/echo", headers, body: "{}" });
    expectError(res, 403, "missing_dashboard_header");
  });

  it.each(["PUT", "DELETE", "PATCH", "OPTIONS"])("treats %s as a write", async (method) => {
    const res = await rawRequest(port, { method, path: "/api/echo" });
    expect(res.status).toBe(403);
  });
});

describe("SEC4: body caps count bytes", () => {
  async function post(body: string | string[], extra: Record<string, string> = {}) {
    return rawRequest(port, {
      method: "POST",
      path: "/api/echo",
      headers: { ...writeHeaders(port), ...extra },
      body,
    });
  }

  it("refuses a chunked body over the cap", async () => {
    const res = await post(JSON.stringify({ text: "a".repeat(BODY_CAP * 2) }));
    expectError(res, 413, "body_too_large");
  });

  it("counts bytes, not characters", async () => {
    // 600 characters, 1200 bytes in UTF-8.
    const text = JSON.stringify("\u00e9".repeat(600));
    expect(text.length).toBeLessThan(BODY_CAP);
    expectError(await post(text), 413, "body_too_large");
  });

  it("stops a chunked body with no length header", async () => {
    const chunk = "a".repeat(400);
    const res = await post(['{"t":"', chunk, chunk, chunk, '"}'], {
      "transfer-encoding": "chunked",
    });
    expectError(res, 413, "body_too_large");
  });

  it("accepts a body of exactly the cap", async () => {
    const text = JSON.stringify("a".repeat(BODY_CAP - 2));
    expect(Buffer.byteLength(text)).toBe(BODY_CAP);
    const res = await post(text, { "content-length": String(BODY_CAP) });
    expect(res.status).toBe(200);
  });

  /** A keep-alive POST head that passes every gate, with these extra header lines. */
  function writeHead(extra: string): string {
    return (
      `POST /api/echo HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\n` +
      `X-Dashboard: 1\r\nContent-Type: application/json\r\n${extra}\r\n`
    );
  }

  /** The client never asks to close, so a closed socket proves the server closed it. */
  async function expectServerClosedWith413(socket: ReturnType<typeof openSocket>): Promise<void> {
    await socket.closedWithin();
    const res = finalResponse(socket.text());
    expectError(res, 413, "body_too_large");
    expect(res.headers.connection).toBe("close");
  }

  it("refuses an oversized declared length before any body is sent, and closes", async () => {
    const socket = openSocket(port);
    socket.write(writeHead(`Content-Length: ${BODY_CAP * 5}\r\n`));
    await expectServerClosedWith413(socket);
  });

  it("closes a kept-alive connection after an oversized chunked body", async () => {
    const socket = openSocket(port);
    const chunk = "a".repeat(BODY_CAP * 2);
    socket.write(
      writeHead("Transfer-Encoding: chunked\r\n") +
        `${chunk.length.toString(16)}\r\n${chunk}\r\n0\r\n\r\n`,
    );
    await expectServerClosedWith413(socket);
  });

  it("sees a declared length after 2000 other header lines", async () => {
    const socket = openSocket(port);
    socket.write(
      writeHead(`${FILLER_HEADERS}Expect: 100-continue\r\nContent-Length: ${BODY_CAP * 5}\r\n`),
    );
    await expectServerClosedWith413(socket);
    expect(socket.text()).not.toContain("100 Continue");
  });

  it("sends 100 Continue only after the gates and the declared size pass", async () => {
    const good = openSocket(port);
    good.write(writeHead("Expect: 100-continue\r\nConnection: close\r\nContent-Length: 2\r\n"));
    await good.waitFor(/^HTTP\/1\.1 100 Continue/);
    good.write("{}");
    await good.closedWithin();
    expect(parseResponses(good.text()).map((r) => r.status)).toEqual([100, 200]);
    expect(JSON.parse(finalResponse(good.text()).body)).toEqual({ ok: true, got: {} });

    const crossSite = openSocket(port);
    crossSite.write(
      writeHead("Expect: 100-continue\r\nConnection: close\r\nContent-Length: 2\r\n").replace(
        `Origin: http://127.0.0.1:${port}`,
        "Origin: http://attacker.example",
      ),
    );
    await crossSite.closedWithin();
    expect(parseResponses(crossSite.text())).toHaveLength(1);
    expectError(finalResponse(crossSite.text()), 403, "origin_not_allowed");

    const big = openSocket(port);
    big.write(writeHead(`Expect: 100-continue\r\nContent-Length: ${BODY_CAP * 5}\r\n`));
    await expectServerClosedWith413(big);
    expect(parseResponses(big.text())).toHaveLength(1);
  });

  it("returns the error envelope for bad JSON without echoing the body", async () => {
    const res = await post(`{"token": "${SECRET}"`);
    expectError(res, 400, "bad_json");
    expect(res.body).not.toContain(SECRET);
  });
});

describe("SEC5: security headers on every application response", () => {
  // Written out in full, not read from the code, so an added rule such as a loose script-src fails.
  const EXPECTED_CSP =
    "default-src 'self'; style-src 'self'; img-src 'self' data:; " +
    "connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; " +
    "frame-ancestors 'none'";

  it("allows no inline style or script and no eval in the policy the server really sends", () => {
    expect(CONTENT_SECURITY_POLICY).toBe(EXPECTED_CSP);
    expect(CONTENT_SECURITY_POLICY).not.toContain("unsafe-");
    expect(CONTENT_SECURITY_POLICY).toContain("style-src 'self';");
    expect(CONTENT_SECURITY_POLICY).not.toContain("script-src");
  });

  it.each<[string, () => Parameters<typeof rawRequest>[1], number]>([
    ["a page", () => ({ path: "/" }), 200],
    ["a missing file", () => ({ path: "/nope.html" }), 404],
    ["a bad path", () => ({ path: "/%2e%2e/x" }), 400],
    ["an API error", () => ({ path: "/api/nope" }), 404],
    ["a server error", () => ({ path: "/api/boom" }), 500],
    ["a refused host", () => ({ headers: { host: "attacker.example" } }), 403],
    [
      "a refused write",
      () => ({ method: "POST", path: "/api/echo", headers: { "x-dashboard": "1" }, body: "{}" }),
      403,
    ],
    [
      "an oversized body",
      () => ({
        method: "POST",
        path: "/api/echo",
        headers: writeHeaders(port),
        body: "a".repeat(BODY_CAP + 1),
      }),
      413,
    ],
  ])("sets all of them on %s", async (_label, options, status) => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await rawRequest(port, options());
    spy.mockRestore();
    expect(res.status).toBe(status);
    expect(res.headers["content-security-policy"]).toBe(EXPECTED_CSP);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
  });
});

describe("SEC6 and SEC9: files stay inside the served folder", () => {
  it("serves files inside, including through a link that stays inside", async () => {
    expect((await rawRequest(port, { path: "/sub/inner.txt" })).body).toBe("inside");
    expect((await rawRequest(port, { path: "/inner-link/inner.txt" })).body).toBe("inside");
  });

  it.each([
    "/../secret.txt",
    "/sub/../../secret.txt",
    "/%2e%2e/secret.txt",
    "/%2E%2E%2Fsecret.txt",
    "/..%2fsecret.txt",
    "/..%5csecret.txt",
    "/..\\secret.txt",
    "/%252e%252e/secret.txt",
    "/index.html%00.txt",
    "/C:/Windows/win.ini",
    "/C:%5cWindows%5cwin.ini",
    "/index.html::$DATA",
    "/%e0%a4%a",
    "http://attacker.example/secret.txt",
  ])("refuses %s as a bad path", async (path) => {
    const res = await rawRequest(port, { path });
    expectError(res, 400, "bad_path");
    expect(res.body).not.toContain(SECRET);
  });

  it("refuses a junction or folder symlink that points outside", async () => {
    const res = await rawRequest(port, { path: "/escape/secret.txt" });
    expectError(res, 404, "not_found");
    expect(res.body).not.toContain(SECRET);
  });

  it("refuses a file symlink that points outside", async (ctx) => {
    if (!fileLinkMade) ctx.skip();
    const res = await rawRequest(port, { path: "/leak.txt" });
    expectError(res, 404, "not_found");
    expect(res.body).not.toContain(SECRET);
  });

  it("does not serve a folder", async () => {
    expectError(await rawRequest(port, { path: "/sub" }), 404, "not_found");
  });

  it.each([
    ["/", ""],
    ["/a/b.txt", "a/b.txt"],
    ["//a//b.txt", "a/b.txt"],
    ["/../a", null],
    ["/a%2fb", "a/b"],
    ["/a%00", null],
    ["/D:/x", null],
    ["relative", null],
  ])("safeRelativePath(%s)", (input, expected) => {
    expect(safeRelativePath(input)).toBe(expected);
  });
});

describe("errors and logging", () => {
  it("answers unknown endpoints with the JSON envelope", async () => {
    const res = await rawRequest(port, { path: "/api/nope" });
    expectError(res, 404, "not_found");
    expect(JSON.parse(res.body)).toEqual({
      ok: false,
      error: { code: "not_found", message: "No such endpoint." },
    });
  });

  it("never logs headers, bodies, or error messages", async () => {
    const spies = (["log", "error", "warn", "info", "debug"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => undefined),
    );
    try {
      const crash = await rawRequest(port, {
        path: "/api/boom",
        headers: { authorization: `Bearer ${SECRET}`, cookie: `s=${SECRET}` },
      });
      expectError(crash, 500, "internal");
      expect(crash.body).not.toContain(SECRET);
      await rawRequest(port, {
        method: "POST",
        path: "/api/echo",
        headers: { ...writeHeaders(port), authorization: `Bearer ${SECRET}` },
        body: `{"password":"${SECRET}"`,
      });
      const logged = spies
        .flatMap((spy) => spy.mock.calls.flat())
        .map(String)
        .join("\n");
      expect(logged).not.toContain(SECRET);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("turns a status Node cannot send into a 500 instead of crashing", async () => {
    expectError(await rawRequest(port, { path: "/api/bad-status" }), 500, "teapot");
  });

  it.each([
    ["an error name and code it set itself", "/api/named"],
    ["an app code shaped like a system code", "/api/code-lookalike"],
    ["a code that throws when read", "/api/bad-code"],
    ["a Proxy that throws on every check", "/api/proxy"],
  ])("answers 500 and logs only the route for %s", async (_label, path) => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expectError(await rawRequest(port, { path }), 500, "internal");
      expect(spy.mock.calls).toEqual([[`Request failed: GET ${path}`]]);
    } finally {
      spy.mockRestore();
    }
  });

  it("logs fixed labels, not the request path or a file error message", async () => {
    const missing = await startServer({ port: 0, staticDir: join(dir, "does-not-exist") });
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const res = await rawRequest(missing.port, { path: `/${SECRET}/notes.txt` });
      expectError(res, 500, "internal");
      const logged = spy.mock.calls.flat().map(String).join("\n");
      expect(logged).toBe("Request failed: static file ENOENT");
      expect(logged).not.toContain(SECRET);
      expect(logged).not.toContain(dir);
    } finally {
      spy.mockRestore();
      await missing.close();
    }
  });
});
