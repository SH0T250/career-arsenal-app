import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { OutgoingHttpHeaders } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readJson, sendJson, startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { safeRelativePath } from "../arsenal/src/server/security.ts";
import { rawRequest, writeHeaders } from "./http-client.ts";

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
  } catch {
    // File symlinks need Developer Mode or admin on Windows. The junction case still runs.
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
    ],
  });
  port = server.port;
});

afterAll(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

function errorCode(body: string): string {
  return (JSON.parse(body) as { error: { code: string } }).error.code;
}

describe("SEC1: loopback only", () => {
  it("listens on 127.0.0.1", () => {
    expect(server.url).toBe(`http://127.0.0.1:${port}`);
  });

  const external = Object.values(networkInterfaces())
    .flat()
    .find((info) => info && info.family === "IPv4" && !info.internal)?.address;

  it.skipIf(!external)("refuses a connection on a non-loopback address", async () => {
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
      socket.on("error", () => resolve("refused"));
    });
    expect(outcome).not.toBe("connected");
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
    expect(res.status).toBe(403);
    expect(errorCode(res.body)).toBe("host_not_allowed");
    expect(res.body).not.toContain("Quinn Hale");
  });

  it("refuses a rebound Host on writes too", async () => {
    const res = await rawRequest(port, {
      method: "POST",
      path: "/api/echo",
      headers: { ...writeHeaders(port), host: `attacker.example:${port}` },
      body: "{}",
    });
    expect(res.status).toBe(403);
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
    ["a cross-origin page", { origin: "http://attacker.example" }],
    ["an opaque origin", { origin: "null" }],
    ["no Origin header", { origin: undefined }],
  ])("refuses a write from %s", async (_label, override) => {
    const headers: OutgoingHttpHeaders = { ...writeHeaders(port), ...override };
    if (override.origin === undefined) delete headers.origin;
    const res = await rawRequest(port, { method: "POST", path: "/api/echo", headers, body: "{}" });
    expect(res.status).toBe(403);
    expect(errorCode(res.body)).toBe("origin_not_allowed");
  });

  it.each([undefined, "0", "true"])("refuses a write with X-Dashboard %s", async (value) => {
    const headers: OutgoingHttpHeaders = { ...writeHeaders(port), "x-dashboard": value };
    if (value === undefined) delete headers["x-dashboard"];
    const res = await rawRequest(port, { method: "POST", path: "/api/echo", headers, body: "{}" });
    expect(res.status).toBe(403);
    expect(errorCode(res.body)).toBe("missing_dashboard_header");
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

  it("refuses a body over the cap", async () => {
    const res = await post(JSON.stringify({ text: "a".repeat(BODY_CAP * 2) }));
    expect(res.status).toBe(413);
    expect(errorCode(res.body)).toBe("body_too_large");
  });

  it("counts bytes, not characters", async () => {
    // 600 characters, 1200 bytes in UTF-8.
    const text = JSON.stringify("\u00e9".repeat(600));
    expect(text.length).toBeLessThan(BODY_CAP);
    const res = await post(text);
    expect(res.status).toBe(413);
  });

  it("stops a chunked body with no length header", async () => {
    const chunk = "a".repeat(400);
    const res = await post(['{"t":"', chunk, chunk, chunk, '"}'], {
      "transfer-encoding": "chunked",
    });
    expect(res.status).toBe(413);
  });

  it("returns the error envelope for bad JSON without echoing the body", async () => {
    const res = await post(`{"token": "${SECRET}"`);
    expect(res.status).toBe(400);
    expect(errorCode(res.body)).toBe("bad_json");
    expect(res.body).not.toContain(SECRET);
  });
});

describe("SEC5: CSP and no-store on every response", () => {
  it.each([
    ["a page", "/", {}],
    ["a missing file", "/nope.html", {}],
    ["an API error", "/api/nope", {}],
    ["a refused host", "/", { host: "attacker.example" }],
  ])("sets both on %s", async (_label, path, headers) => {
    const res = await rawRequest(port, { path, headers });
    expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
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
  ])("refuses %s", async (path) => {
    const res = await rawRequest(port, { path });
    expect([400, 404]).toContain(res.status);
    expect(res.body).not.toContain(SECRET);
    expect(res.headers["content-type"]).toContain("application/json");
  });

  it("refuses a junction or folder symlink that points outside", async () => {
    const res = await rawRequest(port, { path: "/escape/secret.txt" });
    expect(res.status).toBe(404);
    expect(res.body).not.toContain(SECRET);
  });

  it("refuses a file symlink that points outside", async (ctx) => {
    if (!fileLinkMade) ctx.skip();
    const res = await rawRequest(port, { path: "/leak.txt" });
    expect(res.status).toBe(404);
    expect(res.body).not.toContain(SECRET);
  });

  it("does not serve a folder", async () => {
    expect((await rawRequest(port, { path: "/sub" })).status).toBe(404);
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
    expect(res.status).toBe(404);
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
      expect(crash.status).toBe(500);
      expect(errorCode(crash.body)).toBe("internal");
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
});
