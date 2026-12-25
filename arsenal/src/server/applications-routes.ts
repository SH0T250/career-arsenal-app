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
import {
  applicationUpdateBodySchema,
  ApplicationWriteError,
  createWriteQueue,
  isWorkspaceTrackerWritable,
  updateApplication,
} from "../applications/writer.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import type { LiveHub } from "./events.ts";

/** Maximum request body size for PATCH /api/applications/detail (16 KB). */
const MAX_UPDATE_BODY_BYTES = 16 * 1024;

export interface ApplicationsWorkspaceWriteOptions {
  dataRoot: string;
  engineDir: string;
  env?: NodeJS.ProcessEnv;
  liveHub?: LiveHub;
}

export interface ApplicationsRoutesOptions {
  db: Database;
  now?: () => Date;
  /** Workspace folder, used to read the scan run log for the Overview status lights. */
  dataRoot?: string | undefined;
  workspace?: ApplicationsWorkspaceWriteOptions;
  /** Optional secondary API modules mounted alongside /api/overview. */
  overviewModules?: readonly string[];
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

function isJsonContentType(header: string | undefined): boolean {
  if (typeof header !== "string") return false;
  const mediaType = header.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function assertSameSiteFetch(req: IncomingMessage): void {
  const fetchSite = req.headers["sec-fetch-site"];
  if (fetchSite !== "same-origin") {
    throw new HttpError(403, "origin_not_allowed", "Writes must come from this page.");
  }
}

/**
 * Applications and Overview API routes, all validated with Zod. Read routes
 * never re-scan the workspace: startup sync and the watcher sync keep the
 * index current. When workspace write options are wired, PATCH
 * /api/applications/detail performs a serialized file-first write to
 * applications.md and status-log.tsv, then syncs SQLite and broadcasts SSE.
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
      const writable =
        options.workspace !== undefined &&
        isWorkspaceTrackerWritable({
          dataRoot: options.workspace.dataRoot,
          engineDir: options.workspace.engineDir,
          ...(options.workspace.env ? { env: options.workspace.env } : {}),
        });
      payload = queryApplicationDetail(options.db, { rawQuery, writable });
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
    if (options.overviewModules && options.overviewModules.length > 0) {
      res.setHeader("X-Arsenal-Modules", options.overviewModules.join(","));
    }
    const rawQuery = parseQueryRecord(req);
    if (Object.keys(rawQuery).length > 0) {
      throw new HttpError(400, "bad_query", "This endpoint takes no query parameters.");
    }
    ensureOpen(options.db);
    const payload = queryOverview(options.db, {
      ...(options.now ? { now: options.now } : {}),
      ...((options.dataRoot ?? options.workspace?.dataRoot)
        ? { dataRoot: options.dataRoot ?? options.workspace?.dataRoot }
        : {}),
    });
    sendJson(res, 200, payload);
  };

  const routes: Route[] = [
    { method: "GET", path: "/api/applications", handler: listHandler },
    { method: "GET", path: "/api/applications/detail", handler: detailHandler },
    { method: "GET", path: "/api/applications/states", handler: statesHandler },
    { method: "GET", path: "/api/overview", handler: overviewHandler },
  ];

  if (options.workspace) {
    const workspace = options.workspace;
    const writeQueue = createWriteQueue();
    const updateDetailHandler = async (
      req: IncomingMessage,
      res: ServerResponse,
    ): Promise<void> => {
      res.setHeader("Cache-Control", "no-store");
      assertSameSiteFetch(req);
      if (!isJsonContentType(req.headers["content-type"])) {
        throw new HttpError(
          415,
          "unsupported_media_type",
          "Content-Type must be application/json.",
        );
      }
      const rawQuery = parseQueryRecord(req);
      if (Object.keys(rawQuery).length > 0) {
        throw new HttpError(400, "bad_query", "This endpoint takes no query parameters.");
      }
      const rawBody = await readJson(req, MAX_UPDATE_BODY_BYTES);
      const parsed = applicationUpdateBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new HttpError(
          400,
          "bad_body",
          parsed.error.issues[0]?.message ?? "Invalid update payload.",
        );
      }
      ensureOpen(options.db);
      try {
        const payload = await updateApplication({
          db: options.db,
          dataRoot: workspace.dataRoot,
          engineDir: workspace.engineDir,
          ...(workspace.env ? { env: workspace.env } : {}),
          ...(workspace.liveHub ? { liveHub: workspace.liveHub } : {}),
          queue: writeQueue,
          input: parsed.data,
          ...(options.now ? { now: options.now } : {}),
        });
        sendJson(res, 200, payload);
      } catch (error) {
        if (error instanceof ApplicationWriteError) {
          throw new HttpError(error.status, error.code, error.message);
        }
        throw error;
      }
    };
    routes.push({
      method: "PATCH",
      path: "/api/applications/detail",
      handler: updateDetailHandler,
    });
  }

  return routes;
}
