import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Database } from "../db/database.ts";
import {
  MAX_URL_LEN,
  PLATFORM_STATES,
  platformIdRegex,
  platformStatusPostSchema,
  type CraigslistRow,
  type PlatformCard,
  type PlatformGuide,
  type PlatformSearchLink,
  type PlatformState,
  type PlatformsResponse,
} from "./schema.ts";

const STATE_SET = new Set<string>(PLATFORM_STATES);
const MAX_PLATFORMS_JSON_BYTES = 2 * 1024 * 1024;
const MAX_STATUS_JSON_BYTES = 256 * 1024;
const MAX_SCAN_HISTORY_BYTES = 16 * 1024 * 1024;
const LEGACY_STATUS_IMPORT_META_KEY = "platforms_legacy_status_imported";
const LEGACY_STATUS_CLEARED_META_KEY = "platforms_legacy_status_cleared";
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/;

/** True when child is the root or below it, including drive and UNC roots ending in a separator. */
function isUnderRoot(realRoot: string, child: string): boolean {
  const rel = relative(realRoot, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

/** Comparable instant for a first_seen value; date-only values count as UTC midnight. */
function seenInstant(raw: string): number {
  const normalized = raw.includes(" ") ? raw.replace(" ", "T") : raw;
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized) ? normalized : normalized + "Z";
  const t = Date.parse(ISO_DATE_RE.test(normalized) ? normalized + "T00:00:00Z" : withZone);
  return Number.isFinite(t) ? t : Number.NEGATIVE_INFINITY;
}

/** Day part of a YYYY-MM-DD or ISO timestamp value, or null when malformed. */
function dayOf(raw: string): string | null {
  const m = ISO_DATE_PREFIX_RE.exec(raw.trim());
  return m?.[1] ?? null;
}

export function safeHttps(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LEN) return "";
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? parsed.href : "";
  } catch {
    return "";
  }
}

function readBoundedFd(fd: number, maxBytes: number): Buffer | null {
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.alloc(Math.min(65_536, maxBytes + 1));
  for (;;) {
    const remaining = maxBytes + 1 - total;
    const toRead = Math.min(buf.length, remaining);
    const n = readSync(fd, buf, 0, toRead, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) return null;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total);
}

function readConfinedText(
  realRoot: string,
  candidatePath: string,
  maxBytes: number,
): string | null {
  let real: string;
  try {
    const ls = lstatSync(candidatePath);
    if (!ls.isFile() && !ls.isSymbolicLink()) return null;
    real = realpathSync(candidatePath);
    if (!isUnderRoot(realRoot, real)) return null;
  } catch {
    return null;
  }

  let fd: number | null = null;
  try {
    const expected = statSync(real);
    if (!expected.isFile() || expected.size > maxBytes) return null;
    fd = openSync(real, constants.O_RDONLY | NOFOLLOW_FLAG);
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.size > maxBytes) return null;
    if (actual.dev !== expected.dev || actual.ino !== expected.ino) return null;
    const data = readBoundedFd(fd, maxBytes);
    return data ? data.toString("utf8") : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function resolveRealRoot(dataRoot: string): string | null {
  try {
    return realpathSync(resolve(dataRoot));
  } catch {
    return null;
  }
}

function readJsonConfined<T>(
  realRoot: string | null,
  candidatePath: string,
  maxBytes: number,
  fallback: T,
): T {
  if (!realRoot) return fallback;
  const text = readConfinedText(realRoot, candidatePath, maxBytes);
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function optString(raw: unknown, maxLen = 2000): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  return s ? s.slice(0, maxLen) : undefined;
}

function optStringList(raw: unknown, maxItems = 30, maxLen = 500): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw.slice(0, maxItems)) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed.slice(0, maxLen));
  }
  return out;
}

/**
 * Newest Craigslist rows from scan-history.tsv, craigslist.org https only, one per URL
 * (the newest occurrence wins). Accepts YYYY-MM-DD or ISO timestamp first_seen values.
 * Headerless files fall back to the scanner column order:
 * url, first_seen, portal, title, company, status, location.
 * Pure function: takes the raw TSV text.
 */
