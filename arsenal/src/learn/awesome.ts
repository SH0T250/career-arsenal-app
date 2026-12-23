import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { Database } from "../db/database.ts";
import { readConfinedFileText } from "./gaps.ts";
import {
  MAX_URL_LEN,
  awesomeListItemSchema,
  type AwesomeIndexResponse,
  type AwesomeListItem,
} from "./schema.ts";

export const AWESOME_README_URL =
  "https://raw.githubusercontent.com/sindresorhus/awesome/main/readme.md";
export const AWESOME_SOURCE_URL = "https://github.com/sindresorhus/awesome";
export const AWESOME_REFRESH_MS = 7 * 24 * 3600 * 1000;
const MIN_EXPECTED_LISTS = 100;
const MAX_CACHE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024;
const FUTURE_CLOCK_SKEW_MS = 60_000;

export function safeHttps(raw: unknown): string {
  if (typeof raw !== "string") return "";
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:") return "";
    return parsed.href.length <= MAX_URL_LEN ? parsed.href : "";
  } catch {
    return "";
  }
}

/**
 * Parses the sindresorhus/awesome readme markdown into [{ section, name, url, desc }].
 * Keeps only https:// links within MAX_URL_LEN, skips Contents and Related sections,
 * and strips inline markdown links from descriptions.
 */
export function parseAwesome(md: string): AwesomeListItem[] {
  const out: AwesomeListItem[] = [];
  let section = "";
  for (const line of String(md).split(/\r?\n/)) {
    const heading = /^## (.+)/.exec(line);
    if (heading?.[1]) {
      section = heading[1].trim().slice(0, 160);
      continue;
    }
    if (!section || /^(contents|related)$/i.test(section)) continue;
    const match = /^\s*- \[([^\]]+)\]\(([^)\s]+)\)(?:\s+-\s+(.*))?/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const url = safeHttps(match[2]);
    if (!url) continue;
    const name = match[1].trim().slice(0, 200);
    if (!name) continue;
    const desc = (match[3] ?? "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .trim()
      .slice(0, 300);
    const validated = awesomeListItemSchema.safeParse({ section, name, url, desc });
    if (validated.success) out.push(validated.data);
  }
  return out;
}

interface CachedAwesome {
  at: string | null;
  source: string;
  lists: AwesomeListItem[];
}

const legacyAwesomeEnvelopeSchema = z.strictObject({
  at: z.string().max(40).nullable().optional(),
  source: z.string().max(MAX_URL_LEN).optional(),
  lists: z.array(z.unknown()),
  stale: z.boolean().optional(),
  error: z.string().max(300).optional(),
});

function sanitizeTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 40) return null;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : null;
}

function readDbCache(db: Database): CachedAwesome | null {
  try {
    const row = db
      .prepare("SELECT fetched_at, source, lists_json FROM learn_awesome_cache WHERE id = 1")
      .get() as { fetched_at: string | null; source: string; lists_json: string } | undefined;
    if (!row) return null;
    const rawLists: unknown = JSON.parse(row.lists_json);
    if (!Array.isArray(rawLists)) return null;
    const lists: AwesomeListItem[] = [];
    for (const item of rawLists) {
      const parsed = awesomeListItemSchema.safeParse(item);
      if (parsed.success) {
        const cleanUrl = safeHttps(parsed.data.url);
        if (cleanUrl) lists.push({ ...parsed.data, url: cleanUrl });
      }
    }
    return {
      at: sanitizeTimestamp(row.fetched_at),
      source: safeHttps(row.source) || AWESOME_SOURCE_URL,
      lists,
    };
  } catch {
    return null;
  }
}

function writeDbCache(db: Database, cache: CachedAwesome): void {
  db.prepare(
    `INSERT INTO learn_awesome_cache (id, fetched_at, source, lists_json)
     VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       fetched_at = excluded.fetched_at,
       source = excluded.source,
       lists_json = excluded.lists_json`,
  ).run(cache.at, cache.source, JSON.stringify(cache.lists));
}

