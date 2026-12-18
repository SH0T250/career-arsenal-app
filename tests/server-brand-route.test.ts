import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import {
  isInsideByIdentity,
  isMissingError,
  streamConfinedFile,
} from "../arsenal/src/server/files.ts";
import { appRoutes, BRAND_MARK_PATH, confinedBrandDir } from "../arsenal/src/server/routes.ts";
import { rawRequest } from "./http-client.ts";

const MARK = "<svg>test mark</svg>";

let base: string;
const servers: RunningServer[] = [];

/** Links a folder. A junction on Windows needs no admin rights. */
function linkDir(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

/** A fake repository root under the temp folder, and a server that serves its logo. */
async function serveRoot(name: string, build: (root: string) => void): Promise<RunningServer> {
  const root = join(base, name);
  mkdirSync(join(root, "public"), { recursive: true });
  build(root);
  const server = await startServer({
    port: 0,
    staticDir: join(root, "public"),
    routes: appRoutes(root),
  });
  servers.push(server);
  return server;
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "arsenal-brand-"));
});

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
  rmSync(base, { recursive: true, force: true });
});

/** chmod 0 only denies access to a normal user on a POSIX system. */
const canDenyAccess =
  process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;

describe("logo route when the logo cannot be read", () => {
  it.skipIf(!canDenyAccess).each([
    ["the logo file", (root: string) => join(root, "docs", "assets", "career-arsenal-mark.svg")],
    ["the assets folder", (root: string) => join(root, "docs", "assets")],
    ["the docs folder", (root: string) => join(root, "docs")],
  ])(
    "answers 500 and logs a fixed line, not 404, when access to %s is denied",
    async (label, target) => {
      const name = `denied-${label.replaceAll(/\W+/g, "-")}`;
      const server = await serveRoot(name, (root) => {
        mkdirSync(join(root, "docs", "assets"), { recursive: true });
        writeFileSync(join(root, "docs", "assets", "career-arsenal-mark.svg"), MARK);
      });
      const root = join(base, name);
      const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      chmodSync(target(root), 0o000);
      try {
        const get = await rawRequest(server.port, { path: BRAND_MARK_PATH });
        expect(get.status).toBe(500);
        expect(JSON.parse(get.body)).toEqual({
          ok: false,
          error: { code: "internal", message: "Something went wrong." },
        });
        const head = await rawRequest(server.port, { method: "HEAD", path: BRAND_MARK_PATH });
        expect(head.status).toBe(500);
        const logged = spy.mock.calls.flat().map(String);
        expect(logged).toEqual([
          `Request failed: GET ${BRAND_MARK_PATH} EACCES`,
          `Request failed: HEAD ${BRAND_MARK_PATH} EACCES`,
        ]);
        expect(logged.join("\n")).not.toContain(base);
      } finally {
        spy.mockRestore();
        chmodSync(target(root), 0o755);
      }
    },
  );

  it("strict mode throws a fault that is not 'missing', on every platform", async () => {
    const dir = join(base, "strict");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.txt"), "a");
    const res = {} as ServerResponse;
    // A NUL byte makes realpath fail with a code that is not a missing-file code.
    await expect(streamConfinedFile(res, dir, "a\0b", { strict: true })).rejects.toThrow();
    // The same fault is a quiet "not found" outside strict mode, as static files expect.
    await expect(streamConfinedFile(res, dir, "a\0b")).resolves.toBe(false);
    // A missing file is "not found" in both modes.
    await expect(streamConfinedFile(res, dir, "missing.txt", { strict: true })).resolves.toBe(
      false,
    );
    await expect(streamConfinedFile(res, dir, "a.txt/inside", { strict: true })).resolves.toBe(
      false,
    );
  });

  it("calls only ENOENT and ENOTDIR 'missing'", () => {
    const withCode = (code: string): Error => Object.assign(new Error("x"), { code });
    expect(isMissingError(withCode("ENOENT"))).toBe(true);
    expect(isMissingError(withCode("ENOTDIR"))).toBe(true);
    for (const code of ["EACCES", "EPERM", "EISDIR", "ELOOP", "EIO"]) {
      expect(isMissingError(withCode(code)), code).toBe(false);
    }
    expect(isMissingError(new Error("no code"))).toBe(false);
    expect(isMissingError(undefined)).toBe(false);
    expect(isMissingError(null)).toBe(false);
    const hostile = new Proxy(
      {},
      {
        get: () => {
          throw new Error("boom");
        },
      },
    );
    expect(isMissingError(hostile)).toBe(false);
  });
});