export function craigslistRows(
  tsv: string,
  options: { days?: number; now?: Date; limit?: number } = {},
): CraigslistRow[] {
  const days = options.days ?? 21;
  const now = options.now ?? new Date();
  const limit = options.limit ?? 30;
  const lines = String(tsv || "").split(/\r?\n/);
  const head = (lines[0] ?? "").split("\t").map((h) => h.trim().toLowerCase());
  const hasHeader = head.includes("url") && head.includes("first_seen");
  let iUrl: number;
  let iSeen: number;
  let iTitle: number;
  let iCo: number;
  let iLoc: number;
  if (hasHeader) {
    const col = (name: string) => head.indexOf(name);
    iUrl = col("url");
    iSeen = col("first_seen");
    iTitle = col("title");
    iCo = col("company");
    iLoc = col("location");
    lines.shift();
  } else {
    iUrl = 0;
    iSeen = 1;
    iTitle = 3;
    iCo = 4;
    iLoc = 6;
  }
  if (iTitle < 0 || iCo < 0) return [];

  const today = now.toISOString().slice(0, 10);
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const newest = new Map<string, CraigslistRow>();
  const newestAt = new Map<string, number>();

  for (const line of lines) {
    if (!line) continue;
    const cols = line.split("\t");
    const firstSeen = dayOf(cols[iSeen] ?? "");
    if (!firstSeen || firstSeen < cutoff || firstSeen > today) continue;
    const url = safeHttps(cols[iUrl]);
    if (!url) continue;
    let hostname: string;
    try {
      hostname = new URL(url).hostname;
    } catch {
      continue;
    }
    if (!/(^|\.)craigslist\.org$/i.test(hostname)) continue;
    const seenKey = seenInstant((cols[iSeen] ?? "").trim());
    const prev = newestAt.get(url);
    if (prev !== undefined && prev > seenKey) continue;
    newestAt.set(url, seenKey);
    newest.set(url, {
      url,
      date: firstSeen,
      title: (cols[iTitle] ?? "").slice(0, 160),
      location: iLoc >= 0 ? (cols[iLoc] ?? "") : "",
    });
  }

  // Sort by the full timestamp before the row cap so newer same-day listings are kept.
  return [...newest.values()]
    .sort(
      (a, b) =>
        (newestAt.get(b.url) ?? Number.NEGATIVE_INFINITY) -
          (newestAt.get(a.url) ?? Number.NEGATIVE_INFINITY) || b.date.localeCompare(a.date),
    )
    .slice(0, limit);
}

interface StoredStatus {
  status: PlatformState;
  at: string | null;
}

type LegacyStatusRead =
  { kind: "missing" } | { kind: "invalid" } | { kind: "ok"; status: Record<string, unknown> };

/**
 * Reads legacy data/gig-status.json without collapsing failures into an empty map.
 * A missing file is distinct from a file that exists but cannot be read or parsed,
 * so an unreadable history is never treated as imported.
 */
function readLegacyStatuses(realRoot: string | null, dataRoot: string): LegacyStatusRead {
  if (!realRoot) return { kind: "invalid" };
  const candidate = join(dataRoot, "data", "gig-status.json");
  try {
    lstatSync(candidate);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "invalid" };
  }
  const text = readConfinedText(realRoot, candidate, MAX_STATUS_JSON_BYTES);
  if (text === null) return { kind: "invalid" };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { kind: "invalid" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { kind: "invalid" };
  const status = (raw as Record<string, unknown>).status;
  if (status === undefined) return { kind: "invalid" };
  if (!status || typeof status !== "object" || Array.isArray(status)) return { kind: "invalid" };
  // Every entry must be a well-formed record. An entry that cannot be imported (wrong
  // shape, bad id, or unknown status) makes the whole file invalid, so it is preserved
  // instead of being silently dropped and later overwritten.
  for (const [id, entry] of Object.entries(status as Record<string, unknown>)) {
    if (!platformIdRegex.test(id) || !entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { kind: "invalid" };
    }
    const value = (entry as { status?: unknown }).status;
    if (typeof value !== "string" || !STATE_SET.has(value)) return { kind: "invalid" };
  }
  return { kind: "ok", status: status as Record<string, unknown> };
}

