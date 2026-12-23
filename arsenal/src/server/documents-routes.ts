import { execFile, spawn } from "node:child_process";
import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { Database } from "../db/database.ts";
import {
  listDocuments,
  loadTrackerRowsFromDb,
  readMirrorConfig,
  resolveConfinedMirrorPath,
  syncPackets,
} from "../documents/mirror.ts";
import { openTargetRequestSchema, syncDocumentsRequestSchema } from "../documents/schema.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import type { LiveHub } from "./events.ts";
import { isMissingError } from "./files.ts";

const execFileAsync = promisify(execFile);

const MAX_OPEN_BODY_BYTES = 4 * 1024;
const MAX_SYNC_BODY_BYTES = 4 * 1024;

interface PacketMimeSpec {
  contentType: string;
  attachment: boolean;
}

const PACKET_CONTENT_TYPES: Readonly<Record<string, PacketMimeSpec>> = Object.freeze({
  ".pdf": { contentType: "application/pdf", attachment: false },
  ".json": { contentType: "application/json; charset=utf-8", attachment: false },
  ".txt": { contentType: "text/plain; charset=utf-8", attachment: false },
  ".md": { contentType: "text/plain; charset=utf-8", attachment: false },
  ".docx": {
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    attachment: true,
  },
});

const TEXT_EXTENSIONS = new Set([".md", ".json", ".txt"]);

export interface DocumentsRoutesOptions {
  db: Database;
  dataRoot: string;
  liveHub?: LiveHub;
  /** Override platform check in tests. Defaults to process.platform. */
  platform?: NodeJS.Platform | undefined;
  /** Override OS opener in tests. Never uses a shell. */
  openTarget?: ((targetPath: string, kind: "file" | "folder") => Promise<void>) | undefined;
}

/**
 * Opens a confined folder or allowlisted document file on Windows without any
 * shell interpolation.
 * - explorer.exe commonly exits with status 1 even when the window opened
 *   cleanly, so exit codes 0 and 1 are treated as success.
 * - Text formats open directly in notepad.exe (argv array, no shell).
 * - Other allowlisted formats (.pdf, .docx) use Start-Process -FilePath via
 *   $env:CA_OPEN_TARGET so special characters can never execute commands.
 */
async function defaultWindowsOpen(targetPath: string, kind: "file" | "folder"): Promise<void> {
  if (kind === "folder") {
    try {
      await execFileAsync("explorer.exe", [targetPath], {
        windowsHide: true,
        timeout: 15_000,
      });
    } catch (error: unknown) {
      const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : null;
      if (code === 1) return;
      throw error;
    }
    return;
  }

  const ext = extname(targetPath).toLowerCase();
  if (TEXT_EXTENSIONS.has(ext)) {
    await new Promise<void>((resolveLaunch, rejectLaunch) => {
      const child = spawn("notepad.exe", [targetPath], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
      child.once("error", rejectLaunch);
      child.once("spawn", () => {
        child.unref();
        resolveLaunch();
      });
    });
    return;
  }

  await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:CA_OPEN_TARGET"],
    {
      windowsHide: true,
      timeout: 15_000,
      env: { ...process.env, CA_OPEN_TARGET: targetPath },
    },
  );
}

function safeDownloadFilename(filePath: string): string {
  const clean = basename(filePath).replace(/[^a-zA-Z0-9._ -]/g, "_");
  return clean || "download";
}

