import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "../db/database.ts";
import {
  platformStatusMutationResponseSchema,
  platformStatusPostSchema,
  platformsResponseSchema,
} from "../platforms/schema.ts";
import { buildPlatforms, setPlatformStatus } from "../platforms/store.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import type { LiveHub } from "./events.ts";

const MAX_PLATFORMS_BODY_BYTES = 10 * 1024;

export interface PlatformsRoutesOptions {
  db: Database;
  dataRoot: string;
  liveHub?: LiveHub;
  now?: () => Date;
}

function assertNoQuery(req: IncomingMessage): void {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if ([...url.searchParams.keys()].length > 0) {
    throw new HttpError(400, "unexpected_query", "This endpoint does not accept query parameters.");
  }
}

function ensureOpen(db: Database): void {
  if (!db.isOpen) {
    throw new HttpError(503, "db_unavailable", "The local database is not open.");
  }
}

function isJsonContentType(header: string | undefined): boolean {
  if (!header) return false;
  const mediaType = header.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

/**
 * Routes for the Platforms page:
 * - GET  /api/platforms   curated AI-training + local/freelance platform cards, statuses, Craigslist scan rows
 * - POST /api/platforms   update a platform's personal status
 */
export function platformsRoutes(options: PlatformsRoutesOptions): Route[] {
  const getHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    ensureOpen(options.db);
    const payload = platformsResponseSchema.parse(
      buildPlatforms(options.db, options.dataRoot, options.now ? { now: options.now() } : {}),
    );
    sendJson(res, 200, payload);
  };

  const postHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    if (!isJsonContentType(req.headers["content-type"])) {
      throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
    }
    assertNoQuery(req);
    ensureOpen(options.db);
    const rawBody = await readJson(req, MAX_PLATFORMS_BODY_BYTES);
    const parsed = platformStatusPostSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(400, "invalid_payload", "Unknown platform or status.");
    }
    const result = setPlatformStatus(
      options.db,
      options.dataRoot,
      parsed.data,
      options.now ? { now: options.now() } : {},
    );
    if (!result.ok) {
      throw new HttpError(400, "invalid_payload", result.error ?? "Unknown platform or status.");
    }
    options.liveHub?.broadcastRefresh();
    const response = platformStatusMutationResponseSchema.parse({
      ok: true,
      id: result.id,
      status: result.status,
      statusAt: result.statusAt,
    });
    sendJson(res, 200, response);
  };

  return [
    { method: "GET", path: "/api/platforms", handler: getHandler },
    { method: "POST", path: "/api/platforms", handler: postHandler },
  ];
}
