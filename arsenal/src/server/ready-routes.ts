import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { Database } from "../db/database.ts";
import {
  readyCostCreateSchema,
  readyCostDeleteSchema,
  readyDecisionSchema,
  readyApproveAllSchema,
  readyUndoBodySchema,
  safeReadyFileName,
  readyPacketCreateSchema,
  readyPacketDeleteSchema,
} from "../ready/schema.ts";
import {
  approveAllReady,
  createReadyCost,
  createReadyPacket,
  deleteReadyCost,
  deleteReadyPacket,
  getApproveAllUndoState,
  getReadyPayload,
  ReadyStoreError,
  saveReadyDecision,
  undoApproveAll,
} from "../ready/store.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import { streamConfinedFile } from "./files.ts";
import type { LiveHub } from "./events.ts";
import { DASHBOARD_HEADER, isSameOrigin } from "./security.ts";

export const MAX_READY_BODY_BYTES = 16_384;
/**
 * Approve All sends the reviewed packets with their 64 character signatures, about 100 bytes each,
 * so it gets a larger cap that still bounds the request (enough for several thousand packets).
 */
export const MAX_READY_APPROVE_ALL_BODY_BYTES = 512 * 1024;

export interface ReadyRoutesOptions {
  db: Database;
  dataRoot?: string;
  liveHub?: LiveHub;
  now?: () => Date;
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
  if (error instanceof ReadyStoreError) {
    throw new HttpError(error.status, error.code, error.message);
  }
  throw error;
}

/**
 * Routes for Ready to Send:
 * - GET    /api/ready                  queue packets joined with saved decisions, costs, and undo state
 * - POST   /api/ready/decision         save Approve, Skip, Hold, or clear for one card
 * - POST   /api/ready/approve-all      approve every undecided ready card
 * - POST   /api/ready/approve-all/undo undo the last Approve All, only where untouched since
 * - GET    /api/ready/approve-all/state check whether Undo is still available
 * - POST   /api/ready/packet           add a packet to the local SQLite queue
 * - DELETE /api/ready/packet           remove a packet from the local SQLite queue
 * - POST   /api/ready/cost             add a career cost item
 * - DELETE /api/ready/cost             remove a career cost item
 *
 * Nothing in these routes sends email, submits applications, or opens network connections.
 */
