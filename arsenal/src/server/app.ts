import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { getSystemErrorMap } from "node:util";
import { streamConfinedFile } from "./files.ts";
import {
  DASHBOARD_HEADER,
  LOOPBACK_HOST,
  SECURITY_HEADERS,
  hasDashboardHeader,
  isAllowedHost,
  isSameOrigin,
  isWriteMethod,
  safeRelativePath,
} from "./security.ts";

/** Default cap for a JSON body. Routes pass a smaller one when they can. */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

/** An error that becomes a JSON response with this status and code. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  /** Optional machine-readable detail, such as the snapshot revision of a colliding preset. */
  readonly snapshotRevision?: string;
  constructor(status: number, code: string, message: string, snapshotRevision?: string) {
    super(message);
    this.name = "HttpError";
    // writeHead throws on a bad status, so anything that is not a 4xx or 5xx becomes 500.
    this.status = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
    this.code = code;
    if (snapshotRevision !== undefined) this.snapshotRevision = snapshotRevision;
  }
}

/** Time limits for a local service. Node's defaults allow minutes and no idle limit. */
export const TIMEOUTS = { headersMs: 10_000, requestMs: 30_000, idleMs: 60_000 } as const;

/** How often Node sweeps for header and request deadlines. Its default of 30 s lets them run late. */
export const DEADLINE_CHECK_MS = 1000;

/** Total header bytes. Node's default, set here so the unlimited header count below stays bounded. */
export const MAX_HEADER_BYTES = 16 * 1024;

export interface Route {
  method: string;
  path: string;
  prefix?: boolean;
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
}

export interface ServerOptions {
  staticDir: string;
  routes?: readonly Route[];
  /** Tests shorten these. */
  timeouts?: Partial<Record<keyof typeof TIMEOUTS, number>>;
}

/** Requests that sent Expect: 100-continue, waiting for readJson to invite the body. */
const awaitingContinue = new WeakMap<IncomingMessage, ServerResponse>();
/** In-flight async request handler promises per server, awaited before post-drain cleanup. */
const serverActiveHandlers = new WeakMap<Server, Set<Promise<void>>>();

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(text)),
  });
  res.end(text);
}

/** Every error leaves the server in this one shape. */
export function sendError(res: ServerResponse, error: HttpError): void {
  sendJson(res, error.status, {
    ok: false,
    error: {
      code: error.code,
      message: error.message,
      ...(error.snapshotRevision !== undefined ? { snapshotRevision: error.snapshotRevision } : {}),
    },
  });
}

/** Reads a JSON body, counting bytes, and stops at maxBytes. */
export async function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const tooLarge = new HttpError(413, "body_too_large", `Request body is over ${maxBytes} bytes.`);
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge;
  // Only now, with every gate and the declared size passed, invite the body.
  awaitingContinue.get(req)?.writeContinue();
  // Events, not for-await: leaving a for-await early destroys the socket before the 413 is sent.
  const chunks: Buffer[] = [];
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > maxBytes) {
        req.off("data", onData);
        reject(tooLarge);
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.once("end", resolve);
    req.once("error", reject);
  });
  if (size === 0) throw new HttpError(400, "empty_body", "Request body is empty.");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    // The parser's message quotes the body, so it is not passed on.
    throw new HttpError(400, "bad_json", "Request body is not valid JSON.");
  }
}

/** The gate every request passes before any route runs. Throws on refusal. */
export function checkRequest(req: IncomingMessage, port: number): void {
  // rawHeaders keeps every Host line; req.headers drops all but the first. Not headersDistinct:
  // on the Node 22.18 floor it can throw on a legal header.
  const hosts = req.rawHeaders.filter(
    (_, i, all) => i % 2 === 1 && all[i - 1]?.toLowerCase() === "host",
  );
  const host = hosts[0];
  if (hosts.length !== 1 || host === undefined || !isAllowedHost(host, port)) {
    throw new HttpError(403, "host_not_allowed", "Host is not this local server.");
  }
  if (!isWriteMethod(req.method)) return;
  if (!isSameOrigin(req.headers.origin, host)) {
    throw new HttpError(403, "origin_not_allowed", "Writes must come from this page.");
  }
  if (!hasDashboardHeader(req.headers[DASHBOARD_HEADER])) {
    throw new HttpError(403, "missing_dashboard_header", "Writes need the X-Dashboard: 1 header.");
  }
}

