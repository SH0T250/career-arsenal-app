import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "../db/database.ts";
import { getAwesomeIndex } from "../learn/awesome.ts";
import {
  awesomeIndexResponseSchema,
  learnPostActionSchema,
  learnResponseSchema,
} from "../learn/schema.ts";
import { applyLearnAction, buildLearn } from "../learn/store.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import type { LiveHub } from "./events.ts";

const MAX_LEARN_BODY_BYTES = 50 * 1024;

export interface LearnRoutesOptions {
  db: Database;
  dataRoot: string;
  liveHub?: LiveHub;
  now?: () => Date;
  fetchImpl?: typeof fetch;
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

function isJsonContentType(header: string | undefined): boolean {
  if (!header) return false;
  const mediaType = header.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function assertWriteRequest(req: IncomingMessage): void {
  if (!isJsonContentType(req.headers["content-type"])) {
    throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
  }
  assertNoQuery(req);
}

/**
 * Routes for the Learn page:
 * - GET  /api/learn        learning paths, next step, skill gaps, certifications, study block
 * - POST /api/learn        addTopic, removeTopic, toggleStep, certStatus, setPath
 * - GET  /api/learn/index  cached searchable copy of sindresorhus/awesome
 */
export function learnRoutes(options: LearnRoutesOptions): Route[] {
  const getLearnHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    ensureOpen(options.db);
    const payload = learnResponseSchema.parse(buildLearn(options.db, options.dataRoot));
    sendJson(res, 200, payload);
  };

  const postLearnHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    ensureOpen(options.db);
    const rawBody = await readJson(req, MAX_LEARN_BODY_BYTES);
    const parsed = learnPostActionSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid learn action.",
      );
    }
    const result = applyLearnAction(options.db, parsed.data, {
      dataRoot: options.dataRoot,
      ...(options.now ? { now: options.now } : {}),
    });
    if (!result.ok) {
      sendJson(res, result.status ?? 400, { ok: false, error: result.error ?? "Request failed." });
      return;
    }
    options.liveHub?.broadcastRefresh();
    sendJson(res, 200, { ok: true });
  };

  const getIndexHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    ensureOpen(options.db);
    const payload = awesomeIndexResponseSchema.parse(
      await getAwesomeIndex(options.db, options.dataRoot, {
        ...(options.now ? { now: options.now } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      }),
    );
    sendJson(res, 200, payload);
  };

  return [
    { method: "GET", path: "/api/learn", handler: getLearnHandler },
    { method: "POST", path: "/api/learn", handler: postLearnHandler },
    { method: "GET", path: "/api/learn/index", handler: getIndexHandler },
  ];
}
