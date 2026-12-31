import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "../db/database.ts";
import {
  mailItemCreateSchema,
  mailItemDeleteSchema,
  mailItemTriageSchema,
  mailItemUpdateSchema,
  mailMetaUpdateSchema,
} from "../mail/schema.ts";
import {
  createMailItem,
  deleteMailItem,
  listEmailSweep,
  MailStoreError,
  triageMailItem,
  updateMailItem,
  updateMailMeta,
} from "../mail/store.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import type { LiveHub } from "./events.ts";
import { parseQueryRecord } from "./applications-routes.ts";

/** Maximum JSON body size for email sweep writes (32 KB). */
const MAX_MAIL_BODY_BYTES = 32 * 1024;
const MAX_META_BODY_BYTES = 8 * 1024;

export interface MailRoutesOptions {
  db: Database;
  liveHub?: LiveHub;
  now?: () => Date;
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

function assertNoQuery(req: IncomingMessage): void {
  const query = parseQueryRecord(req);
  if (Object.keys(query).length > 0) {
    throw new HttpError(400, "unexpected_query", "This endpoint does not accept query parameters.");
  }
}

function ensureOpen(db: Database): void {
  if (!db.isOpen) {
    throw new HttpError(503, "db_unavailable", "The local database is not available.");
  }
}

function rethrowStoreError(error: unknown): never {
  if (error instanceof MailStoreError) {
    throw new HttpError(error.status, error.code, error.message);
  }
  throw error;
}

function assertWriteRequest(req: IncomingMessage): void {
  assertSameSiteFetch(req);
  if (!isJsonContentType(req.headers["content-type"])) {
    throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
  }
  assertNoQuery(req);
}

/**
 * Routes for the local Email sweep log:
 * - GET    /api/mail       list sweep metadata, items, tracked applications, and KPI summary
 * - POST   /api/mail       create an email sweep item
 * - PATCH  /api/mail       full update (when kind/who/title present) or quick triage
 * - DELETE /api/mail       delete an email sweep item with optimistic version check
 * - PUT    /api/mail/meta  update last sweep timestamp, label counts, and notes
 */
export function mailRoutes(options: MailRoutesOptions): Route[] {
  const getHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    ensureOpen(options.db);
    const payload = listEmailSweep(options.db, options.now ? { now: options.now } : {});
    sendJson(res, 200, payload);
  };

  const postHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_MAIL_BODY_BYTES);
    const parsed = mailItemCreateSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid email sweep item payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const item = createMailItem(options.db, parsed.data, options.now ? { now: options.now } : {});
      options.liveHub?.broadcastRefresh();
      sendJson(res, 201, { ok: true, item });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const patchHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_MAIL_BODY_BYTES);
    const isFullUpdate =
      rawBody !== null &&
      typeof rawBody === "object" &&
      ("kind" in rawBody || "who" in rawBody || "title" in rawBody);

    ensureOpen(options.db);
    if (isFullUpdate) {
      const parsed = mailItemUpdateSchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new HttpError(
          400,
          "bad_body",
          parsed.error.issues[0]?.message ?? "Invalid email sweep update payload.",
        );
      }
      try {
        const item = updateMailItem(
          options.db,
          parsed.data,
          options.now ? { now: options.now } : {},
        );
        options.liveHub?.broadcastRefresh();
        sendJson(res, 200, { ok: true, item });
      } catch (error) {
        rethrowStoreError(error);
      }
      return;
    }

    const parsed = mailItemTriageSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid email sweep triage payload.",
      );
    }
    try {
      const item = triageMailItem(options.db, parsed.data, options.now ? { now: options.now } : {});
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, item });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const deleteHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_META_BODY_BYTES);
    const parsed = mailItemDeleteSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid delete payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const deleted = deleteMailItem(options.db, parsed.data);
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, id: deleted.deletedId });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const putMetaHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_META_BODY_BYTES);
    // Zod drops an own "__proto__" key before validation, so reject it here
    // instead of silently saving without that label.
    if (
      typeof rawBody === "object" &&
      rawBody !== null &&
      "labels" in rawBody &&
      typeof rawBody.labels === "object" &&
      rawBody.labels !== null &&
      Object.prototype.hasOwnProperty.call(rawBody.labels, "__proto__")
    ) {
      throw new HttpError(400, "bad_body", "That mailbox label name is not allowed.");
    }
    const parsed = mailMetaUpdateSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid sweep metadata payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const meta = updateMailMeta(options.db, parsed.data, options.now ? { now: options.now } : {});
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, meta });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  return [
    { method: "GET", path: "/api/mail", handler: getHandler },
    { method: "POST", path: "/api/mail", handler: postHandler },
    { method: "PATCH", path: "/api/mail", handler: patchHandler },
    { method: "DELETE", path: "/api/mail", handler: deleteHandler },
    { method: "PUT", path: "/api/mail/meta", handler: putMetaHandler },
  ];
}