export function readyRoutes(options: ReadyRoutesOptions): Route[] {
  const storeOptions = () => ({
    ...(options.dataRoot !== undefined ? { dataRoot: options.dataRoot } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  const getHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    ensureOpen(options.db);
    sendJson(res, 200, getReadyPayload(options.db, storeOptions()));
  };

  const decisionHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_READY_BODY_BYTES);
    const parsed = readyDecisionSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid decision payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const result = saveReadyDecision(options.db, parsed.data, storeOptions());
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, result);
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const approveAllHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_READY_APPROVE_ALL_BODY_BYTES).catch((err: unknown) => {
      if (err instanceof HttpError && err.code === "empty_body") return {};
      throw err;
    });
    const parsed = readyApproveAllSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(400, "bad_body", "Approve All body is not valid.");
    }
    ensureOpen(options.db);
    try {
      const result = approveAllReady(options.db, {
        ...storeOptions(),
        ...(parsed.data.rows !== undefined ? { rows: parsed.data.rows } : {}),
        ...(parsed.data.packets !== undefined ? { packets: parsed.data.packets } : {}),
        ...(parsed.data.eligible !== undefined ? { eligible: parsed.data.eligible } : {}),
      });
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, result);
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const undoApproveAllHandler = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_READY_BODY_BYTES).catch((err: unknown) => {
      if (err instanceof HttpError && err.code === "empty_body") return {};
      throw err;
    });
    const parsed = readyUndoBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        "Undo body must be an empty JSON object or contain a valid batch ID.",
      );
    }
    ensureOpen(options.db);
    try {
      const result = undoApproveAll(options.db, parsed.data.batchId);
      if (result.ok) options.liveHub?.broadcastRefresh();
      sendJson(res, 200, result);
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const undoStateHandler = (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    ensureOpen(options.db);
    sendJson(res, 200, getApproveAllUndoState(options.db));
  };

  const createPacketHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_READY_BODY_BYTES);
    const parsed = readyPacketCreateSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid packet payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const packet = createReadyPacket(options.db, parsed.data, storeOptions());
      options.liveHub?.broadcastRefresh();
      sendJson(res, 201, { ok: true, packet });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const deletePacketHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_READY_BODY_BYTES);
    const parsed = readyPacketDeleteSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid packet delete payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const result = deleteReadyPacket(options.db, parsed.data);
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const createCostHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_READY_BODY_BYTES);
    const parsed = readyCostCreateSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid career cost payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const item = createReadyCost(options.db, parsed.data, storeOptions());
      options.liveHub?.broadcastRefresh();
      sendJson(res, 201, { ok: true, item });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const deleteCostHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertWriteRequest(req);
    const rawBody = await readJson(req, MAX_READY_BODY_BYTES);
    const parsed = readyCostDeleteSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "bad_body",
        parsed.error.issues[0]?.message ?? "Invalid career cost delete payload.",
      );
    }
    ensureOpen(options.db);
    try {
      const result = deleteReadyCost(options.db, parsed.data);
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      rethrowStoreError(error);
    }
  };

  const makeOutputHandler = (prefix: "/pdf/" | "/doc/", ext: ".pdf" | ".docx") => {
    return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      res.setHeader("Cache-Control", "no-store");
      assertNoQuery(req);
      if (!options.dataRoot) {
        throw new HttpError(404, "not_found", "File not found.");
      }
      const rawPath = (req.url ?? "").split(/[?#]/, 1)[0] ?? "";
      const encodedName = rawPath.slice(prefix.length);
      if (!encodedName || encodedName.includes("/")) {
        throw new HttpError(400, "bad_path", "File name is not allowed.");
      }
      let decoded: string;
      try {
        decoded = decodeURIComponent(encodedName);
      } catch {
        throw new HttpError(400, "bad_path", "File name is not valid.");
      }
      const safe = safeReadyFileName(decoded);
      if (!safe || !safe.toLowerCase().endsWith(ext)) {
        throw new HttpError(400, "bad_path", "File name is not allowed.");
      }
      if (ext === ".docx") {
        res.setHeader("Content-Disposition", `attachment; filename="${safe.replace(/"/g, "")}"`);
      }
      const outDir = resolve(options.dataRoot, "output");
      if (!(await streamConfinedFile(res, outDir, safe, { strict: true }))) {
        res.removeHeader("Content-Disposition");
        throw new HttpError(404, "not_found", "File not found.");
      }
    };
  };

  const pdfHandler = makeOutputHandler("/pdf/", ".pdf");
  const docHandler = makeOutputHandler("/doc/", ".docx");

  return [
    { method: "GET", path: "/pdf/", prefix: true, handler: pdfHandler },
    { method: "HEAD", path: "/pdf/", prefix: true, handler: pdfHandler },
    { method: "GET", path: "/doc/", prefix: true, handler: docHandler },
    { method: "HEAD", path: "/doc/", prefix: true, handler: docHandler },
    { method: "GET", path: "/api/ready", handler: getHandler },
    { method: "POST", path: "/api/ready/decision", handler: decisionHandler },
    { method: "POST", path: "/api/ready/approve-all", handler: approveAllHandler },
    { method: "POST", path: "/api/ready/approve-all/undo", handler: undoApproveAllHandler },
    { method: "GET", path: "/api/ready/approve-all/state", handler: undoStateHandler },
    { method: "POST", path: "/api/ready/packet", handler: createPacketHandler },
    { method: "DELETE", path: "/api/ready/packet", handler: deletePacketHandler },
    { method: "POST", path: "/api/ready/cost", handler: createCostHandler },
    { method: "DELETE", path: "/api/ready/cost", handler: deleteCostHandler },
  ];
}
