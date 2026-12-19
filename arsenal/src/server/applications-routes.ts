import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "../db/database.ts";
import { queryOverview } from "../applications/overview.ts";
import {
  applicationDetailQuerySchema,
  applicationsListQuerySchema,
  InvalidQueryError,
  queryApplicationDetail,
  queryApplicationsList,
  queryApplicationsStates,
  isValidStatusQuery,
} from "../applications/query.ts";
import { HttpError, sendJson, type Route } from "./app.ts";

export interface ApplicationsRoutesOptions {
  db: Database;
  now?: () => Date;
}

/**
 * Extracts query params into a record with no prototype, so keys such as
 * "__proto__" are ordinary keys that validation can reject. Duplicate keys are refused.
 */
export function parseQueryRecord(req: IncomingMessage): Record<string, string> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const record = Object.create(null) as Record<string, string>;
  for (const [key, value] of url.searchParams.entries()) {
    if (Object.hasOwn(record, key)) {
      throw new HttpError(400, "bad_query", "Duplicate query parameter is not allowed.");
    }
    record[key] = value;
  }
  return record;
}

function ensureOpen(db: Database): void {
  if (!db.isOpen) {
    throw new HttpError(503, "index_unavailable", "The local index is not available.");
  }
}

function rethrowQuery(error: unknown): never {
  if (error instanceof InvalidQueryError) {
    throw new HttpError(400, "bad_query", error.message);
  }
  throw error;
}

/**
 * Read-only Applications and Overview API routes, all validated with Zod. Query
 * parameters are validated before any database or disk access. Reads never
 * re-scan the workspace: startup sync and the watcher sync (before each
 * refresh) keep the index current.
 */
export function applicationsRoutes(options: ApplicationsRoutesOptions): Route[] {
  const listHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    const rawQuery = parseQueryRecord(req);
    if (!applicationsListQuerySchema.safeParse(rawQuery).success) {
      throw new HttpError(400, "bad_query", "Invalid query parameters.");
    }
    ensureOpen(options.db);
    // The status names come from the saved state list, checked before any other read.
    if (!isValidStatusQuery(options.db, rawQuery.status)) {
      throw new HttpError(400, "bad_query", "Unknown status filter.");
    }
    let payload;
    try {
      payload = queryApplicationsList(options.db, {
        rawQuery,
        ...(options.now ? { now: options.now } : {}),
      });
    } catch (error) {
      rethrowQuery(error);
    }
    sendJson(res, 200, payload);
  };

  const detailHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    const rawQuery = parseQueryRecord(req);
    if (!applicationDetailQuerySchema.safeParse(rawQuery).success) {
      throw new HttpError(400, "bad_query", "Invalid application id.");
    }
    ensureOpen(options.db);
    let payload;
    try {
      payload = queryApplicationDetail(options.db, { rawQuery });
    } catch (error) {
      rethrowQuery(error);
    }
    if (payload === null) {
      throw new HttpError(404, "not_found", "Application not found.");
    }
    sendJson(res, 200, payload);
  };

  const statesHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    const rawQuery = parseQueryRecord(req);
    if (Object.keys(rawQuery).length > 0) {
      throw new HttpError(400, "bad_query", "This endpoint takes no query parameters.");
    }
    ensureOpen(options.db);
    const payload = queryApplicationsStates(options.db);
    sendJson(res, 200, payload);
  };

  const overviewHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    const rawQuery = parseQueryRecord(req);
    if (Object.keys(rawQuery).length > 0) {
      throw new HttpError(400, "bad_query", "This endpoint takes no query parameters.");
    }
    ensureOpen(options.db);
    const payload = queryOverview(options.db, options.now ? { now: options.now } : {});
    sendJson(res, 200, payload);
  };

  return [
    { method: "GET", path: "/api/applications", handler: listHandler },
    { method: "GET", path: "/api/applications/detail", handler: detailHandler },
    { method: "GET", path: "/api/applications/states", handler: statesHandler },
    { method: "GET", path: "/api/overview", handler: overviewHandler },
  ];
}
