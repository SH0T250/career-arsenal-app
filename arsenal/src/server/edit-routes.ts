import type { IncomingMessage, ServerResponse } from "node:http";
import {
  editFollowupBodySchema,
  editHistoryResponseSchema,
  editLayoutBodySchema,
  editMutationResponseSchema,
  editStateResponseSchema,
  editToolBodySchema,
  editUndoBodySchema,
  editUndoResponseSchema,
} from "../edit/schema.ts";
import { createEditStore, EditStoreError, type EditStore } from "../edit/store.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import type { LiveHub } from "./events.ts";

const MAX_EDIT_BODY_BYTES = 16 * 1024;

export interface EditRoutesOptions {
  dataRoot: string;
  engineDir?: string;
  liveHub?: LiveHub;
  now?: () => Date;
  store?: EditStore;
}

function assertNoQuery(req: IncomingMessage): void {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if ([...url.searchParams.keys()].length > 0) {
    throw new HttpError(400, "unexpected_query", "This endpoint does not accept query parameters.");
  }
}

function assertJsonContentType(req: IncomingMessage): void {
  const header = req.headers["content-type"];
  const mediaType = typeof header === "string" ? header.split(";")[0]?.trim().toLowerCase() : "";
  if (mediaType !== "application/json") {
    throw new HttpError(
      415,
      "unsupported_media_type",
      "Request Content-Type must be application/json.",
    );
  }
}

function rethrowAsHttp(error: unknown): never {
  if (error instanceof HttpError) throw error;
  if (error instanceof EditStoreError) {
    throw new HttpError(error.status, error.code, error.message);
  }
  throw error;
}

/**
 * Routes for the Edit mode drawer:
 * - GET  /api/edit/state     current War Room layout, follow-up dates, and recent edit history
 * - GET  /api/edit/history   recent edit backup history (up to 25 newest entries)
 * - POST /api/edit/layout    rename, hide/show, reorder, or reset War Room panels
 * - POST /api/edit/tool      hide/show or add/clear a note on a Tools and connectors row
 * - POST /api/edit/followup  set or clear a follow-up date for an application row
 * - POST /api/edit/undo      restore the most recent non-undone backup snapshot
 */
export function editRoutes(options: EditRoutesOptions): Route[] {
  const store =
    options.store ??
    createEditStore({
      dataRoot: options.dataRoot,
      ...(options.engineDir !== undefined ? { engineDir: options.engineDir } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });

  return [
    {
      method: "GET",
      path: "/api/edit/state",
      handler: (req: IncomingMessage, res: ServerResponse): void => {
        res.setHeader("Cache-Control", "no-store");
        assertNoQuery(req);
        try {
          const payload = editStateResponseSchema.parse({ ok: true, ...store.getState() });
          sendJson(res, 200, payload);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
    {
      method: "GET",
      path: "/api/edit/history",
      handler: (req: IncomingMessage, res: ServerResponse): void => {
        res.setHeader("Cache-Control", "no-store");
        assertNoQuery(req);
        try {
          const payload = editHistoryResponseSchema.parse({
            ok: true,
            items: store.listHistory(),
          });
          sendJson(res, 200, payload);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
    {
      method: "POST",
      path: "/api/edit/layout",
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        res.setHeader("Cache-Control", "no-store");
        assertNoQuery(req);
        assertJsonContentType(req);
        const raw = await readJson(req, MAX_EDIT_BODY_BYTES);
        const parsed = editLayoutBodySchema.safeParse(raw);
        if (!parsed.success) {
          throw new HttpError(
            400,
            "invalid_body",
            parsed.error.issues[0]?.message ?? "Invalid layout edit payload.",
          );
        }
        try {
          const result = await store.editLayout(parsed.data);
          options.liveHub?.broadcastRefresh();
          const payload = editMutationResponseSchema.parse({
            ok: true,
            label: result.label,
            state: result.state,
          });
          sendJson(res, 200, payload);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
    {
      method: "POST",
      path: "/api/edit/tool",
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        res.setHeader("Cache-Control", "no-store");
        assertNoQuery(req);
        assertJsonContentType(req);
        const raw = await readJson(req, MAX_EDIT_BODY_BYTES);
        const parsed = editToolBodySchema.safeParse(raw);
        if (!parsed.success) {
          throw new HttpError(
            400,
            "invalid_body",
            parsed.error.issues[0]?.message ?? "Invalid tool edit payload.",
          );
        }
        try {
          const result = await store.editTool(parsed.data);
          options.liveHub?.broadcastRefresh();
          const payload = editMutationResponseSchema.parse({
            ok: true,
            label: result.label,
            state: result.state,
          });
          sendJson(res, 200, payload);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
    {
      method: "POST",
      path: "/api/edit/followup",
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        res.setHeader("Cache-Control", "no-store");
        assertNoQuery(req);
        assertJsonContentType(req);
        const raw = await readJson(req, MAX_EDIT_BODY_BYTES);
        const parsed = editFollowupBodySchema.safeParse(raw);
        if (!parsed.success) {
          throw new HttpError(
            400,
            "invalid_body",
            parsed.error.issues[0]?.message ?? "Invalid follow-up payload.",
          );
        }
        try {
          const result = await store.editFollowup(parsed.data);
          options.liveHub?.broadcastRefresh();
          const payload = editMutationResponseSchema.parse({
            ok: true,
            label: result.label,
            state: result.state,
          });
          sendJson(res, 200, payload);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
    {
      method: "POST",
      path: "/api/edit/undo",
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        res.setHeader("Cache-Control", "no-store");
        assertNoQuery(req);
        assertJsonContentType(req);
        const raw = await readJson(req, MAX_EDIT_BODY_BYTES);
        const parsed = editUndoBodySchema.safeParse(raw);
        if (!parsed.success) {
          throw new HttpError(400, "invalid_body", "Undo does not take any extra fields.");
        }
        if (parsed.data.dismissBlocked === true && parsed.data.id !== undefined) {
          try {
            const skipped = await store.dismissBlockedUndo(parsed.data.id);
            options.liveHub?.broadcastRefresh();
            sendJson(
              res,
              200,
              editMutationResponseSchema.parse({
                ok: true,
                label: `Skipped blocked change: ${skipped.dismissed}`,
                state: skipped.state,
              }),
            );
          } catch (error) {
            rethrowAsHttp(error);
          }
          return;
        }
        try {
          const result = await store.undoLast(parsed.data.id);
          options.liveHub?.broadcastRefresh();
          const payload = editUndoResponseSchema.parse({
            ok: true,
            undid: result.undid,
            file: result.file,
            state: result.state,
          });
          sendJson(res, 200, payload);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
  ];
}
