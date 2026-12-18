import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { HttpError } from "./app.ts";

/** Hard cap on concurrent SSE clients to prevent runaway local sockets. */
export const MAX_SSE_CLIENTS = 16;

/** Periodic SSE comment keep-alive interval. */
export const DEFAULT_KEEPALIVE_MS = 25_000;

export const refreshEventSchema = z.object({
  at: z.string().datetime(),
  reason: z.enum(["change", "manual"]),
});

export type RefreshEvent = z.infer<typeof refreshEventSchema>;

export const statusResponseSchema = z.object({
  ok: z.literal(true),
  live: z.boolean(),
  dbReady: z.boolean(),
  watchedCount: z.number().int().min(0),
  lastChangeAt: z.string().datetime().nullable(),
});

export type StatusResponse = z.infer<typeof statusResponseSchema>;

export interface LiveHubOptions {
  maxClients?: number;
  keepAliveMs?: number;
}

export interface LiveHub {
  readonly clientCount: number;
  readonly lastChangeAt: string | null;
  handleEvents: (req: IncomingMessage, res: ServerResponse) => void;
  broadcastRefresh: (reason?: RefreshEvent["reason"]) => void;
  close: () => void;
}

/**
 * Local-only Server-Sent Events hub for GET /api/events.
 * Enforces a connection cap, sends unref'd keep-alive pings, removes closed
 * clients immediately, and drains every open stream cleanly on shutdown.
 */
export function createLiveHub(options: LiveHubOptions = {}): LiveHub {
  const maxClients = Math.max(1, options.maxClients ?? MAX_SSE_CLIENTS);
  const keepAliveMs = Math.max(100, options.keepAliveMs ?? DEFAULT_KEEPALIVE_MS);
  const clients = new Set<ServerResponse>();
  let closed = false;
  let lastChangeAt: string | null = null;

  const removeClient = (res: ServerResponse): void => {
    clients.delete(res);
  };

  const writeChunk = (res: ServerResponse, chunk: string): void => {
    if (res.destroyed || res.writableEnded) {
      removeClient(res);
      return;
    }
    try {
      res.write(chunk);
    } catch {
      removeClient(res);
      res.destroy();
    }
  };

  const keepAlive = setInterval(() => {
    for (const res of [...clients]) {
      writeChunk(res, ": ping\n\n");
    }
  }, keepAliveMs);
  keepAlive.unref();

  return {
    get clientCount(): number {
      return clients.size;
    },
    get lastChangeAt(): string | null {
      return lastChangeAt;
    },
    handleEvents(req: IncomingMessage, res: ServerResponse): void {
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
      writeChunk(res, 'event: ready\ndata: {"ok":true}\n\n');
    },
    broadcastRefresh(reason: RefreshEvent["reason"] = "change"): void {
      if (closed) return;
      const payload = refreshEventSchema.parse({
        at: new Date().toISOString(),
        reason,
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
