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
    text: (): string => text,
    destroy: (): void => void socket.destroy(),
  };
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