describe("folder identity check", () => {
  it("is true for the folder itself and any folder below it", async () => {
    const parent = join(base, "identity");
    mkdirSync(join(parent, "a", "b"), { recursive: true });
    await expect(isInsideByIdentity(parent, parent)).resolves.toBe(true);
    await expect(isInsideByIdentity(parent, join(parent, "a"))).resolves.toBe(true);
    await expect(isInsideByIdentity(parent, join(parent, "a", "b"))).resolves.toBe(true);
  });

  it("is false for a sibling with a similar name, a parent, and an unrelated folder", async () => {
    const parent = join(base, "identity-two");
    mkdirSync(join(parent, "inner"), { recursive: true });
    mkdirSync(join(base, "identity-two-sibling"), { recursive: true });
    await expect(isInsideByIdentity(join(parent, "inner"), parent)).resolves.toBe(false);
    await expect(isInsideByIdentity(parent, join(base, "identity-two-sibling"))).resolves.toBe(
      false,
    );
    await expect(isInsideByIdentity(join(parent, "inner"), join(base, "identity"))).resolves.toBe(
      false,
    );
  });
});

describe("logo route when docs/assets is not in place", () => {
  it("serves the logo when the folder is a plain folder in the repository", async () => {
    const server = await serveRoot("ok", (root) => {
      mkdirSync(join(root, "docs", "assets"), { recursive: true });
      writeFileSync(join(root, "docs", "assets", "career-arsenal-mark.svg"), MARK);
    });
    const res = await rawRequest(server.port, { path: BRAND_MARK_PATH });
    expect(res.status).toBe(200);
    expect(res.body).toBe(MARK);
  });

  it.each([
    ["docs/assets does not exist", () => undefined],
    [
      "docs is a file, not a folder",
      (root: string) => writeFileSync(join(root, "docs"), "not a folder"),
    ],
    [
      "docs/assets has no logo file",
      (root: string) => mkdirSync(join(root, "docs", "assets"), { recursive: true }),
    ],
  ])("answers 404, not 500, for GET and HEAD when %s", async (label, build) => {
    const server = await serveRoot(label.replaceAll(/\W+/g, "-"), build);
    for (const method of ["GET", "HEAD"]) {
      const res = await rawRequest(server.port, { method, path: BRAND_MARK_PATH });
      expect(res.status, method).toBe(404);
      expect(res.headers["content-type"], method).toBe("application/json; charset=utf-8");
    }
  });

  it("answers 404 when docs/assets is a link that leads outside the repository", async () => {
    const server = await serveRoot("escape", (root) => {
      const outside = join(base, "escape-outside");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "career-arsenal-mark.svg"), "<svg>outside</svg>");
      mkdirSync(join(root, "docs"), { recursive: true });
      linkDir(outside, join(root, "docs", "assets"));
    });
    for (const method of ["GET", "HEAD"]) {
      const res = await rawRequest(server.port, { method, path: BRAND_MARK_PATH });
      expect(res.status, method).toBe(404);
      expect(res.body).not.toContain("outside");
    }
  });

  it("answers 404 when docs is a link that leads outside the repository", async () => {
    const server = await serveRoot("escape-docs", (root) => {
      const outside = join(base, "escape-docs-outside");
      mkdirSync(join(outside, "assets"), { recursive: true });
      writeFileSync(join(outside, "assets", "career-arsenal-mark.svg"), "<svg>outside</svg>");
      linkDir(outside, join(root, "docs"));
    });
    const res = await rawRequest(server.port, { path: BRAND_MARK_PATH });
    expect(res.status).toBe(404);
  });

  it("still serves the logo when docs/assets is a link that stays inside the repository", async () => {
    const server = await serveRoot("inside-link", (root) => {
      mkdirSync(join(root, "elsewhere-in-repo"), { recursive: true });
      writeFileSync(join(root, "elsewhere-in-repo", "career-arsenal-mark.svg"), MARK);
      mkdirSync(join(root, "docs"), { recursive: true });
      linkDir(join(root, "elsewhere-in-repo"), join(root, "docs", "assets"));
    });
    const res = await rawRequest(server.port, { path: BRAND_MARK_PATH });
    expect(res.status).toBe(200);
    expect(res.body).toBe(MARK);
  });

  it("returns null for a missing folder and rethrows faults that are not 'missing'", async () => {
    await expect(confinedBrandDir(join(base, "no-such-root"))).resolves.toBeNull();
    // A NUL byte makes realpath fail with a code that is not a missing-folder code.
    await expect(confinedBrandDir(join(base, "bad\0root"))).rejects.toThrow();
  });

  it("returns false (404) instead of throwing (500) if baseDir vanishes before streaming", async () => {
    const res = {} as ServerResponse;
    await expect(
      streamConfinedFile(res, join(base, "vanished-assets"), "career-arsenal-mark.svg", {
        strict: true,
      }),
    ).resolves.toBe(false);
  });
});

