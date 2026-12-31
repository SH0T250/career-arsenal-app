import type { IncomingMessage, ServerResponse } from "node:http";
import type { Database } from "../db/database.ts";
import { applyAnswerAction, buildAnswerBank } from "../answers/bank.ts";
import { answerBankResponseSchema, answerPostActionSchema } from "../answers/schema.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import type { LiveHub } from "./events.ts";

const MAX_ANSWERS_BODY_BYTES = 50_000;

export interface AnswersRoutesOptions {
  db: Database;
  dataRoot: string;
  liveHub?: LiveHub;
  now?: () => Date;
}

function isJsonContentType(header: string | undefined): boolean {
  if (typeof header !== "string") return false;
  const mediaType = header.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function assertNoQuery(req: IncomingMessage): void {
  const url = req.url ?? "";
  if (url.includes("?")) {
    throw new HttpError(400, "unexpected_query", "This endpoint does not accept query parameters.");
  }
}

function ensureOpen(db: Database): void {
  if (!db.isOpen) {
    throw new HttpError(503, "db_unavailable", "The local database is not available.");
  }
}

function assertWriteRequest(req: IncomingMessage): void {
  if (!isJsonContentType(req.headers["content-type"])) {
    throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
  }
  assertNoQuery(req);
}

/**
 * Routes for the local Answer Bank:
 * - GET  /api/answers  rules, standing answers from profile.yml, saved/needed/review entries,
 *                      and learned questions harvested from reports/*.md
 * - POST /api/answers  save, delete, or hide an answer entry
 */
export function answersRoutes(options: AnswersRoutesOptions): Route[] {
  const getHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    ensureOpen(options.db);
    const payload = answerBankResponseSchema.parse(buildAnswerBank(options.db, options.dataRoot));
    sendJson(res, 200, payload);
  };

  const postHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    ensureOpen(options.db);
    const rawBody = await readJson(req, MAX_ANSWERS_BODY_BYTES);
    const parsed = answerPostActionSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid answer bank action.",
      );
    }
    const result = applyAnswerAction(
      options.db,
      parsed.data,
      options.now ? { now: options.now } : {},
    );
    if (!result.ok) {
      sendJson(res, result.status ?? 400, { ok: false, error: result.error ?? "Request failed." });
      return;
    }
    options.liveHub?.broadcastRefresh();
    sendJson(res, 200, result.id ? { ok: true, id: result.id } : { ok: true });
  };

  return [
    { method: "GET", path: "/api/answers", handler: getHandler },
    { method: "POST", path: "/api/answers", handler: postHandler },
  ];
}
