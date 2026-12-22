import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "../db/database.ts";
import {
  actionQueueCheckSchema,
  actionQueueCreateSchema,
  actionQueueDeleteSchema,
  actionQueueUpdateSchema,
  type SourceHealthContext,
} from "../action-queue/schema.ts";
import {
  ActionQueueStoreError,
  createActionQueueItem,
  deleteActionQueueItem,
  listActionQueue,
  setActionQueueItemDone,
  updateActionQueueItem,
} from "../action-queue/store.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import type { LiveHub } from "./events.ts";
import { DASHBOARD_HEADER, isSameOrigin } from "./security.ts";

export const MAX_ACTION_QUEUE_BODY_BYTES = 16_384;

export interface ActionQueueRoutesOptions {
  db: Database;
  liveHub?: LiveHub;
  now?: () => Date;
  getSourceHealth?: () => SourceHealthContext | null;
}

function ensureOpen(db: Database): void {
  if (!db.isOpen) {
    throw new HttpError(503, "db_unavailable", "The local database is not open.");
  }
}

function assertNoQuery(req: IncomingMessage): void {
  const url = req.url ?? "";
  if (url.includes("?")) {
    throw new HttpError(400, "unexpected_query", "This endpoint does not take query parameters.");
  }
}

function assertWriteRequest(req: IncomingMessage): void {
  const host = req.headers.host;
  const origin = req.headers.origin;
  if (!host || !isSameOrigin(origin, host)) {
    throw new HttpError(403, "bad_origin", "Writes must come from this dashboard.");
  }
  const dashHeader = req.headers[DASHBOARD_HEADER];
  if (dashHeader !== "1") {
    throw new HttpError(403, "missing_dashboard_header", "Writes need the X-Dashboard: 1 header.");
  }
  assertNoQuery(req);
}

function rethrowStoreError(error: unknown): never {
  if (error instanceof ActionQueueStoreError) {
    throw new HttpError(error.status, error.code, error.message);
  }
  throw error;
}

/**
 * Routes for the local Action Queue strip:
 * - GET    /api/action-queue        list open items, completed items, and auto-close counts
 * - POST   /api/action-queue        create an action queue item
 * - POST   /api/action-queue/check  check off or restore an item (never deletes)
 * - PATCH  /api/action-queue        update an action queue item with optimistic version check
 * - DELETE /api/action-queue        delete an action queue item with optimistic version check
 */
export function actionQueueRoutes(options: ActionQueueRoutesOptions): Route[] {
  const storeOptions = () => ({
    ...(options.now ? { now: options.now } : {}),
    ...(options.getSourceHealth ? { sourceHealth: options.getSourceHealth() } : {}),
  });

  const getHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    ensureOpen(options.db);
    const payload = listActionQueue(options.db, storeOptions());
    sendJson(res, 200, payload);
  };

  const postHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_ACTION_QUEUE_BODY_BYTES);
    const parsed = actionQueueCreateSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid action queue item payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const item = createActionQueueItem(
        options.db,
        parsed.data,
        options.now ? { now: options.now } : {},
      );
      options.liveHub?.broadcastRefresh();
      sendJson(res, 201, { ok: true, item });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const checkHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_ACTION_QUEUE_BODY_BYTES);
    const parsed = actionQueueCheckSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid action queue check payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const result = setActionQueueItemDone(
        options.db,
        parsed.data,
        options.now ? { now: options.now } : {},
      );
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const patchHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_ACTION_QUEUE_BODY_BYTES);
    const parsed = actionQueueUpdateSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid action queue update payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const item = updateActionQueueItem(
        options.db,
        parsed.data,
        options.now ? { now: options.now } : {},
      );
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, item });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const deleteHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_ACTION_QUEUE_BODY_BYTES);
    const parsed = actionQueueDeleteSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid action queue delete payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const result = deleteActionQueueItem(options.db, parsed.data);
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  return [
    { method: "GET", path: "/api/action-queue", handler: getHandler },
    { method: "POST", path: "/api/action-queue", handler: postHandler },
    { method: "POST", path: "/api/action-queue/check", handler: checkHandler },
    { method: "PATCH", path: "/api/action-queue", handler: patchHandler },
    { method: "DELETE", path: "/api/action-queue", handler: deleteHandler },
  ];
}