export function documentsRoutes(options: DocumentsRoutesOptions): Route[] {
  const platform = options.platform ?? process.platform;
  const openTarget = options.openTarget ?? defaultWindowsOpen;

  const listHandler = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const payload = await listDocuments({
      db: options.db,
      dataRoot: options.dataRoot,
    });
    sendJson(res, 200, payload);
  };

  const syncHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let rawBody: unknown = {};
    const contentLength = Number(req.headers["content-length"] ?? "0");
    if (contentLength > 0 || req.headers["transfer-encoding"]) {
      rawBody = await readJson(req, MAX_SYNC_BODY_BYTES);
    }
    const parsed = syncDocumentsRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(400, "invalid_request", "Sync request body is not valid.");
    }
    const tracker = loadTrackerRowsFromDb(options.db);
    const result = await syncPackets({
      dataRoot: options.dataRoot,
      tracker,
      dryRun: parsed.data.dryRun,
    });
    if (!parsed.data.dryRun && result.actions.length > 0) {
      options.liveHub?.broadcastRefresh();
    }
    const status = result.disabled ? 404 : result.ok ? 200 : 207;
    sendJson(res, status, result);
  };

  const packetHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const cfg = readMirrorConfig(options.dataRoot);
    if (!cfg) {
      throw new HttpError(404, "mirror_not_configured", "Packet mirror is not configured.");
    }
    const url = new URL(req.url ?? "/packet", "http://127.0.0.1");
    const rawRel = url.searchParams.get("f") ?? "";
    if (!rawRel) {
      throw new HttpError(400, "bad_path", "Missing file parameter.");
    }

    const confined = await resolveConfinedMirrorPath(cfg.dir, rawRel, "file");
    if (!confined.ok) {
      const status = confined.code === "not_found" ? 404 : 400;
      throw new HttpError(status, confined.code, confined.message);
    }

    const ext = extname(confined.realPath).toLowerCase();
    const mime = PACKET_CONTENT_TYPES[ext];
    if (!mime) {
      throw new HttpError(403, "unsupported_file_type", "This file type cannot be opened here.");
    }

    const handle = await open(confined.realPath, "r").catch((error: unknown) => {
      if (isMissingError(error)) return null;
      throw error;
    });
    if (!handle) {
      throw new HttpError(404, "not_found", "File not found.");
    }

    try {
      const stats = await handle.stat();
      if (!stats.isFile()) {
        throw new HttpError(404, "not_found", "File not found.");
      }
      const headers: Record<string, string> = {
        "Content-Type": mime.contentType,
        "Content-Length": String(stats.size),
        "Cache-Control": "no-store",
      };
      if (mime.attachment) {
        headers["Content-Disposition"] =
          `attachment; filename="${safeDownloadFilename(confined.realPath)}"`;
      }
      res.writeHead(200, headers);
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      await pipeline(handle.createReadStream({ autoClose: false }), res);
    } finally {
      await handle.close();
    }
  };

  const makeOpenHandler = (kind: "file" | "folder") => {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const cfg = readMirrorConfig(options.dataRoot);
      if (!cfg) {
        throw new HttpError(404, "mirror_not_configured", "Packet mirror is not configured.");
      }

      const rawBody = await readJson(req, MAX_OPEN_BODY_BYTES);
      const parsed = openTargetRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new HttpError(400, "invalid_request", "Request body is not valid.");
      }
      if (kind === "file" && !parsed.data.rel.trim()) {
        throw new HttpError(400, "bad_path", "File path is required.");
      }

      const confined = await resolveConfinedMirrorPath(cfg.dir, parsed.data.rel, kind);
      if (!confined.ok) {
        const status = confined.code === "not_found" ? 404 : 400;
        throw new HttpError(status, confined.code, confined.message);
      }

      if (kind === "file") {
        const ext = extname(confined.realPath).toLowerCase();
        if (!PACKET_CONTENT_TYPES[ext]) {
          throw new HttpError(
            403,
            "unsupported_file_type",
            "This file type cannot be opened here.",
          );
        }
      }

      if (platform !== "win32") {
        throw new HttpError(
          501,
          "unsupported_platform",
          "Opening folders and files in Explorer is available on Windows only.",
        );
      }

      try {
        await openTarget(confined.realPath, kind);
      } catch {
        throw new HttpError(500, "open_failed", `Could not open the ${kind}.`);
      }

      sendJson(res, 200, { ok: true, rel: confined.relPosix });
    };
  };

  return [
    { method: "GET", path: "/api/documents", handler: listHandler },
    { method: "POST", path: "/api/documents/sync", handler: syncHandler },
    { method: "GET", path: "/packet", handler: packetHandler },
    { method: "HEAD", path: "/packet", handler: packetHandler },
    { method: "POST", path: "/api/open-folder", handler: makeOpenHandler("folder") },
    { method: "POST", path: "/api/open-file", handler: makeOpenHandler("file") },
  ];
}
