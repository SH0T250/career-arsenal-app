import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "../db/database.ts";
import {
  InvalidQueryError,
  queryApplicationDetail,
  queryApplicationsList,
  queryApplicationsStates,
} from "../applications/query.ts";
import { HttpError, sendJson, type Route } from "./app.ts";

export interface ApplicationsRoutesOptions {
  db: Database;
  dataRoot: string;
  engineDir: string;
  /** Optional safety-net sync before reads when files changed on disk. */
  syncIfChanged?: () => void;
  now?: () => Date;
}

/** Extracts query params into a plain record, rejecting duplicate keys. */
function parseQueryRecord(req: IncomingMessage): Record<string, string> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const record: Record<string, string> = {};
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

/** Read-only Applications API routes, all validated with Zod. */
export function applicationsRoutes(options: ApplicationsRoutesOptions): Route[] {
  const listHandler = (req: IncomingMessage, res: ServerResponse): void => {
    ensureOpen(options.db);
    options.syncIfChanged?.();
    const rawQuery = parseQueryRecord(req);
    let payload;
    try {
      payload = queryApplicationsList(options.db, {
        engineDir: options.engineDir,
        rawQuery,
        ...(options.now ? { now: options.now } : {}),
      });
    } catch (error) {
      if (error instanceof InvalidQueryError) {
        throw new HttpError(400, "bad_query", error.message);
      }
      throw error;
    }
    res.setHeader("Cache-Control", "no-store");
    sendJson(res, 200, payload);
  };

  const detailHandler = (req: IncomingMessage, res: ServerResponse): void => {
    ensureOpen(options.db);
    options.syncIfChanged?.();
    const rawQuery = parseQueryRecord(req);
    let payload;
    try {
      payload = queryApplicationDetail(options.db, {
        dataRoot: options.dataRoot,
        engineDir: options.engineDir,
        rawQuery,
      });
    } catch (error) {
      if (error instanceof InvalidQueryError) {
        throw new HttpError(400, "bad_query", error.message);
      }
      throw error;
    }
    if (payload === null) {
      throw new HttpError(404, "not_found", "Application not found.");
    }
    res.setHeader("Cache-Control", "no-store");
    sendJson(res, 200, payload);
  };

  const statesHandler = (req: IncomingMessage, res: ServerResponse): void => {
    const rawQuery = parseQueryRecord(req);
    if (Object.keys(rawQuery).length > 0) {
      throw new HttpError(400, "bad_query", "This endpoint takes no query parameters.");
    }
    const payload = queryApplicationsStates(options.engineDir);
    res.setHeader("Cache-Control", "no-store");
    sendJson(res, 200, payload);
  };

  return [
    { method: "GET", path: "/api/applications", handler: listHandler },
    { method: "GET", path: "/api/applications/detail", handler: detailHandler },
    { method: "GET", path: "/api/applications/states", handler: statesHandler },
  ];
}
