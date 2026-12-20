import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readWorkspaceProfile } from "../profile/reader.ts";
import { profileResponseSchema } from "../profile/schema.ts";
import { sendJson, type Route } from "./app.ts";

export interface ProfileRoutesOptions {
  dataRoot: string;
}

function computeWeakEtag(payload: string): string {
  const digest = createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 24);
  return `W/"${digest}"`;
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (typeof header !== "string") return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  const normalizedTarget = etag.replace(/^W\//, "");
  for (const part of trimmed.split(",")) {
    const token = part.trim().replace(/^W\//, "");
    if (token === normalizedTarget) return true;
  }
  return false;
}

/**
 * Read-only Profile API route (GET /api/profile). Reads config/profile.yml,
 * cv.md, modes/_profile.md, and modes/_brief.md from the confined workspace
 * root, validates with Zod, and supports conditional GET via weak ETag.
 */
export function profileRoutes(options: ProfileRoutesOptions): Route[] {
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    const snapshot = profileResponseSchema.parse(readWorkspaceProfile(options.dataRoot));
    const serialized = JSON.stringify(snapshot);
    const etag = computeWeakEtag(serialized);
    res.setHeader("ETag", etag);
    if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
      res.statusCode = 304;
      res.end();
      return;
    }
    sendJson(res, 200, snapshot);
  };

  return [{ method: "GET", path: "/api/profile", handler }];
}
