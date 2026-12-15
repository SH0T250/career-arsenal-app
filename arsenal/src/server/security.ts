/** Small pure checks. The HTTP layer calls them in order; tests call them directly. */

/** The only interface the server listens on. Not configurable on purpose. */
export const LOOPBACK_HOST = "127.0.0.1";

export const LOOPBACK_NAMES = ["localhost", "127.0.0.1", "[::1]"] as const;

export const DASHBOARD_HEADER = "x-dashboard";

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // shortcut: inline styles stay allowed for the design shell, remove once it ships without them.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/** GET and HEAD only read. Every other method counts as a write. */
export function isWriteMethod(method: string | undefined): boolean {
  return method !== "GET" && method !== "HEAD";
}

/**
 * Accepts only a loopback name plus the exact port we listen on. A page on
 * another site that rebinds its DNS name to 127.0.0.1 still sends its own
 * name here, so it is refused.
 */
export function isAllowedHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const value = host.toLowerCase();
  return LOOPBACK_NAMES.some((name) => value === `${name}:${port}`);
}

/** The browser sets Origin on writes. It must be this same server. */
export function isSameOrigin(origin: string | undefined, host: string): boolean {
  return origin !== undefined && origin.toLowerCase() === `http://${host.toLowerCase()}`;
}

/** A custom header forces a CORS preflight, which this server never approves. */
export function hasDashboardHeader(value: string | string[] | undefined): boolean {
  return value === "1";
}

/**
 * Turns a raw request path into a relative file path, or null when it tries
 * anything unusual: climbing out, encoded tricks, NUL bytes, backslashes,
 * drive letters, or Windows stream names. Null means refuse, never repair.
 */
export function safeRelativePath(rawPath: string): string | null {
  if (!rawPath.startsWith("/")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\") || decoded.includes(":")) return null;
  const segments = decoded.split("/").filter((segment) => segment !== "");
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  // A second decode must not produce a climb either (double encoding).
  if (segments.some((segment) => /%2e|%2f|%5c|%00/i.test(segment))) return null;
  return segments.join("/");
}
