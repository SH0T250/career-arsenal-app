import { open, realpath, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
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
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

/** The codes that mean "that file or folder is not there". */
const MISSING_CODES: ReadonlySet<unknown> = new Set(["ENOENT", "ENOTDIR"]);

/** True for an error that only says the file or a folder on the way is missing. Never throws. */
export function isMissingError(error: unknown): boolean {
  try {
    return MISSING_CODES.has(Reflect.get(Object(error), "code"));
  } catch {
    return false;
  }
}

export function contentTypeFor(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/** True when child is parent or sits below it. path.relative ignores case on Windows (see below). */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * True when child is parent or below it, by the strings AND by the real folders.
 * The string check uses path.relative, which ignores case on Windows. That is
 * wrong in a parent folder switched to case-sensitive mode, where "Public" and
 * "public" can be two different folders. So after the string check passes, this
 * walks up from child, and some folder on the way must be the very same folder
 * as parent: the same device and file number, whatever the spelling. Both paths
 * must already be real paths. When the file system reports no file numbers (zero),
 * the string check is all there is.
 */
export type StatIdentity = (
  path: string,
  options: { bigint: true },
) => Promise<{ dev: bigint; ino: bigint }>;

export async function isInsideByIdentity(
  parent: string,
  child: string,
  statFn: StatIdentity = stat,
): Promise<boolean> {
  if (!isInside(parent, child)) return false;
  // Exact-case match on real paths means child is already under parent without walking stats.
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  if (child === parent || child.startsWith(prefix)) return true;
  const parentStat = await statFn(parent, { bigint: true });
  let current = child;
  for (;;) {
    const here = await statFn(current, { bigint: true });
    if (parentStat.ino === 0n || here.ino === 0n) return true;
    if (here.dev === parentStat.dev && here.ino === parentStat.ino) return true;
    const above = dirname(current);
    if (above === current) return false;
    current = above;
  }
}

/**
 * Resolves a relative path under baseDir and follows every link, symlink or
 * junction, to the real file. Returns null unless that real file is still
 * inside the real baseDir.
 */
export async function confinedRealPath(
  baseDir: string,
  relPath: string,
  options: StrictOption = {},
): Promise<string | null> {
  let realBase: string;
  try {
    realBase = await realpath(baseDir);
  } catch (error) {
    // Strict callers (like the logo route) already resolved baseDir once; if it vanishes
    // between lookups, answer null (404) instead of 500. Non-strict staticDir errors still throw.
    if (options.strict && isMissingError(error)) return null;
    throw error;
  }
  const candidate = resolve(realBase, relPath);
  if (!isInside(realBase, candidate)) return null;
  let real: string;
  try {
    real = await realpath(candidate);
  } catch (error) {
    // Strict: only "not there" means null. A permission error or any other fault is thrown.
    if (options.strict && !isMissingError(error)) throw error;
    return null;
  }
  try {
    return (await isInsideByIdentity(realBase, real)) ? real : null;
  } catch (error) {
    // The file or a folder vanished between the two checks. Same rule as above.
    if (options.strict && !isMissingError(error)) throw error;
    return null;
  }
}

/**
 * strict: answer null only for a missing file or folder. Any other failure, such as
 * a permission error, is thrown so the caller answers 500 and logs it. The default
 * (false) turns every failure into "not found", which static files use.
 */
export interface StrictOption {
  strict?: boolean;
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
  options: StrictOption = {},
): Promise<boolean> {
  const real = await confinedRealPath(baseDir, relPath, options);
  if (!real) return false;
  // Known limitations, accepted for a single-user app on loopback:
  // 1. The real location is checked, then the file is opened by name. A program that can
  //    already write inside the served folder, or in a folder above it, could swap a file or
  //    folder for a link in that instant. Such a program can already change what the app serves,
  //    so this is outside the threat model (a web page in the browser).
  // 2. On Windows, path.relative compares names ignoring case. That is right for default NTFS.
  //    In a parent folder switched to case-sensitive mode, a sibling could have the served
  //    folder's name in other case ("Public" next to "public"). confinedRealPath therefore also
  //    checks, by device and file number, that the real file sits under the real served folder.
  // shortcut: re-verify the opened handle if this helper ever serves folders other users can write.
  const handle = await open(real, "r").catch((error: unknown) => {
    if (options.strict && !isMissingError(error)) throw error;
    return null;
  });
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
