import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "../db/database.ts";
import {
  interviewCreateSchema,
  interviewDeleteSchema,
  interviewUpdateSchema,
} from "../interviews/schema.ts";
import {
  createInterview,
  deleteInterview,
  InterviewStoreError,
  listInterviews,
  updateInterview,
} from "../interviews/store.ts";
import {
  studyBlockCreateSchema,
  studyBlockDeleteSchema,
  studyBlockUpdateSchema,
} from "../interviews/study-schema.ts";
import {
  createStudyBlock,
  deleteStudyBlock,
  listStudyBlocks,
  updateStudyBlock,
} from "../interviews/study-store.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import { parseQueryRecord } from "./applications-routes.ts";
import type { LiveHub } from "./events.ts";

/** Maximum JSON body size for interview writes (32 KB, fits 4000 UTF-8 chars + URLs + metadata). */
const MAX_INTERVIEW_BODY_BYTES = 32 * 1024;

export interface InterviewsRoutesOptions {
  db: Database;
  liveHub?: LiveHub;
  now?: () => Date;
}

function ensureOpen(db: Database): void {
  if (!db.isOpen) {
    throw new HttpError(503, "index_unavailable", "The local database is not available.");
  }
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
  const rawQuery = parseQueryRecord(req);
  if (Object.keys(rawQuery).length > 0) {
    throw new HttpError(400, "bad_query", "This endpoint takes no query parameters.");
  }
}

function rethrowStoreError(error: unknown): never {
  if (error instanceof InterviewStoreError) {
    throw new HttpError(error.status, error.code, error.message);
  }
  throw error;
}

/**
 * Interviews API routes backed by the local SQLite database.
 * All writes require same-origin + X-Dashboard: 1 (enforced by app.ts) plus
 * Sec-Fetch-Site: same-origin and application/json, validate with Zod, enforce
 * integer version optimistic concurrency on PATCH and DELETE, and broadcast an
 * SSE refresh so other open tabs update immediately.
 */
export function interviewsRoutes(options: InterviewsRoutesOptions): Route[] {
  const getHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    ensureOpen(options.db);
    const payload = listInterviews(options.db, options.now ? { now: options.now } : {});
    sendJson(res, 200, payload);
  };

  const postHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertSameSiteFetch(req);
    if (!isJsonContentType(req.headers["content-type"])) {
      throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
    }
    assertNoQuery(req);
    const rawBody = await readJson(req, MAX_INTERVIEW_BODY_BYTES);
    const parsed = interviewCreateSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid interview payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const interview = createInterview(
        options.db,
        parsed.data,
        options.now ? { now: options.now } : {},
      );
      options.liveHub?.broadcastRefresh();
      sendJson(res, 201, { ok: true, interview });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const patchHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertSameSiteFetch(req);
    if (!isJsonContentType(req.headers["content-type"])) {
      throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
    }
    assertNoQuery(req);
    const rawBody = await readJson(req, MAX_INTERVIEW_BODY_BYTES);
    const parsed = interviewUpdateSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid interview update payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const interview = updateInterview(
        options.db,
        parsed.data,
        options.now ? { now: options.now } : {},
      );
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, interview });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const deleteHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertSameSiteFetch(req);
    if (!isJsonContentType(req.headers["content-type"])) {
      throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
    }
    assertNoQuery(req);
    const rawBody = await readJson(req, MAX_INTERVIEW_BODY_BYTES);
    const parsed = interviewDeleteSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid delete payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const result = deleteInterview(options.db, parsed.data);
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, deletedId: result.deletedId });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const getStudyBlocksHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    ensureOpen(options.db);
    const studyBlocks = listStudyBlocks(options.db);
    sendJson(res, 200, { ok: true, studyBlocks });
  };

  const postStudyBlockHandler = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertSameSiteFetch(req);
    if (!isJsonContentType(req.headers["content-type"])) {
      throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
    }
    assertNoQuery(req);
    const rawBody = await readJson(req, MAX_INTERVIEW_BODY_BYTES);
    const parsed = studyBlockCreateSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid study block payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const studyBlock = createStudyBlock(
        options.db,
        parsed.data,
        options.now ? { now: options.now } : {},
      );
      options.liveHub?.broadcastRefresh();
      sendJson(res, 201, { ok: true, studyBlock });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const patchStudyBlockHandler = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertSameSiteFetch(req);
    if (!isJsonContentType(req.headers["content-type"])) {
      throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
    }
    assertNoQuery(req);
    const rawBody = await readJson(req, MAX_INTERVIEW_BODY_BYTES);
    const parsed = studyBlockUpdateSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid study block update payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const studyBlock = updateStudyBlock(
        options.db,
        parsed.data,
        options.now ? { now: options.now } : {},
      );
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, studyBlock });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const deleteStudyBlockHandler = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertSameSiteFetch(req);
    if (!isJsonContentType(req.headers["content-type"])) {
      throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
    }
    assertNoQuery(req);
    const rawBody = await readJson(req, MAX_INTERVIEW_BODY_BYTES);
    const parsed = studyBlockDeleteSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid study block delete payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const result = deleteStudyBlock(options.db, parsed.data);
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, deletedId: result.deletedId });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  return [
    { method: "GET", path: "/api/interviews", handler: getHandler },
    { method: "POST", path: "/api/interviews", handler: postHandler },
    { method: "PATCH", path: "/api/interviews", handler: patchHandler },
    { method: "DELETE", path: "/api/interviews", handler: deleteHandler },
    { method: "GET", path: "/api/interviews/study-blocks", handler: getStudyBlocksHandler },
    { method: "POST", path: "/api/interviews/study-blocks", handler: postStudyBlockHandler },
    { method: "PATCH", path: "/api/interviews/study-blocks", handler: patchStudyBlockHandler },
    { method: "DELETE", path: "/api/interviews/study-blocks", handler: deleteStudyBlockHandler },
  ];
}
