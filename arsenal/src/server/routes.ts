import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { HttpError, sendJson, type Route } from "./app.ts";
import { streamConfinedFile } from "./files.ts";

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

/**
 * Every route the app answers besides static files. serve.ts and the tests use
 * the same list, so what the tests check is what npm start serves.
 */
export function appRoutes(repoRoot: string): Route[] {
  const assets = brandAssetsDir(repoRoot);
  // One fixed file name, never taken from the request, through the confined-file helper.
  const serveMark = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!(await streamConfinedFile(res, assets, BRAND_MARK_FILE))) {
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