function findRoute(req: IncomingMessage, options: ServerOptions): Route | undefined {
  const rawPath = (req.url ?? "").split(/[?#]/, 1)[0] ?? "";
  return options.routes?.find(
    (r) => r.method === req.method && (r.prefix ? rawPath.startsWith(r.path) : r.path === rawPath),
  );
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  options: ServerOptions,
  port: number,
  draining: boolean,
): Promise<void> {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  checkRequest(req, port);
  if (draining) {
    res.setHeader("Connection", "close");
    throw new HttpError(503, "shutting_down", "The server is stopping.");
  }
  const rawPath = (req.url ?? "").split(/[?#]/, 1)[0] ?? "";
  const route = findRoute(req, options);
  if (route) return route.handler(req, res);
  if (isWriteMethod(req.method) || rawPath.startsWith("/api/")) {
    throw new HttpError(404, "not_found", "No such endpoint.");
  }
  const rel = safeRelativePath(rawPath);
  if (rel === null) throw new HttpError(400, "bad_path", "That path is not allowed.");
  if (!(await streamConfinedFile(res, options.staticDir, rel === "" ? "index.html" : rel))) {
    throw new HttpError(404, "not_found", "File not found.");
  }
}

/** Every code libuv can report, the same on every platform. App code can set any string. */
const SYSTEM_CODES = new Set([...getSystemErrorMap().values()].map(([name]) => name));

/**
 * A system error code such as ENOENT, or undefined. Never the message, which can hold a path.
 * Never throws, even when reading the error does.
 */
export function systemCode(error: unknown): string | undefined {
  try {
    const code: unknown = Reflect.get(Object(error), "code");
    return typeof code === "string" && SYSTEM_CODES.has(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/** The error itself when it is ours. Never throws: instanceof can, on a Proxy. */
function asHttpError(error: unknown): HttpError | undefined {
  try {
    return error instanceof HttpError ? error : undefined;
  } catch {
    return undefined;
  }
}

/** Builds the server. Nothing listens until startServer. */
export function createAppServer(options: ServerOptions): Server {
  const timeouts = { ...TIMEOUTS, ...options.timeouts };
  const server = createServer({
    maxHeaderSize: MAX_HEADER_BYTES,
    connectionsCheckingInterval: DEADLINE_CHECK_MS,
  });
  // No count limit: Node's default of 2000 silently drops later lines, such as a second Host.
  // MAX_HEADER_BYTES still bounds the total.
  server.maxHeadersCount = 0;
  server.headersTimeout = timeouts.headersMs;
  server.requestTimeout = timeouts.requestMs;
  server.setTimeout(timeouts.idleMs);
  // Read once at bind time: address() is null as soon as close() starts, while
  // kept-alive sockets can still deliver requests.
  let port = 0;
  server.on("listening", () => {
    const address = server.address();
    if (address !== null && typeof address === "object") port = address.port;
  });
  const activeHandlers = new Set<Promise<void>>();
  serverActiveHandlers.set(server, activeHandlers);
  const dispatch = (req: IncomingMessage, res: ServerResponse): void => {
    const draining = !server.listening;
    // Requests that finish during shutdown release their keep-alive socket at once.
    res.on("finish", () => {
      if (!server.listening) setImmediate(() => server.closeIdleConnections());
    });
    const pending = handle(req, res, options, port, draining).catch((error: unknown) => {
      const known = asHttpError(error);
      if (!known) {
        // Fixed labels only: paths, messages, names, headers and bodies can all hold private text.
        const route = findRoute(req, options);
        const code = systemCode(error);
        console.error(
          `Request failed: ${route ? `${route.method} ${route.path}` : "static file"}${code ? ` ${code}` : ""}`,
        );
      }
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const httpError = known ?? new HttpError(500, "internal", "Something went wrong.");
      try {
        // Node discards an unread body. Close the socket afterwards so it is not reused.
        if (httpError.status === 413) res.setHeader("Connection", "close");
        sendError(res, httpError);
      } catch {
        res.destroy();
      }
    });
    activeHandlers.add(pending);
    void pending.finally(() => activeHandlers.delete(pending));
  };
  server.on("request", dispatch);
  // With this listener Node no longer sends 100 Continue on its own: readJson does, after the gates.
  server.on("checkContinue", (req: IncomingMessage, res: ServerResponse) => {
    awaitingContinue.set(req, res);
    dispatch(req, res);
  });
  return server;
}

export class PortInUseError extends Error {
  constructor(port: number) {
    super(
      `Port ${port} on ${LOOPBACK_HOST} is already in use. Stop the other program or set PORT to a free port.`,
    );
    this.name = "PortInUseError";
  }
}

export interface RunningServer {
  port: number;
  url: string;
  server: Server;
  /** Safe to call more than once: every call gets the same promise. */
  close: () => Promise<void>;
}

/** Listens on 127.0.0.1 only. Port 0 picks a free port (used by tests). */
export function startServer(
  options: ServerOptions & {
    port: number;
    graceMs?: number;
    /** Synchronous pre-drain hook (e.g. close SSE streams and watchers so HTTP drain starts immediately). */
    onBeforeClose?: () => void;
    /** Post-drain hook (e.g. close SQLite only after all in-flight HTTP requests finish). */
    onAfterClose?: () => Promise<void> | void;
  },
): Promise<RunningServer> {
  const server = createAppServer(options);
  let closed: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closed) return closed;
    let resolveDone!: () => void;
    let rejectDone!: (error: unknown) => void;
    // Cache the promise before invoking onBeforeClose so reentrant close() calls share it.
    closed = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    void (async () => {
      let hookError: unknown;
      if (options.onBeforeClose) {
        try {
          options.onBeforeClose();
        } catch (error) {
          hookError = error;
        }
      }
      let closeError: unknown;
      const graceMs = options.graceMs ?? 5000;
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => server.closeAllConnections(), graceMs);
          timer.unref();
          server.close((error) => {
            clearTimeout(timer);
            if (error) reject(error);
            else resolve();
          });
          server.closeIdleConnections();
        });
      } catch (error) {
        closeError = error;
      }
      // Wait briefly for any timed-out async handlers to settle before closing DB/resources.
      const handlers = serverActiveHandlers.get(server);
      if (handlers && handlers.size > 0) {
        let waitTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled([...handlers]),
          new Promise<void>((resolve) => {
            // Keep referenced until cleared so Node cannot exit before onAfterClose runs.
            waitTimer = setTimeout(resolve, Math.min(graceMs, 1000));
          }),
        ]).finally(() => {
          if (waitTimer !== undefined) clearTimeout(waitTimer);
        });
      }
      if (options.onAfterClose) {
        try {
          await options.onAfterClose();
        } catch (error) {
          hookError ??= error;
        }
      }
      const finalError = closeError ?? hookError;
      if (finalError !== undefined) rejectDone(finalError);
      else resolveDone();
    })();
    return closed;
  };
  return new Promise((resolve, reject) => {
    const onStartError = (error: NodeJS.ErrnoException): void => {
      reject(error.code === "EADDRINUSE" ? new PortInUseError(options.port) : error);
    };
    server.once("error", onStartError);
    server.listen(options.port, LOOPBACK_HOST, () => {
      server.off("error", onStartError);
      server.on("error", (error) =>
        console.error(`Server error: ${systemCode(error) ?? "unknown"}`),
      );
      const address = server.address();
      if (address === null || typeof address !== "object") {
        reject(new Error("The server did not report its port."));
        return;
      }
      resolve({
        port: address.port,
        url: `http://${LOOPBACK_HOST}:${address.port}`,
        server,
        close,
      });
    });
  });
}
