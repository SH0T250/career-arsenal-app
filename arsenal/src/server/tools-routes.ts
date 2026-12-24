import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "../db/database.ts";
import {
  prefsOpBodySchema,
  prefsResponseSchema,
  recheckBodySchema,
  recheckResponseSchema,
  toolsResponseSchema,
} from "../tools/schema.ts";
import { createToolsStore, ToolsStoreError, type ToolsStore } from "../tools/store.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import type { LiveHub } from "./events.ts";

const MAX_RECHECK_BODY_BYTES = 2048;
const MAX_PREFS_BODY_BYTES = 4096;

export interface ToolsRoutesOptions {
  dataRoot: string;
  repoRoot: string;
  engineDir?: string;
  db: Database;
  liveHub?: LiveHub;
  now?: () => number;
  store?: ToolsStore;
}

function assertNoQuery(req: IncomingMessage): void {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if ([...url.searchParams.keys()].length > 0) {
    throw new HttpError(400, "unexpected_query", "This endpoint does not accept query parameters.");
  }
}

function isJsonContentType(header: string | undefined): boolean {
  if (!header) return false;
  const mediaType = header.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function assertDbOpen(db: Database): void {
  if (!db.isOpen) {
    throw new HttpError(503, "db_closed", "The local database is closed.");
  }
}

function rethrowAsHttp(error: unknown): never {
  if (error instanceof HttpError) throw error;
  if (error instanceof ToolsStoreError) {
    throw new HttpError(error.status, error.code, error.message);
  }
  throw error;
}

/**
 * Routes for the Tools and connectors page:
 * - GET  /api/tools          status lights, reasons, details, and connector statuses
 * - POST /api/tools/recheck  re-run local checks (one tool or all) and refresh cache
 * - POST /api/tools/prefs    hide/show a row or save/clear a row note
 */
export function toolsRoutes(options: ToolsRoutesOptions): Route[] {
  const store =
    options.store ??
    createToolsStore({
      dataRoot: options.dataRoot,
      repoRoot: options.repoRoot,
      ...(options.engineDir !== undefined ? { engineDir: options.engineDir } : {}),
      db: options.db,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });

  return [
    {
      method: "GET",
      path: "/api/tools",
      handler: (req: IncomingMessage, res: ServerResponse): void => {
        res.setHeader("Cache-Control", "no-store");
        assertNoQuery(req);
        assertDbOpen(options.db);
        try {
          const payload = toolsResponseSchema.parse(store.view());
          sendJson(res, 200, payload);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
    {
      method: "POST",
      path: "/api/tools/recheck",
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        res.setHeader("Cache-Control", "no-store");
        assertNoQuery(req);
        assertDbOpen(options.db);
        if (!isJsonContentType(req.headers["content-type"])) {
          throw new HttpError(
            415,
            "unsupported_media_type",
            "Request Content-Type must be application/json.",
          );
        }
        const raw = await readJson(req, MAX_RECHECK_BODY_BYTES);
        const parsed = recheckBodySchema.safeParse(raw);
        if (!parsed.success) {
          throw new HttpError(400, "invalid_body", "That tool is not in the list.");
        }
        const target = parsed.data.id ?? "all";
        try {
          const data = store.recheck(target);
          options.liveHub?.broadcastRefresh();
          const payload = recheckResponseSchema.parse({
            ok: true,
            started: target,
            data,
          });
          sendJson(res, 200, payload);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
    {
      method: "POST",
      path: "/api/tools/prefs",
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        res.setHeader("Cache-Control", "no-store");
        assertNoQuery(req);
        assertDbOpen(options.db);
        if (!isJsonContentType(req.headers["content-type"])) {
          throw new HttpError(
            415,
            "unsupported_media_type",
            "Request Content-Type must be application/json.",
          );
        }
        const raw = await readJson(req, MAX_PREFS_BODY_BYTES);
        const parsed = prefsOpBodySchema.safeParse(raw);
        if (!parsed.success) {
          throw new HttpError(400, "invalid_body", "Invalid tool preference update.");
        }
        try {
          const result = store.updatePrefs(parsed.data);
          options.liveHub?.broadcastRefresh();
          const payload = prefsResponseSchema.parse({
            ok: true,
            label: result.label,
            data: result.data,
          });
          sendJson(res, 200, payload);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
  ];
}