function readLegacyFileCache(dataRoot: string): CachedAwesome | null {
  try {
    const realRoot = realpathSync(resolve(dataRoot));
    const file = readConfinedFileText(
      realRoot,
      join(realRoot, "data", "cache", "awesome-index.json"),
      MAX_CACHE_FILE_BYTES,
    );
    if (!file) return null;
    const parsedJson: unknown = JSON.parse(file.text);
    const envelope = legacyAwesomeEnvelopeSchema.safeParse(parsedJson);
    if (!envelope.success) return null;
    const lists: AwesomeListItem[] = [];
    for (const item of envelope.data.lists) {
      const check = awesomeListItemSchema.safeParse(item);
      if (check.success) {
        const cleanUrl = safeHttps(check.data.url);
        if (cleanUrl) lists.push({ ...check.data, url: cleanUrl });
      }
    }
    return {
      at: sanitizeTimestamp(envelope.data.at),
      source: safeHttps(envelope.data.source) || AWESOME_SOURCE_URL,
      lists,
    };
  } catch {
    return null;
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error("response exceeded size limit");
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("response exceeded size limit");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("response exceeded size limit");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

const inFlightRefreshes = new WeakMap<Database, Promise<AwesomeIndexResponse>>();

export interface AwesomeIndexOptions {
  force?: boolean;
  now?: () => Date;
  fetchImpl?: typeof fetch;
}

/**
 * Returns the cached sindresorhus/awesome index when fresh (< 7 days and not in the future),
 * otherwise fetches from GitHub with a 2 MB download cap and updates the SQLite cache.
 * Coalesces concurrent refreshes per database handle. Never throws.
 */
export async function getAwesomeIndex(
  db: Database,
  dataRoot: string,
  options: AwesomeIndexOptions = {},
): Promise<AwesomeIndexResponse> {
  const nowMs = (options.now ? options.now() : new Date()).getTime();
  const force = options.force === true;

  let cached = readDbCache(db);
  if (!cached) {
    const legacy = readLegacyFileCache(dataRoot);
    if (legacy && legacy.lists.length > 0) {
      try {
        writeDbCache(db, legacy);
      } catch {
        // Keep serving the legacy copy even if SQLite is busy.
      }
      cached = legacy;
    }
  }

  if (!force && cached?.at) {
    const cachedMs = Date.parse(cached.at);
    if (
      Number.isFinite(cachedMs) &&
      cachedMs <= nowMs + FUTURE_CLOCK_SKEW_MS &&
      nowMs - cachedMs < AWESOME_REFRESH_MS
    ) {
      return {
        at: cached.at,
        source: cached.source,
        lists: cached.lists,
      };
    }
  }

  const existingRefresh = inFlightRefreshes.get(db);
  if (existingRefresh) return existingRefresh;

  const doFetch = options.fetchImpl ?? fetch;
  const refreshPromise: Promise<AwesomeIndexResponse> =
    (async (): Promise<AwesomeIndexResponse> => {
      try {
        const response = await doFetch(AWESOME_README_URL, {
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new Error(`GitHub answered ${response.status}`);
        }
        const text = await readBoundedText(response, MAX_DOWNLOAD_BYTES);
        const lists = parseAwesome(text);
        if (lists.length < MIN_EXPECTED_LISTS) {
          throw new Error("index looked incomplete");
        }
        const fresh: CachedAwesome = {
          at: new Date(nowMs).toISOString(),
          source: AWESOME_SOURCE_URL,
          lists,
        };
        writeDbCache(db, fresh);
        return {
          at: fresh.at,
          source: fresh.source,
          lists: fresh.lists,
        };
      } catch (error) {
        if (cached && cached.lists.length > 0) {
          return {
            at: cached.at,
            source: cached.source,
            lists: cached.lists,
            stale: true,
          };
        }
        const message = error instanceof Error ? error.message : "network error";
        return {
          at: null,
          lists: [],
          error: `Couldn't load the awesome index: ${message.slice(0, 200)}`,
        };
      } finally {
        queueMicrotask(() => {
          if (inFlightRefreshes.get(db) === refreshPromise) {
            inFlightRefreshes.delete(db);
          }
        });
      }
    })();

  inFlightRefreshes.set(db, refreshPromise);
  return refreshPromise;
}
