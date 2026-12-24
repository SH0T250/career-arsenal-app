import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { HttpError } from "./app.ts";
import { isSameOrigin } from "./security.ts";

/** Hard cap on concurrent SSE clients to prevent runaway local sockets. */
export const MAX_SSE_CLIENTS = 16;

/** Periodic SSE comment keep-alive interval. */
export const DEFAULT_KEEPALIVE_MS = 25_000;

/** Max buffered bytes per SSE client before a stalled socket is dropped. */
export const MAX_CLIENT_BUFFER_BYTES = 16 * 1024;

/** Server-emitted SSE refresh payload (browser manual refreshes are client-local). */
export const refreshEventSchema = z.object({
  at: z.string().datetime(),
  reason: z.literal("change"),
});

export type RefreshEvent = z.infer<typeof refreshEventSchema>;

export const statusResponseSchema = z.object({
  ok: z.literal(true),
  live: z.boolean(),
  dbReady: z.boolean(),
  watchedCount: z.number().int().min(0),
  lastChangeAt: z.string().datetime().nullable(),
  answersOpenCount: z.number().int().min(0).optional(),
  editReady: z.boolean().optional(),
  prepReady: z.boolean().optional(),
});

export type StatusResponse = z.infer<typeof statusResponseSchema>;

export interface LiveHubOptions {
  maxClients?: number;
  keepAliveMs?: number;
  maxClientBufferBytes?: number;
}

export interface LiveHub {
  readonly closed: boolean;
  readonly clientCount: number;
  readonly lastChangeAt: string | null;
  handleEvents: (req: IncomingMessage, res: ServerResponse) => void;
  broadcastRefresh: () => void;
  close: () => void;
}

/**
 * Local-only Server-Sent Events hub for GET /api/events.
 * Enforces a connection cap, bounds per-client write buffers, sends unref'd
 * keep-alive pings, removes closed clients immediately, and drains every open
 * stream cleanly on shutdown.
 */
export function createLiveHub(options: LiveHubOptions = {}): LiveHub {
  const maxClients = Math.max(1, options.maxClients ?? MAX_SSE_CLIENTS);
  const keepAliveMs = Math.max(100, options.keepAliveMs ?? DEFAULT_KEEPALIVE_MS);
  const maxBufferBytes = Math.max(256, options.maxClientBufferBytes ?? MAX_CLIENT_BUFFER_BYTES);
  const clients = new Set<ServerResponse>();
  let closed = false;
  let lastChangeAt: string | null = null;

  const removeClient = (res: ServerResponse): void => {
    clients.delete(res);
  };

  const dropStalled = (res: ServerResponse): void => {
    removeClient(res);
    res.destroy();
  };

  const writeChunk = (res: ServerResponse, chunk: string): void => {
    if (res.destroyed || res.writableEnded) {
      removeClient(res);
      return;
    }
    if (res.writableLength + Buffer.byteLength(chunk) > maxBufferBytes) {
      dropStalled(res);
      return;
    }
    try {
      res.write(chunk);
      if (res.writableLength > maxBufferBytes) {
        dropStalled(res);
      }
    } catch {
      dropStalled(res);
    }
  };

  const keepAlive = setInterval(() => {
    for (const res of [...clients]) {
      writeChunk(res, ": ping\n\n");
    }
  }, keepAliveMs);
  keepAlive.unref();

  return {
    get closed(): boolean {
      return closed;
    },
    get clientCount(): number {
      return clients.size;
    },
    get lastChangeAt(): string | null {
      return lastChangeAt;
    },
    handleEvents(req: IncomingMessage, res: ServerResponse): void {
      const host = req.headers.host;
      if (
        req.headers.origin !== undefined &&
        (host === undefined || !isSameOrigin(req.headers.origin, host))
      ) {
        throw new HttpError(403, "origin_not_allowed", "Live stream must come from this page.");
      }
      const fetchSite = req.headers["sec-fetch-site"];
      if (typeof fetchSite === "string" && fetchSite !== "same-origin" && fetchSite !== "none") {
        throw new HttpError(403, "origin_not_allowed", "Live stream must come from this page.");
      }
      if (closed) {
        throw new HttpError(503, "shutting_down", "The server is stopping.");
      }
      if (clients.size >= maxClients) {
        throw new HttpError(503, "too_many_clients", "Too many live connections open.");
      }
      // Disable idle socket timeout on this long-lived stream.
      req.socket.setTimeout(0);
      res.setTimeout(0);
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders();
      clients.add(res);
      const cleanup = (): void => removeClient(res);
      req.once("close", cleanup);
      res.once("close", cleanup);
      res.once("error", cleanup);
      writeChunk(res, `event: ready\ndata: ${JSON.stringify({ ok: true, lastChangeAt })}\n\n`);
    },
    broadcastRefresh(): void {
      if (closed) return;
      const payload = refreshEventSchema.parse({
        at: new Date().toISOString(),
        reason: "change",
      });
      lastChangeAt = payload.at;
      const frame = `event: refresh\ndata: ${JSON.stringify(payload)}\n\n`;
      for (const res of [...clients]) {
        writeChunk(res, frame);
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      for (const res of [...clients]) {
        clients.delete(res);
        try {
          res.end();
        } catch {
          res.destroy();
        }
      }
    },
  };
}