describe("isInsideByIdentity with mocked stat", () => {
  it("short-circuits exact-case matches without calling stat", async () => {
    const statFn = vi.fn();
    const parent = join(base, "exact-parent");
    const child = join(parent, "sub", "file.svg");
    await expect(isInsideByIdentity(parent, parent, statFn)).resolves.toBe(true);
    await expect(isInsideByIdentity(parent, child, statFn)).resolves.toBe(true);
    expect(statFn).not.toHaveBeenCalled();
  });

  it("walks ancestor device and inode identity on every platform when prefix spelling differs", async () => {
    // Keep an unnormalized segment in parent so isInside() passes while startsWith(prefix) is
    // false on Linux, macOS and Windows alike, guaranteeing the statFn ancestor loop runs in CI.
    const realParent = join(base, "public");
    const parent = `${realParent}${join("a", "b").slice(1, 2)}..${join("a", "b").slice(1, 2)}public`;
    const child = join(realParent, "nested", "file.svg");

    const ancestorMatchStat = vi.fn(async (p: string) => {
      if (p === parent || p === realParent) return { dev: 1n, ino: 42n };
      return { dev: 1n, ino: 99n };
    });
    await expect(isInsideByIdentity(parent, child, ancestorMatchStat)).resolves.toBe(true);
    // Walked from file.svg -> nested -> realParent before matching parent's inode.
    expect(ancestorMatchStat.mock.calls.length).toBeGreaterThanOrEqual(4);

    const diffDeviceStat = vi.fn(async (p: string) => ({
      dev: p === parent ? 1n : 2n,
      ino: 42n,
    }));
    await expect(isInsideByIdentity(parent, child, diffDeviceStat)).resolves.toBe(false);

    const diffInodeStat = vi.fn(async (p: string) => ({
      dev: 1n,
      ino: p === parent ? 42n : 99n,
    }));
    await expect(isInsideByIdentity(parent, child, diffInodeStat)).resolves.toBe(false);

    const zeroInodeStat = vi.fn(async () => ({ dev: 1n, ino: 0n }));
    await expect(isInsideByIdentity(parent, child, zeroInodeStat)).resolves.toBe(true);
  });
});
