import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer } from "../arsenal/src/server/app.ts";
import { createLiveHub } from "../arsenal/src/server/events.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import { rawRequest } from "./http-client.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const staticDir = join(repoRoot, "arsenal", "public");
const engineDir = join(repoRoot, "engine");

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function writeRel(root: string, rel: string, content: string): void {
  const full = join(root, ...rel.split("/"));
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

async function createTestServer(
  opts: {
    configured?: boolean;
    platform?: NodeJS.Platform;
    openTarget?: (targetPath: string, kind: "file" | "folder") => Promise<void>;
    hasCommand?: (name: string) => boolean;
  } = {},
) {
  const base = mkdtempSync(join(tmpdir(), "arsenal-srv-docs-"));
  const dataRoot = join(base, "workspace");
  const outside = join(base, "outside");
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  mkdirSync(join(dataRoot, "reports"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.pdf"), "%PDF-secret");

  writeRel(
    dataRoot,
    "data/applications.md",
    [
      "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
      "|---|------|---------|-----|------|-------|--------|-----|--------|-------|",
      "| 1 | 2026-11-03 | Northwind Labs | Direct | Platform Engineer | 4.4/5 | Applied | yes | [1](../reports/001-northwind-labs-2026-11-03.md) | Applied |",
    ].join("\n"),
  );
  writeRel(dataRoot, "reports/001-northwind-labs-2026-11-03.md", "# Evaluation Report\n");
  writeRel(dataRoot, "output/cv-001-northwind.pdf", "%PDF-1.4 demo resume");

  if (opts.configured !== false) {
    writeRel(dataRoot, "config/profile.yml", "packet_mirror:\n  dir: packets\n");
    writeRel(dataRoot, "packets/Northwind Labs/cv-001-northwind.pdf", "%PDF-1.4 demo resume");
    writeRel(
      dataRoot,
      "packets/Northwind Labs/001-northwind-labs-2026-11-03.md",
      "# Evaluation Report\n",
    );
    writeRel(dataRoot, "packets/Northwind Labs/notes.docx", "PK-fake-docx");
    writeRel(dataRoot, "packets/Northwind Labs/bad.html", "<script>alert(1)</script>");
    try {
      symlinkSync(
        outside,
        join(dataRoot, "packets", "escape"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch {
      // Skip symlink if OS forbids it.
    }
  }

  const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
  syncApplications(wsDb.db, { dataRoot, engineDir, env: {} });
  const liveHub = createLiveHub();

  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      liveHub,
      documents: {
        db: wsDb.db,
        dataRoot,
        liveHub,
        platform: opts.platform,
        openTarget: opts.openTarget,
        hasCommand: opts.hasCommand,
      },
    }),
    onBeforeClose: () => liveHub.close(),
    onAfterClose: () => wsDb.close(),
  });

  cleanups.push(async () => {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  });

  return { port: server.port, dataRoot, base };
}

describe("Documents HTTP routes", () => {
  it("returns graceful unconfigured state when packet_mirror.dir is unset", async () => {
    const { port } = await createTestServer({ configured: false });
    const res = await rawRequest(port, { path: "/api/documents" });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(true);
    expect(body.configured).toBe(false);
    expect(body.entries).toEqual([]);
  });

  it("streams allowed packet types with CSP + nosniff and blocks traversal, symlinks, and HTML", async () => {
    const { port, dataRoot } = await createTestServer();

    const pdf = await rawRequest(port, {
      path: "/packet?f=" + encodeURIComponent("Northwind Labs/cv-001-northwind.pdf"),
    });
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.headers["x-content-type-options"]).toBe("nosniff");
    expect(pdf.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(pdf.body).toBe("%PDF-1.4 demo resume");

    const head = await rawRequest(port, {
      method: "HEAD",
      path: "/packet?f=" + encodeURIComponent("Northwind Labs/cv-001-northwind.pdf"),
    });
    expect(head.status).toBe(200);
    expect(head.body).toBe("");

    const docx = await rawRequest(port, {
      path: "/packet?f=" + encodeURIComponent("Northwind Labs/notes.docx"),
    });
    expect(docx.status).toBe(200);
    expect(docx.headers["content-disposition"]).toContain('attachment; filename="notes.docx"');

    const html = await rawRequest(port, {
      path: "/packet?f=" + encodeURIComponent("Northwind Labs/bad.html"),
    });
    expect(html.status).toBe(403);

    const traversal = await rawRequest(port, {
      path: "/packet?f=" + encodeURIComponent("../outside/secret.pdf"),
    });
    expect(traversal.status).toBe(400);

    // Symlink escape if symlink was created
    const escaped = await rawRequest(port, {
      path: "/packet?f=" + encodeURIComponent("escape/secret.pdf"),
    });
    expect([400, 404]).toContain(escaped.status);
    expect(escaped.body).not.toContain("%PDF-secret");

    // Directory cannot be streamed as a file
    const dirReq = await rawRequest(port, {
      path: "/packet?f=" + encodeURIComponent("Northwind Labs"),
    });
    expect(dirReq.status).toBe(404);
    expect(dataRoot).toBeTruthy();
  });

  it("enforces same-origin + X-Dashboard, Zod .strict(), 501 on unsupported platforms, and 200 on Windows/macOS/Linux", async () => {
    const opened: { path: string; kind: string }[] = [];
    const { port } = await createTestServer({
      platform: "linux",
      hasCommand: () => false,
      openTarget: async (targetPath, kind) => {
        opened.push({ path: targetPath, kind });
      },
    });

    // Missing X-Dashboard header -> 403
    const noHeader = await rawRequest(port, {
      method: "POST",
      path: "/api/open-folder",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ rel: "" }),
    });
    expect(noHeader.status).toBe(403);

    // Wrong origin -> 403
    const badOrigin = await rawRequest(port, {
      method: "POST",
      path: "/api/open-folder",
      headers: {
        Origin: "https://evil.example",
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ rel: "" }),
    });
    expect(badOrigin.status).toBe(403);

    // Unknown field rejected by Zod .strict()
    const extraField = await rawRequest(port, {
      method: "POST",
      path: "/api/open-folder",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ rel: "", extra: true }),
    });
    expect(extraField.status).toBe(400);

    // Linux without xdg-open -> 501 cleanly
    const linuxRes = await rawRequest(port, {
      method: "POST",
      path: "/api/open-folder",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ rel: "Northwind Labs" }),
    });
    expect(linuxRes.status).toBe(501);
    expect(opened).toEqual([]);

    // Unsupported platform -> 501 cleanly
    const bsdSrv = await createTestServer({
      platform: "freebsd",
      openTarget: async (targetPath, kind) => {
        opened.push({ path: targetPath, kind });
      },
    });
    const bsdRes = await rawRequest(bsdSrv.port, {
      method: "POST",
      path: "/api/open-folder",
      headers: {
        Origin: `http://127.0.0.1:${bsdSrv.port}`,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ rel: "Northwind Labs" }),
    });
    expect(bsdRes.status).toBe(501);
    expect(opened).toEqual([]);

    // macOS and Linux (with xdg-open) invoke confined opener cleanly
    for (const osName of ["darwin", "linux"] as const) {
      const osSrv = await createTestServer({
        platform: osName,
        hasCommand: () => true,
        openTarget: async (targetPath, kind) => {
          opened.push({ path: targetPath, kind });
        },
      });
      const osRes = await rawRequest(osSrv.port, {
        method: "POST",
        path: "/api/open-folder",
        headers: {
          Origin: `http://127.0.0.1:${osSrv.port}`,
          "X-Dashboard": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ rel: "Northwind Labs" }),
      });
      expect(osRes.status).toBe(200);
    }
    expect(opened).toHaveLength(2);
    opened.length = 0;

    // Windows platform invokes confined opener cleanly
    const winSrv = await createTestServer({
      platform: "win32",
      openTarget: async (targetPath, kind) => {
        opened.push({ path: targetPath, kind });
      },
    });
    const winFolder = await rawRequest(winSrv.port, {
      method: "POST",
      path: "/api/open-folder",
      headers: {
        Origin: `http://127.0.0.1:${winSrv.port}`,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ rel: "Northwind Labs" }),
    });
    expect(winFolder.status).toBe(200);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.kind).toBe("folder");

    const winFile = await rawRequest(winSrv.port, {
      method: "POST",
      path: "/api/open-file",
      headers: {
        Origin: `http://127.0.0.1:${winSrv.port}`,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ rel: "Northwind Labs/cv-001-northwind.pdf" }),
    });
    expect(winFile.status).toBe(200);
    expect(opened).toHaveLength(2);
    expect(opened[1]?.kind).toBe("file");

    // Disallowed executable/HTML file types rejected on open-file
    const badHtml = await rawRequest(winSrv.port, {
      method: "POST",
      path: "/api/open-file",
      headers: {
        Origin: `http://127.0.0.1:${winSrv.port}`,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ rel: "Northwind Labs/bad.html" }),
    });
    expect(badHtml.status).toBe(403);

    // Traversal on open-file rejected
    const badFile = await rawRequest(winSrv.port, {
      method: "POST",
      path: "/api/open-file",
      headers: {
        Origin: `http://127.0.0.1:${winSrv.port}`,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ rel: "../outside/secret.pdf" }),
    });
    expect(badFile.status).toBe(400);
  });

  it("syncs packets via POST /api/documents/sync", async () => {
    const { port } = await createTestServer();
    const res = await rawRequest(port, {
      method: "POST",
      path: "/api/documents/sync",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "X-Dashboard": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ dryRun: false }),
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(true);
    expect(Array.isArray(body.actions)).toBe(true);
  });
});
