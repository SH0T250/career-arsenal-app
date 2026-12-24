import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { Database } from "../db/database.ts";
import {
  applicationIdSchema,
  MAX_PREP_MARKDOWN_BYTES,
  prepBuildBodySchema,
  prepDetailResponseSchema,
  prepListResponseSchema,
  prepPatchBodySchema,
} from "../prep/schema.ts";
import { createPrepStore, PrepStoreError, type PrepStore } from "../prep/store.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import type { LiveHub } from "./events.ts";
import { streamConfinedFile } from "./files.ts";

const MAX_BUILD_BODY_BYTES = 8 * 1024;
// Allow overhead for JSON string escaping so near-cap Markdown reaches the store's UTF-8 byte check.
const MAX_PATCH_BODY_BYTES = MAX_PREP_MARKDOWN_BYTES * 2 + 32 * 1024;

export interface PrepRoutesOptions {
  db: Database;
  dataRoot: string;
  repoRoot: string;
  engineDir?: string;
  liveHub?: LiveHub;
  now?: () => Date;
  store?: PrepStore;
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

function parseApplicationIdParam(req: IncomingMessage): string {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const keys = [...url.searchParams.keys()];
  if (keys.some((k) => k !== "applicationId")) {
    throw new HttpError(400, "unexpected_query", "Only the applicationId parameter is supported.");
  }
  const raw = url.searchParams.get("applicationId") ?? "";
  const parsed = applicationIdSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(
      400,
      "invalid_application_id",
      parsed.error.issues[0]?.message ?? "Valid applicationId is required.",
    );
  }
  return parsed.data;
}

function rethrowAsHttp(error: unknown): never {
  if (error instanceof HttpError) throw error;
  if (error instanceof PrepStoreError) {
    throw new HttpError(error.status, error.code, error.message);
  }
  throw error;
}

/**
 * Routes for Interview prep packs:
 * - GET   /prep                 standalone graphite prep reader shell
 * - HEAD  /prep                 header check for the prep reader shell
 * - GET   /api/prep             list prep pack summaries keyed by application id
 * - GET   /api/prep/pack        full prep pack detail (markdown, TOC, checklist, notes)
 * - POST  /api/prep/build       compile or rebuild a local prep pack for an application
 * - PATCH /api/prep/pack        save checklist progress, personal notes, or markdown edits
 * - GET   /api/prep/download    download the markdown file as an attachment
 */
export function prepRoutes(options: PrepRoutesOptions): Route[] {
  const store =
    options.store ??
    createPrepStore({
      db: options.db,
      dataRoot: options.dataRoot,
      ...(options.engineDir !== undefined ? { engineDir: options.engineDir } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });

  const servePrepShell = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const publicDir = resolve(options.repoRoot, "arsenal", "public");
    if (!(await streamConfinedFile(res, publicDir, "prep.html", { strict: true }))) {
      throw new HttpError(404, "not_found", "Prep reader page not found.");
    }
  };

  return [
    { method: "GET", path: "/prep", handler: servePrepShell },
    { method: "HEAD", path: "/prep", handler: servePrepShell },
    {
      method: "GET",
      path: "/api/prep",
      handler: (req: IncomingMessage, res: ServerResponse): void => {
        res.setHeader("Cache-Control", "no-store");
        assertNoQuery(req);
        try {
          const items = store.listSummaries();
          const byApplicationId: Record<string, (typeof items)[number]> = {};
          for (const item of items) {
            byApplicationId[item.applicationId] = item;
          }
          const payload = prepListResponseSchema.parse({
            ok: true,
            items,
            byApplicationId,
          });
          sendJson(res, 200, payload);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
    {
      method: "GET",
      path: "/api/prep/pack",
      handler: (req: IncomingMessage, res: ServerResponse): void => {
        res.setHeader("Cache-Control", "no-store");
        const applicationId = parseApplicationIdParam(req);
        try {
          const pack = store.getPack(applicationId);
          if (!pack) {
            throw new HttpError(
              404,
              "pack_not_found",
              "No prep pack exists for this application yet.",
            );
          }
          const payload = prepDetailResponseSchema.parse({ ok: true, pack });
          sendJson(res, 200, payload);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
    {
      method: "POST",
      path: "/api/prep/build",
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        res.setHeader("Cache-Control", "no-store");
        assertNoQuery(req);
        assertJsonContentType(req);
        const raw = await readJson(req, MAX_BUILD_BODY_BYTES);
        const parsed = prepBuildBodySchema.safeParse(raw);
        if (!parsed.success) {
          throw new HttpError(
            400,
            "invalid_body",
            parsed.error.issues[0]?.message ?? "Invalid prep build request.",
          );
        }
        try {
          const pack = await store.buildPack(parsed.data);
          options.liveHub?.broadcastRefresh();
          const payload = prepDetailResponseSchema.parse({ ok: true, pack });
          sendJson(res, 200, payload);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
    {
      method: "PATCH",
      path: "/api/prep/pack",
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        res.setHeader("Cache-Control", "no-store");
        assertNoQuery(req);
        assertJsonContentType(req);
        const raw = await readJson(req, MAX_PATCH_BODY_BYTES);
        const parsed = prepPatchBodySchema.safeParse(raw);
        if (!parsed.success) {
          throw new HttpError(
            400,
            "invalid_body",
            parsed.error.issues[0]?.message ?? "Invalid prep update request.",
          );
        }
        try {
          const pack = await store.patchPack(parsed.data);
          options.liveHub?.broadcastRefresh();
          const payload = prepDetailResponseSchema.parse({ ok: true, pack });
          sendJson(res, 200, payload);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
    {
      method: "GET",
      path: "/api/prep/download",
      handler: (req: IncomingMessage, res: ServerResponse): void => {
        res.setHeader("Cache-Control", "no-store");
        const applicationId = parseApplicationIdParam(req);
        try {
          const download = store.getDownload(applicationId);
          if (!download) {
            throw new HttpError(
              404,
              "pack_not_found",
              "No prep pack exists for this application yet.",
            );
          }
          const body = Buffer.from(download.markdown, "utf8");
          res.writeHead(200, {
            "Content-Type": "text/markdown; charset=utf-8",
            "Content-Length": String(body.byteLength),
            "Content-Disposition": `attachment; filename="${download.fileName}"`,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(body);
        } catch (error) {
          rethrowAsHttp(error);
        }
      },
    },
  ];
}