function legacyImportDone(db: Database): boolean {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = ?")
    .get(LEGACY_STATUS_IMPORT_META_KEY) as { value: string } | undefined;
  return row !== undefined;
}

function markLegacyImportDone(db: Database): void {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(
    LEGACY_STATUS_IMPORT_META_KEY,
    "1",
  );
}

/**
 * One-time import of legacy data/gig-status.json into SQLite.
 * The imported marker is only written when the legacy file was read and parsed
 * successfully (merged without replacing newer SQLite statuses). A missing file leaves the
 * import pending so a file restored later is still picked up. An unreadable,
 * oversized, or malformed file also leaves it pending, and mirroring then refuses
 * to overwrite that file.
 */
function importLegacyStatusesOnce(db: Database, realRoot: string | null, dataRoot: string): void {
  if (legacyImportDone(db)) return;

  db.exec("BEGIN IMMEDIATE");
  try {
    if (legacyImportDone(db)) {
      db.exec("COMMIT");
      return;
    }

    let legacy = readLegacyStatuses(realRoot, dataRoot);
    if (legacy.kind === "ok" && legacyFileIsGeneratedMirror(db, realRoot, dataRoot)) {
      legacy = { kind: "missing" };
    }
    if (legacy.kind === "invalid") {
      // Never complete the import while a legacy file exists but cannot be read or parsed,
      // even if SQLite already holds statuses. Mirroring stays blocked until the file is repaired.
      db.exec("COMMIT");
      return;
    }
    if (legacy.kind === "missing") {
      // Leave the import pending: the file may be temporarily moved away during a repair,
      // and a file that reappears later is merged without replacing newer SQLite statuses.
      db.exec("COMMIT");
      return;
    }

    // Merge legacy records without replacing statuses already saved in SQLite.
    const cleared = readClearedWhilePending(db);
    const upsert = db.prepare(
      "INSERT OR IGNORE INTO platform_statuses (id, status, updated_at) VALUES (?, ?, ?)",
    );
    for (const [id, entry] of Object.entries(legacy.status)) {
      if (cleared.has(id)) continue;
      if (!platformIdRegex.test(id) || !entry || typeof entry !== "object") continue;
      const e = entry as { status?: unknown; at?: unknown };
      const status = typeof e.status === "string" ? e.status : "";
      if (!status || !STATE_SET.has(status)) continue;
      const at =
        typeof e.at === "string" && ISO_DATE_RE.test(e.at)
          ? e.at
          : new Date().toISOString().slice(0, 10);
      upsert.run(id, status, at);
    }
    markLegacyImportDone(db);
    db.prepare("DELETE FROM meta WHERE key = ?").run(LEGACY_STATUS_CLEARED_META_KEY);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Ids whose status the user cleared while the legacy import was still pending. */
function readClearedWhilePending(db: Database): Set<string> {
  const row = db
    .prepare("SELECT value FROM meta WHERE key = ?")
    .get(LEGACY_STATUS_CLEARED_META_KEY) as { value: string } | undefined;
  if (!row) return new Set();
  try {
    const parsed: unknown = JSON.parse(row.value);
    return new Set(
      Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [],
    );
  } catch {
    return new Set();
  }
}

/** Remembers or forgets an explicit clear made while the legacy import is pending. */
function recordPendingClear(db: Database, id: string, clearedNow: boolean): void {
  if (legacyImportDone(db)) return;
  const cleared = readClearedWhilePending(db);
  if (clearedNow) cleared.add(id);
  else cleared.delete(id);
  if (cleared.size === 0) {
    db.prepare("DELETE FROM meta WHERE key = ?").run(LEGACY_STATUS_CLEARED_META_KEY);
    return;
  }
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(LEGACY_STATUS_CLEARED_META_KEY, JSON.stringify([...cleared].sort()));
}

/** True when mirroring would overwrite a legacy status file that has not been imported yet. */
const LEGACY_MIRROR_HASH_META_KEY = "platforms_legacy_mirror_sha256";
const LEGACY_MIRROR_PREV_HASH_META_KEY = "platforms_legacy_mirror_prev_sha256";

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * True when data/gig-status.json is exactly the mirror this app wrote while the legacy
 * import was still pending (for example after the original file was moved away for repair).
 * Such a generated mirror is never treated as legacy input, so the import stays pending
 * and the original file is still merged when it is restored.
 */
function legacyFileIsGeneratedMirror(
  db: Database,
  realRoot: string | null,
  dataRoot: string,
): boolean {
  if (!realRoot) return false;
  const rows = db
    .prepare("SELECT value FROM meta WHERE key IN (?, ?)")
    .all(LEGACY_MIRROR_HASH_META_KEY, LEGACY_MIRROR_PREV_HASH_META_KEY) as { value: string }[];
  if (rows.length === 0) return false;
  const text = readConfinedText(
    realRoot,
    join(dataRoot, "data", "gig-status.json"),
    MAX_STATUS_JSON_BYTES,
  );
  if (text === null) return false;
  const hash = sha256Text(text);
  return rows.some((row) => row.value === hash);
}

function legacyStatusPending(db: Database, realRoot: string | null, dataRoot: string): boolean {
  if (legacyImportDone(db)) return false;
  if (readLegacyStatuses(realRoot, dataRoot).kind === "missing") return false;
  // A mirror generated while pending may be refreshed; a real legacy file may not be overwritten.
  return !legacyFileIsGeneratedMirror(db, realRoot, dataRoot);
}

function loadStatusMap(db: Database): Map<string, StoredStatus> {
  const rows = db.prepare("SELECT id, status, updated_at FROM platform_statuses").all() as {
    id: string;
    status: string;
    updated_at: string;
  }[];
  const map = new Map<string, StoredStatus>();
  for (const row of rows) {
    if (platformIdRegex.test(row.id) && STATE_SET.has(row.status)) {
      map.set(row.id, {
        status: row.status as PlatformState,
        at: row.updated_at || null,
      });
    }
  }
  return map;
}

function cleanCard(raw: unknown, statuses: Map<string, StoredStatus>): PlatformCard | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!platformIdRegex.test(id) || !name) return null;

  const sourcesRaw = Array.isArray(obj.sources) ? obj.sources : [];
  const sources = sourcesRaw.map((u) => safeHttps(u)).filter(Boolean);

  const searchesRaw = Array.isArray(obj.searches) ? obj.searches : [];
  const searches: PlatformSearchLink[] = [];
  for (const item of searchesRaw) {
    if (!item || typeof item !== "object") continue;
    const sObj = item as Record<string, unknown>;
    const url = safeHttps(sObj.url);
    if (!url) continue;
    searches.push({
      label: typeof sObj.label === "string" ? sObj.label.trim().slice(0, 120) : "",
      url,
    });
  }

  const saved = statuses.get(id);
  const card: PlatformCard = {
    id,
    name: name.slice(0, 160),
    url: safeHttps(obj.url),
    searches,
    sources,
    status: saved?.status ?? "",
    statusAt: saved?.at ?? null,
  };

  if (typeof obj.rating === "number" && Number.isFinite(obj.rating)) {
    card.rating = obj.rating;
  } else if (obj.rating === null) {
    card.rating = null;
  }
  if (typeof obj.priority === "number" && Number.isInteger(obj.priority)) {
    card.priority = obj.priority;
  } else if (obj.priority === null) {
    card.priority = null;
  }

  const kind = optString(obj.kind, 200);
  if (kind !== undefined) card.kind = kind;
  const ratingNote = optString(obj.ratingNote, 120);
  if (ratingNote !== undefined) card.ratingNote = ratingNote;
  const evidence = optString(obj.evidence, 300);
  if (evidence !== undefined) card.evidence = evidence;
  const what = optString(obj.what);
  if (what !== undefined) card.what = what;
  const why = optString(obj.why);
  if (why !== undefined) card.why = why;
  const howIn = optString(obj.howIn);
  if (howIn !== undefined) card.howIn = howIn;
  const pay = optString(obj.pay);
  if (pay !== undefined) card.pay = pay;
  const steady = optString(obj.steady);
  if (steady !== undefined) card.steady = steady;
  const fit = optString(obj.fit);
  if (fit !== undefined) card.fit = fit;
  const signal = optString(obj.signal);
  if (signal !== undefined) card.signal = signal;
  const take = optString(obj.take);
  if (take !== undefined) card.take = take;
  const warn = optString(obj.warn);
  if (warn !== undefined) card.warn = warn;

  const redditGood = optStringList(obj.redditGood);
  if (redditGood !== undefined) card.redditGood = redditGood;
  const redditBad = optStringList(obj.redditBad);
  if (redditBad !== undefined) card.redditBad = redditBad;

  return card;
}

