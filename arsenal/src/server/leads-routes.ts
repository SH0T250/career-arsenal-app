import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "../db/database.ts";
import {
  leadCreateSchema,
  leadDeleteSchema,
  leadRegionConfigSchema,
  leadTriageSchema,
  leadUpdateSchema,
} from "../leads/schema.ts";
import {
  createLead,
  deleteLead,
  LeadStoreError,
  listLeads,
  triageLead,
  updateLead,
  updateRegionConfig,
} from "../leads/store.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import type { LiveHub } from "./events.ts";
import { parseQueryRecord } from "./applications-routes.ts";

/** Maximum JSON body size for job lead writes (32 KB, fits UTF-8 notes, preview, URL, and metadata). */
const MAX_LEAD_BODY_BYTES = 32 * 1024;
const MAX_REGION_BODY_BYTES = 4 * 1024;

export interface LeadsRoutesOptions {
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
  if (error instanceof LeadStoreError) {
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
 * Routes for the local Job leads inbox:
 * - GET    /api/leads          list all leads, summary counts, and on-site region config
 * - POST   /api/leads          create a new job lead
 * - PATCH  /api/leads          full update (with company/role) or quick triage (status/lane/unread)
 * - DELETE /api/leads          delete a lead with optimistic version check
 * - PUT    /api/leads/region   update the configurable on-site region label and match terms
 */
export function leadsRoutes(options: LeadsRoutesOptions): Route[] {
  const getHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    ensureOpen(options.db);
    const payload = listLeads(options.db, options.now ? { now: options.now } : {});
    sendJson(res, 200, payload);
  };

  const postHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_LEAD_BODY_BYTES);
    const parsed = leadCreateSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid job lead payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const lead = createLead(options.db, parsed.data, options.now ? { now: options.now } : {});
      options.liveHub?.broadcastRefresh();
      sendJson(res, 201, { ok: true, lead });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const patchHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_LEAD_BODY_BYTES);
    const isFullUpdate =
      rawBody !== null &&
      typeof rawBody === "object" &&
      ("company" in rawBody || "role" in rawBody || "kind" in rawBody);

    ensureOpen(options.db);
    if (isFullUpdate) {
      const parsed = leadUpdateSchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new HttpError(
          400,
          "bad_body",
          parsed.error.issues[0]?.message ?? "Invalid job lead update payload.",
        );
      }
      try {
        const lead = updateLead(options.db, parsed.data, options.now ? { now: options.now } : {});
        options.liveHub?.broadcastRefresh();
        sendJson(res, 200, { ok: true, lead });
      } catch (error) {
        rethrowStoreError(error);
      }
      return;
    }

    const parsed = leadTriageSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid job lead triage payload.",
      );
    }
    try {
      const lead = triageLead(options.db, parsed.data, options.now ? { now: options.now } : {});
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, lead });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const deleteHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_LEAD_BODY_BYTES);
    const parsed = leadDeleteSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid delete payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const result = deleteLead(options.db, parsed.data);
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, deletedId: result.deletedId });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const putRegionHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_REGION_BODY_BYTES);
    const parsed = leadRegionConfigSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid region configuration.",
      );
    }
    ensureOpen(options.db);
    try {
      const regionConfig = updateRegionConfig(
        options.db,
        parsed.data,
        options.now ? { now: options.now } : {},
      );
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, regionConfig });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  return [
    { method: "GET", path: "/api/leads", handler: getHandler },
    { method: "POST", path: "/api/leads", handler: postHandler },
    { method: "PATCH", path: "/api/leads", handler: patchHandler },
    { method: "DELETE", path: "/api/leads", handler: deleteHandler },
    { method: "PUT", path: "/api/leads/region", handler: putRegionHandler },
  ];
}
