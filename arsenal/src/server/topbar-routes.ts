import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "../db/database.ts";
import { searchQuerySchema, topbarQuerySchema } from "../topbar/schema.ts";
import { buildTopbarSummary, resolveTopbarProfiles, searchWorkspace } from "../topbar/store.ts";
import { HttpError, sendJson, type Route } from "./app.ts";
import { parseQueryRecord } from "./applications-routes.ts";

export interface TopbarRoutesOptions {
  db?: Database | undefined;
  dataRoot?: string | undefined;
  now?: (() => Date) | undefined;
}

/**
 * Top bar summary and global workspace search API routes:
 * - GET /api/topbar  Ready to Send count, upcoming interviews, last scan timestamp, and profiles
 * - GET /api/search  Global search across SQLite FTS5 applications, interviews, and job leads
 */
export function topbarRoutes(options: TopbarRoutesOptions = {}): Route[] {
  const getTopbar = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const raw = parseQueryRecord(req);
    const parsed = topbarQuerySchema.safeParse(raw);
    if (!parsed.success) {
      throw new HttpError(400, "bad_query", "Top bar summary does not accept query parameters.");
    }
    const payload = await buildTopbarSummary({
      db: options.db,
      dataRoot: options.dataRoot,
      now: options.now,
    });
    res.setHeader("Cache-Control", "no-store");
    sendJson(res, 200, payload);
  };

  const getSearch = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!options.db || !options.db.isOpen) {
      throw new HttpError(503, "index_unavailable", "The local index is not available.");
    }
    const raw = parseQueryRecord(req);
    const parsed = searchQuerySchema.safeParse(raw);
    if (!parsed.success) {
      throw new HttpError(400, "bad_query", "Search query parameters are not valid.");
    }
    const requestedProfile = (parsed.data.profile ?? "").trim().toLowerCase();
    if (requestedProfile !== "" && requestedProfile !== "all") {
      const profiles = await resolveTopbarProfiles(options.dataRoot);
      if (!profiles.some((profile) => profile.id === requestedProfile)) {
        throw new HttpError(
          400,
          "bad_query",
          "Search profile is not one of the configured profiles.",
        );
      }
    }
    const payload = await searchWorkspace(options.db, parsed.data.q ?? "", {
      profile: parsed.data.profile,
      limit: parsed.data.limit,
      dataRoot: options.dataRoot,
    });
    res.setHeader("Cache-Control", "no-store");
    sendJson(res, 200, payload);
  };

  return [
    { method: "GET", path: "/api/topbar", handler: getTopbar },
    { method: "GET", path: "/api/search", handler: getSearch },
  ];
}
