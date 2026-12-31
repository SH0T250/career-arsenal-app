import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "../db/database.ts";
import { scansResponseSchema } from "../scans/schema.ts";
import { buildScansPayload } from "../scans/store.ts";
import { HttpError, sendJson, type Route } from "./app.ts";

export interface ScansRoutesOptions {
  db: Database;
  dataRoot: string;
  now?: () => number;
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

/**
 * Routes for the Scans and Source Health page:
 * - GET /api/scans  recent scan runs, source health ledger, job board status, scan log tail, AI sort summary
 */
export function scansRoutes(options: ScansRoutesOptions): Route[] {
  const getHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    ensureOpen(options.db);
    const payload = scansResponseSchema.parse(
      buildScansPayload(options.db, options.dataRoot, options.now ? { now: options.now() } : {}),
    );
    sendJson(res, 200, payload);
  };

  return [{ method: "GET", path: "/api/scans", handler: getHandler }];
}
