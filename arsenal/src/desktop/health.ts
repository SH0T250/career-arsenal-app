import { LOOPBACK_HOST } from "../server/security.ts";
import { healthResponseSchema, type HealthResponse } from "./schema.ts";

export type PortProbeResult =
  | { readonly kind: "free" }
  | { readonly kind: "ours"; readonly health: HealthResponse }
  | { readonly kind: "foreign"; readonly reason: string };

export interface ProbeHealthOptions {
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly retryOnTimeout?: boolean;
}

function extractErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const direct = Reflect.get(error, "code");
  if (typeof direct === "string") return direct;
  const cause = Reflect.get(error, "cause");
  if (typeof cause === "object" && cause !== null) {
    const causeCode = Reflect.get(cause, "code");
    if (typeof causeCode === "string") return causeCode;
  }
  return undefined;
}

function isConnectionRefused(error: unknown): boolean {
  return extractErrorCode(error) === "ECONNREFUSED";
}

async function probeOnce(
  port: number,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<PortProbeResult | { readonly kind: "timeout" }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchImpl(`http://${LOOPBACK_HOST}:${port}/api/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: controller.signal,
    });
    if (!res.ok) {
      return { kind: "foreign", reason: `HTTP ${res.status}` };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch (jsonError: unknown) {
      if (jsonError instanceof Error && jsonError.name === "AbortError") {
        return { kind: "timeout" };
      }
      return { kind: "foreign", reason: "non-JSON health response" };
    }
    const parsed = healthResponseSchema.safeParse(body);
    if (!parsed.success) {
      return { kind: "foreign", reason: "unexpected health payload" };
    }
    return { kind: "ours", health: parsed.data };
  } catch (error: unknown) {
    if (isConnectionRefused(error)) {
      return { kind: "free" };
    }
    if (error instanceof Error && error.name === "AbortError") {
      return { kind: "timeout" };
    }
    const code = extractErrorCode(error);
    return {
      kind: "foreign",
      reason: code ? `probe failed (${code})` : "probe failed",
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probes http://127.0.0.1:<port>/api/health (refusing redirects) and classifies
 * the listener as free, ours, or foreign. Retries once on timeout so a busy
 * local server is not misclassified as foreign.
 */
export async function probeHealth(
  port: number,
  options: ProbeHealthOptions = {},
): Promise<PortProbeResult> {
  const timeoutMs = options.timeoutMs ?? 1_500;
  const fetchImpl = options.fetchImpl ?? fetch;
  const retryOnTimeout = options.retryOnTimeout ?? true;

  const first = await probeOnce(port, timeoutMs, fetchImpl);
  if (first.kind !== "timeout") return first;

  if (retryOnTimeout) {
    const second = await probeOnce(port, timeoutMs, fetchImpl);
    if (second.kind !== "timeout") return second;
  }

  return { kind: "foreign", reason: "health probe timed out" };
}
