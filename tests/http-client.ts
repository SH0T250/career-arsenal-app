import { request, type OutgoingHttpHeaders } from "node:http";
import { connect } from "node:net";
import { expect } from "vitest";
import { z } from "zod";

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/**
 * A plain HTTP request with the exact path and headers given. fetch() would
 * normalize "/../" and refuse to set Host, which is what these tests need to send.
 */
export function rawRequest(
  port: number,
  options: {
    method?: string;
    path?: string;
    headers?: OutgoingHttpHeaders;
    body?: string | Buffer | readonly (string | Buffer)[];
  } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers: { host: `127.0.0.1:${port}`, ...options.headers },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    const body = options.body;
    if (Array.isArray(body)) {
      for (const part of body) req.write(part);
    } else if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

/** Headers a same-page write from the dashboard would send. */
export function writeHeaders(port: number): OutgoingHttpHeaders {
  return {
    origin: `http://127.0.0.1:${port}`,
    "x-dashboard": "1",
    "content-type": "application/json",
  };
}

/**
 * A bare TCP socket for what an HTTP client will not send: repeated Host lines,
 * a declared length with no body, or a second request on a connection kept open.
 */
export function openSocket(port: number) {
  const socket = connect({ host: "127.0.0.1", port });
  let text = "";
  let ended = false;
  socket.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
  const closed = new Promise<void>((done) => socket.on("close", () => ((ended = true), done())));
  socket.on("error", () => undefined);
  return {
    write: (data: string): void => void socket.write(data),
    /** Resolves when the received text matches, or rejects after timeoutMs. */
    waitFor: (pattern: RegExp, timeoutMs = 3000): Promise<string> =>
      new Promise((done, fail) => {
        const started = Date.now();
        const tick = (): void => {
          if (pattern.test(text)) done(text);
          else if (ended || Date.now() - started > timeoutMs)
            fail(new Error(`No ${pattern} in: ${text}`));
          else setTimeout(tick, 10);
        };
        tick();
      }),
    closed,
    /** Resolves when the server closes the socket, or rejects after timeoutMs. */
    closedWithin: (timeoutMs = 3000): Promise<void> =>
      Promise.race([
        closed,
        new Promise<never>((_, fail) =>
          setTimeout(() => fail(new Error(`Still open after ${timeoutMs} ms: ${text}`)), timeoutMs),
        ),
      ]),
    isClosed: (): boolean => ended,
    text: (): string => text,
    destroy: (): void => void socket.destroy(),
  };
}

/**
 * Splits raw socket text into its responses, in order. Bodies are framed by
 * Content-Length (none means empty), which is all this server and Node's own
 * short replies send. shortcut: lengths are read as characters, fine for the ASCII bodies here.
 */
export function parseResponses(text: string): RawResponse[] {
  const responses: RawResponse[] = [];
  let rest = text;
  while (rest !== "") {
    const end = rest.indexOf("\r\n\r\n");
    if (end < 0) throw new Error(`Incomplete response head: ${rest}`);
    const [statusLine = "", ...lines] = rest.slice(0, end).split("\r\n");
    const status = /^HTTP\/1\.1 (\d{3}) /.exec(statusLine)?.[1];
    if (status === undefined) throw new Error(`Bad status line: ${statusLine}`);
    const headers: Record<string, string> = {};
    for (const line of lines) {
      const colon = line.indexOf(":");
      headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
    }
    const length = Number(headers["content-length"] ?? "0");
    const body = rest.slice(end + 4, end + 4 + length);
    if (body.length !== length) throw new Error(`Short body: ${rest}`);
    responses.push({ status: Number(status), headers, body });
    rest = rest.slice(end + 4 + length);
  }
  return responses;
}

/** The last response on a socket, after any interim 100 Continue. */
export function finalResponse(text: string): RawResponse {
  const last = parseResponses(text).at(-1);
  if (last === undefined || last.status === 100) throw new Error(`No final response: ${text}`);
  return last;
}

const errorEnvelope = z.strictObject({
  ok: z.literal(false),
  error: z.strictObject({ code: z.string(), message: z.string().min(1) }),
});

/** Asserts the status and the full JSON error envelope. */
export function expectError(res: RawResponse, status: number, code: string): void {
  expect(res.status).toBe(status);
  expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
  const parsed: unknown = JSON.parse(res.body);
  expect(errorEnvelope.parse(parsed).error.code).toBe(code);
}