function cleanGuide(raw: unknown): PlatformGuide | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const guide: PlatformGuide = {};
  const checked = optString(obj.checked, 40);
  if (checked !== undefined) guide.checked = checked;
  const status = optString(obj.status, 1000);
  if (status !== undefined) guide.status = status;
  const method = optString(obj.method, 1000);
  if (method !== undefined) guide.method = method;
  return Object.keys(guide).length > 0 ? guide : null;
}

function catalogPlatformIds(realRoot: string | null, dataRoot: string): Set<string> {
  const cardsRaw = readJsonConfined<Record<string, unknown>>(
    realRoot,
    join(dataRoot, "data", "gig-platforms.json"),
    MAX_PLATFORMS_JSON_BYTES,
    {},
  );
  const ids = new Set<string>();
  if (!cardsRaw || typeof cardsRaw !== "object" || Array.isArray(cardsRaw)) return ids;
  for (const list of [cardsRaw.ai, cardsRaw.local]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const id =
        typeof (item as Record<string, unknown>).id === "string"
          ? ((item as Record<string, unknown>).id as string).trim()
          : "";
      if (platformIdRegex.test(id)) ids.add(id);
    }
  }
  return ids;
}

export function buildPlatforms(
  db: Database,
  dataRoot: string,
  options: { now?: Date } = {},
): PlatformsResponse {
  const realRoot = resolveRealRoot(dataRoot);
  importLegacyStatusesOnce(db, realRoot, dataRoot);
  const statuses = loadStatusMap(db);

  const cardsRaw = readJsonConfined<Record<string, unknown>>(
    realRoot,
    join(dataRoot, "data", "gig-platforms.json"),
    MAX_PLATFORMS_JSON_BYTES,
    {},
  );

  const catalog: Record<string, unknown> =
    cardsRaw && typeof cardsRaw === "object" && !Array.isArray(cardsRaw) ? cardsRaw : {};
  const aiList = Array.isArray(catalog.ai) ? catalog.ai : [];
  const localList = Array.isArray(catalog.local) ? catalog.local : [];

  const ai = aiList
    .map((entry) => cleanCard(entry, statuses))
    .filter((entry): entry is PlatformCard => entry !== null);
  const local = localList
    .map((entry) => cleanCard(entry, statuses))
    .filter((entry): entry is PlatformCard => entry !== null);

  // Keep the first card for each id so one status select maps to exactly one platform.
  const seenIds = new Set<string>();
  const uniqueById = (card: PlatformCard): boolean => {
    if (seenIds.has(card.id)) return false;
    seenIds.add(card.id);
    return true;
  };
  const aiUnique = ai.filter(uniqueById);
  const localUnique = local.filter(uniqueById);

  const tsv = realRoot
    ? (readConfinedText(
        realRoot,
        join(dataRoot, "data", "scan-history.tsv"),
        MAX_SCAN_HISTORY_BYTES,
      ) ?? "")
    : "";

  return {
    checked: optString(catalog.checked, 40) ?? null,
    guide: cleanGuide(catalog.guide),
    note: optString(catalog.note, 1000) ?? "",
    ai: aiUnique,
    local: localUnique,
    craigslist: craigslistRows(tsv, options.now ? { now: options.now } : {}),
  };
}

