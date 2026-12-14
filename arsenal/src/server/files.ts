import { open, realpath } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".pdf": "application/pdf",
};

export function contentTypeFor(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/** True when child is parent or sits below it. path.relative ignores case on Windows (see below). */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Resolves a relative path under baseDir and follows every link, symlink or
 * junction, to the real file. Returns null unless that real file is still
 * inside the real baseDir.
 */
export async function confinedRealPath(baseDir: string, relPath: string): Promise<string | null> {
  const realBase = await realpath(baseDir);
  const candidate = resolve(realBase, relPath);
  if (!isInside(realBase, candidate)) return null;
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    return null;
  }
  return isInside(realBase, real) ? real : null;
}

/**
 * Streams one regular file from inside baseDir. Returns false, having sent
 * nothing, when the file is missing, is a folder, or escapes baseDir, so the
 * caller answers 404 and an attacker learns nothing about outside files.
 */
export async function streamConfinedFile(
  res: ServerResponse,
  baseDir: string,
  relPath: string,
): Promise<boolean> {
  const real = await confinedRealPath(baseDir, relPath);
  if (!real) return false;
  // Known limitations, accepted for a single-user app on loopback:
  // 1. The real location is checked, then the file is opened by name. A program that can
  //    already write inside the served folder, or in a folder above it, could swap a file or
  //    folder for a link in that instant. Such a program can already change what the app serves,
  //    so this is outside the threat model (a web page in the browser).
  // 2. On Windows, path.relative compares names ignoring case. That is right for default NTFS.
  //    In a parent folder switched to case-sensitive mode, a sibling could have the served
  //    folder's name in other case ("Public" next to "public"). A link inside the served folder
  //    to a file in that sibling would look inside. Making that needs write access, the same
  //    local attacker as in 1.
  // shortcut: re-verify the opened handle if this helper ever serves folders other users can write.
  const handle = await open(real, "r").catch(() => null);
  if (!handle) return false;
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return false;
    res.writeHead(200, {
      "Content-Type": contentTypeFor(real),
      "Content-Length": String(stats.size),
    });
    if (res.req.method === "HEAD") {
      res.end();
      return true;
    }
    await pipeline(handle.createReadStream({ autoClose: false }), res);
    return true;
  } finally {
    await handle.close();
  }
}
