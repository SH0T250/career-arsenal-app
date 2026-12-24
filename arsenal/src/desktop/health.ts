import { LOOPBACK_HOST } from "../server/security.ts";
import { healthResponseSchema, type HealthResponse } from "./schema.ts";

export type PortProbeResult =
  | { readonly kind: "free" }
  | { readonly kind: "ours"; readonly health: HealthResponse }
  | { readonly kind: "foreign"; readonly reason: string };

export interface ProbeHealthOptions {
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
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
  const code = extractErrorCode(error);
  return code === "ECONNREFUSED";
}

/**
 * Probes http://127.0.0.1:<port>/api/health and classifies the listener as
 * free, ours (strictly matching Career Arsenal health schema), or foreign.
 */
export async function probeHealth(
  port: number,
  options: ProbeHealthOptions = {},
): Promise<PortProbeResult> {
  const timeoutMs = options.timeoutMs ?? 1_500;
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchImpl(`http://${LOOPBACK_HOST}:${port}/api/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { kind: "foreign", reason: `HTTP ${res.status}` };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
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
      return { kind: "foreign", reason: "health probe timed out" };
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
