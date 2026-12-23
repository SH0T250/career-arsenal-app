import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Database } from "../db/database.ts";
import {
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

export function safeHttps(raw: unknown): string {
  if (typeof raw !== "string") return "";
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" ? parsed.href : "";
  } catch {
    return "";
  }
}

/**
 * Parses the sindresorhus/awesome readme markdown into [{ section, name, url, desc }].
 * Keeps only https:// links, skips Contents and Related sections, strips inline markdown links.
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
    out.push({ section, name, url, desc });
  }
  return out;
}

interface CachedAwesome {
  at: string | null;
  source: string;
  lists: AwesomeListItem[];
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
      if (parsed.success && safeHttps(parsed.data.url)) {
        lists.push({ ...parsed.data, url: safeHttps(parsed.data.url) });
      }
    }
    return {
      at: row.fetched_at,
      source: row.source || AWESOME_SOURCE_URL,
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
    const candidate = join(realRoot, "data", "cache", "awesome-index.json");
    const ls = lstatSync(candidate);
    if (!ls.isFile() && !ls.isSymbolicLink()) return null;
    const real = realpathSync(candidate);
    if (real !== realRoot && !real.startsWith(realRoot + sep)) return null;
    const st = statSync(real);
    if (!st.isFile() || st.size > MAX_CACHE_FILE_BYTES) return null;
    const parsed: unknown = JSON.parse(readFileSync(real, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.lists)) return null;
    const lists: AwesomeListItem[] = [];
    for (const item of obj.lists) {
      const check = awesomeListItemSchema.safeParse(item);
      if (check.success && safeHttps(check.data.url)) {
        lists.push({ ...check.data, url: safeHttps(check.data.url) });
      }
    }
    return {
      at: typeof obj.at === "string" ? obj.at : null,
      source:
        typeof obj.source === "string" && safeHttps(obj.source)
          ? safeHttps(obj.source)
          : AWESOME_SOURCE_URL,
      lists,
    };
  } catch {
    return null;
  }
}

export interface AwesomeIndexOptions {
  force?: boolean;
  now?: () => Date;
  fetchImpl?: typeof fetch;
}

/**
 * Returns the cached sindresorhus/awesome index when fresh (< 7 days),
 * otherwise fetches from GitHub and updates the SQLite cache. Never throws.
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
      writeDbCache(db, legacy);
      cached = legacy;
    }
  }

  if (!force && cached?.at) {
    const cachedMs = Date.parse(cached.at);
    if (Number.isFinite(cachedMs) && nowMs - cachedMs < AWESOME_REFRESH_MS) {
      return {
        at: cached.at,
        source: cached.source,
        lists: cached.lists,
      };
    }
  }

  const doFetch = options.fetchImpl ?? fetch;
  try {
    const response = await doFetch(AWESOME_README_URL, {
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      throw new Error(`GitHub answered ${response.status}`);
    }
    const text = await response.text();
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
  }
}
