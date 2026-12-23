import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readWorkspaceProfile } from "../profile/reader.ts";
import { withWorkspaceLock } from "../targeting/presets.ts";
import { profileResponseSchema } from "../profile/schema.ts";
import { HttpError, sendJson, type Route } from "./app.ts";
import { TargetingError } from "../targeting/presets.ts";

export interface ProfileRoutesOptions {
  dataRoot: string;
  engineDir?: string;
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
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    // Share the targeting workspace lock so a read never observes a half-applied preset switch.
    const snapshot = profileResponseSchema.parse(
      await withWorkspaceLock(
        options.dataRoot,
        async () => readWorkspaceProfile(options.dataRoot),
        options.engineDir !== undefined ? { engineDir: options.engineDir } : {},
      ).catch((error: unknown) => {
        if (error instanceof TargetingError) {
          throw new HttpError(error.status, error.code, error.message);
        }
        throw error;
      }),
    );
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
