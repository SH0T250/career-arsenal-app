import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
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
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

export interface Route {
  method: string;
  path: string;
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
}

export interface ServerOptions {
  staticDir: string;
  routes?: readonly Route[];
}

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
  sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } });
}

/** Reads a JSON body, counting bytes, and stops at maxBytes. */
export async function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const tooLarge = new HttpError(413, "body_too_large", `Request body is over ${maxBytes} bytes.`);
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge;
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
  const host = req.headers.host;
  if (host === undefined || !isAllowedHost(host, port)) {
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

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  options: ServerOptions,
  port: number,
): Promise<void> {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  checkRequest(req, port);
  const rawPath = (req.url ?? "").split(/[?#]/, 1)[0] ?? "";
  const route = options.routes?.find((r) => r.method === req.method && r.path === rawPath);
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

/** Builds the server. Nothing listens until startServer. */
export function createAppServer(options: ServerOptions): Server {
  const server = createServer((req, res) => {
    const port = (server.address() as AddressInfo).port;
    handle(req, res, options, port).catch((error: unknown) => {
      if (!(error instanceof HttpError)) {
        // Name and path only: messages can quote bodies, and headers can hold secrets.
        const name = error instanceof Error ? error.name : "Error";
        console.error(
          `Request failed: ${req.method ?? "?"} ${(req.url ?? "").split("?")[0]} ${name}`,
        );
      }
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const httpError =
        error instanceof HttpError
          ? error
          : new HttpError(500, "internal", "Something went wrong.");
      // Node discards an unread body. Close the socket afterwards so it is not reused.
      if (httpError.status === 413) res.setHeader("Connection", "close");
      sendError(res, httpError);
    });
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
  close: () => Promise<void>;
}

/** Listens on 127.0.0.1 only. Port 0 picks a free port (used by tests). */
export function startServer(
  options: ServerOptions & { port: number; graceMs?: number },
): Promise<RunningServer> {
  const server = createAppServer(options);
  let closing = false;
  // Requests that finish during shutdown release their keep-alive socket at once.
  server.on("request", (_req: IncomingMessage, res: ServerResponse) => {
    res.on("finish", () => {
      if (closing) setImmediate(() => server.closeIdleConnections());
    });
  });
  const close = (): Promise<void> =>
    new Promise((resolve, reject) => {
      closing = true;
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeIdleConnections();
      setTimeout(() => server.closeAllConnections(), options.graceMs ?? 5000).unref();
    });
  return new Promise((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      reject(error.code === "EADDRINUSE" ? new PortInUseError(options.port) : error);
    });
    server.listen(options.port, LOOPBACK_HOST, () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ port, url: `http://${LOOPBACK_HOST}:${port}`, close });
    });
  });
}
