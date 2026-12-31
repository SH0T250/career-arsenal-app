import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { cleanUrl, formatWebsitesCsv, isPrivateUrl, scrubTextUrls } from "../websites/builder.ts";
import { buildWebsitesXlsx } from "../websites/xlsx.ts";
import { websitesDirectorySchema, type WebsitesDirectory } from "../websites/schema.ts";
import { HttpError, sendJson, type Route } from "./app.ts";

const MAX_WEBSITES_JSON_BYTES = 8 * 1024 * 1024;
const MAX_WEBSITES_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;

export interface WebsitesRoutesOptions {
  dataRoot: string;
}

function assertNoQuery(req: IncomingMessage): void {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if ([...url.searchParams.keys()].length > 0) {
    throw new HttpError(400, "unexpected_query", "This endpoint does not accept query parameters.");
  }
}

function isUnderRoot(realRoot: string, child: string): boolean {
  const rel = relative(realRoot, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

function readConfinedBuffer(dataRoot: string, filename: string, maxBytes: number): Buffer | null {
  let realRoot: string;
  let realFile: string;
  try {
    realRoot = realpathSync(resolve(dataRoot));
    const candidate = join(realRoot, "data", filename);
    const ls = lstatSync(candidate);
    if (!ls.isFile() && !ls.isSymbolicLink()) return null;
    realFile = realpathSync(candidate);
    if (!isUnderRoot(realRoot, realFile)) return null;
  } catch {
    return null;
  }

  let fd: number | null = null;
  try {
    const expected = statSync(realFile);
    if (!expected.isFile() || expected.size > maxBytes) return null;
    fd = openSync(realFile, constants.O_RDONLY | NOFOLLOW_FLAG);
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.size > maxBytes) return null;
    if (actual.dev !== expected.dev || actual.ino !== expected.ino) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.alloc(Math.min(65_536, maxBytes + 1));
    for (;;) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, maxBytes + 1 - total), null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Routes for the Powerful Websites page:
 * - GET /api/websites              websites directory JSON (validated + https-only URLs)
 * - GET /download/websites.csv     downloadable CSV attachment
 * - GET /download/websites.xlsx    downloadable Excel workbook attachment
 */
export function websitesRoutes(options: WebsitesRoutesOptions): Route[] {
  /** Reads, validates, and sanitizes the directory JSON. Null when it has not been built. */
  const loadSanitizedDirectory = (): WebsitesDirectory | null => {
    const buf = readConfinedBuffer(
      options.dataRoot,
      "websites-directory.json",
      MAX_WEBSITES_JSON_BYTES,
    );
    if (buf === null) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(buf.toString("utf8"));
    } catch {
      throw new HttpError(500, "invalid_directory", "Websites directory file is not valid JSON.");
    }
    const parsed = websitesDirectorySchema.safeParse(raw);
    if (!parsed.success) {
      throw new HttpError(
        500,
        "invalid_directory",
        "Websites directory file has an unexpected shape.",
      );
    }
    // Sanitize all external URLs to https:// and strip private links on read as defense-in-depth.
    const safePublicUrl = (u: string): string => (u && !isPrivateUrl(u) ? cleanUrl(u) : "");
    const rows = parsed.data.rows.map((row) => ({
      ...row,
      category: scrubTextUrls(row.category),
      name: scrubTextUrls(row.name),
      url: safePublicUrl(row.url),
      demo: safePublicUrl(row.demo),
      noteLinks: row.noteLinks.map((u) => safePublicUrl(u)).filter(Boolean),
      notes: scrubTextUrls(row.notes),
      does: scrubTextUrls(row.does),
      status: scrubTextUrls(row.status),
      checked: scrubTextUrls(row.checked),
    }));
    return {
      ...parsed.data,
      categories: [...new Set(rows.map((r) => r.category))].sort((a, b) => a.localeCompare(b)),
      rows,
    };
  };

  const getJsonHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    const sanitized = loadSanitizedDirectory();
    if (sanitized === null) {
      throw new HttpError(404, "not_found", "Websites directory has not been built yet.");
    }
    sendJson(res, 200, sanitized);
  };

  const makeDownloadHandler =
    (ext: "csv" | "xlsx", contentType: string) =>
    (req: IncomingMessage, res: ServerResponse): void => {
      assertNoQuery(req);
      const filename = "websites-directory." + ext;
      const stored = readConfinedBuffer(options.dataRoot, filename, MAX_WEBSITES_DOWNLOAD_BYTES);
      // Rebuild the download from the sanitized directory JSON so files written by an older
      // build can never serve private or credentialed links.
      const directory = stored === null ? null : loadSanitizedDirectory();
      const buf =
        stored === null || directory === null
          ? null
          : ext === "csv"
            ? Buffer.from(formatWebsitesCsv(directory.rows), "utf8")
            : buildWebsitesXlsx(directory.rows, directory.categories);
      if (buf === null) {
        res.setHeader("Cache-Control", "no-store");
        throw new HttpError(404, "not_found", "Websites directory has not been built yet.");
      }
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": String(buf.length),
        "Content-Disposition": 'attachment; filename="' + filename + '"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(buf);
    };

  return [
    { method: "GET", path: "/api/websites", handler: getJsonHandler },
    {
      method: "GET",
      path: "/download/websites.csv",
      handler: makeDownloadHandler("csv", "text/csv; charset=utf-8"),
    },
    {
      method: "GET",
      path: "/download/websites.xlsx",
      handler: makeDownloadHandler(
        "xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      ),
    },
  ];
}
