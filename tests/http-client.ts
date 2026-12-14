import { request, type OutgoingHttpHeaders } from "node:http";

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
