import { realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { HttpError, sendJson, systemCode, type Route } from "./app.ts";
import { isInside, streamConfinedFile } from "./files.ts";

/**
 * Where the browser asks for the logo. The one copy lives in docs/assets and is
 * never edited or duplicated, so this route reads it in place.
 */
export const BRAND_MARK_PATH = "/brand/career-arsenal-mark.svg";

const BRAND_MARK_FILE = "career-arsenal-mark.svg";

/** The folder that holds the logo, under the repository root. */
export function brandAssetsDir(repoRoot: string): string {
  return resolve(repoRoot, "docs", "assets");
}

/** Codes that mean "that folder is not there", as in a sparse checkout. Anything else is a real fault. */
const MISSING_CODES = new Set(["ENOENT", "ENOTDIR"]);

/**
 * The real folder that holds the logo, or null when it is missing or its real
 * location is outside the real repository root. A link or junction on the way
 * to docs/assets could otherwise move the folder the file-level check trusts.
 * Faults other than "not there" are thrown, so they answer 500 and are logged.
 */
export async function confinedBrandDir(repoRoot: string): Promise<string | null> {
  try {
    const [realRoot, realAssets] = await Promise.all([
      realpath(repoRoot),
      realpath(brandAssetsDir(repoRoot)),
    ]);
    return isInside(realRoot, realAssets) ? realAssets : null;
  } catch (error) {
    const code = systemCode(error);
    if (code !== undefined && MISSING_CODES.has(code)) return null;
    throw error;
  }
}

/**
 * Every route the app answers besides static files. serve.ts and the tests use
 * the same list, so what the tests check is what npm start serves.
 */
export function appRoutes(repoRoot: string): Route[] {
  // One fixed file name, never taken from the request, through the confined-file helper.
  const serveMark = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const dir = await confinedBrandDir(repoRoot);
    if (dir === null || !(await streamConfinedFile(res, dir, BRAND_MARK_FILE))) {
      throw new HttpError(404, "not_found", "File not found.");
    }
  };
  return [
    {
      method: "GET",
      path: "/api/health",
      handler: (_req, res) => sendJson(res, 200, { ok: true }),
    },
    { method: "GET", path: BRAND_MARK_PATH, handler: serveMark },
    { method: "HEAD", path: BRAND_MARK_PATH, handler: serveMark },
  ];
}