function mirrorStatusesToFile(db: Database, dataRoot: string): void {
  let tmp: string | null = null;
  try {
    const realRoot = resolveRealRoot(dataRoot);
    if (!realRoot) return;
    const dataDir = join(realRoot, "data");
    mkdirSync(dataDir, { recursive: true });
    const realDataDir = realpathSync(dataDir);
    if (!isUnderRoot(realRoot, realDataDir)) return;

    const target = join(realDataDir, "gig-status.json");
    if (legacyStatusPending(db, realRoot, dataRoot)) return;
    try {
      const ls = lstatSync(target);
      if (ls.isSymbolicLink() || !ls.isFile()) return;
    } catch {
      // File does not exist yet.
    }

    const statuses = loadStatusMap(db);
    const payload: { status: Record<string, { status: PlatformState; at: string }> } = {
      status: {},
    };
    for (const [id, entry] of statuses.entries()) {
      if (entry.status) {
        payload.status[id] = {
          status: entry.status,
          at: entry.at ?? new Date().toISOString().slice(0, 10),
        };
      }
    }

    tmp = join(dirname(target), ".gig-status." + randomUUID() + ".tmp");
    const pending = !legacyImportDone(db);
    const written = JSON.stringify(payload, null, 2) + "\n";
    writeFileSync(tmp, written, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    const newHash = sha256Text(written);
    const readHash = (key: string): string | undefined =>
      (db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)
        ?.value;
    const setHash = db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    const currentHash = readHash(LEGACY_MIRROR_HASH_META_KEY);
    if (pending) {
      // Record the fingerprint before the mirror becomes visible, and keep the previous
      // fingerprint too, so whichever mirror is on disk is recognized even if a later
      // metadata write fails or the process stops between these steps.
      db.exec("BEGIN IMMEDIATE");
      try {
        if (currentHash !== undefined && currentHash !== newHash) {
          setHash.run(LEGACY_MIRROR_PREV_HASH_META_KEY, currentHash);
        }
        setHash.run(LEGACY_MIRROR_HASH_META_KEY, newHash);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    }
    try {
      renameSync(tmp, target);
    } catch (err) {
      if (pending) {
        // Nothing was published; put the fingerprint back to the mirror still on disk.
        try {
          if (currentHash === undefined) {
            db.prepare("DELETE FROM meta WHERE key = ?").run(LEGACY_MIRROR_HASH_META_KEY);
          } else {
            setHash.run(LEGACY_MIRROR_HASH_META_KEY, currentHash);
          }
        } catch {
          // The previous fingerprint is still kept, so the old mirror stays recognized.
        }
      }
      throw err;
    }
    tmp = null;
    try {
      db.prepare("DELETE FROM meta WHERE key = ?").run(LEGACY_MIRROR_PREV_HASH_META_KEY);
    } catch {
      // Keeping the previous fingerprint is harmless; it only matches the older mirror.
    }
  } catch {
    // SQLite is the source of truth; never fail a committed status update if the mirror write fails.
    if (tmp) {
      try {
        unlinkSync(tmp);
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}

export interface PlatformStatusActionResult {
  ok: boolean;
  id?: string;
  status?: PlatformState;
  statusAt?: string | null;
  error?: string;
}

export function setPlatformStatus(
  db: Database,
  dataRoot: string,
  rawBody: unknown,
  options: { now?: Date } = {},
): PlatformStatusActionResult {
  const parsed = platformStatusPostSchema.safeParse(rawBody);
  if (!parsed.success) {
    return { ok: false, error: "Unknown platform or status." };
  }
  const { id, status } = parsed.data;
  const realRoot = resolveRealRoot(dataRoot);
  const knownIds = catalogPlatformIds(realRoot, dataRoot);
  if (!knownIds.has(id)) {
    return { ok: false, error: "Unknown platform." };
  }

  importLegacyStatusesOnce(db, realRoot, dataRoot);

  const today = (options.now ?? new Date()).toISOString().slice(0, 10);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (status) {
      db.prepare(
        "INSERT OR REPLACE INTO platform_statuses (id, status, updated_at) VALUES (?, ?, ?)",
      ).run(id, status, today);
    } else {
      db.prepare("DELETE FROM platform_statuses WHERE id = ?").run(id);
    }
    recordPendingClear(db, id, !status);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  mirrorStatusesToFile(db, dataRoot);
  return {
    ok: true,
    id,
    status,
    statusAt: status ? today : null,
  };
}
