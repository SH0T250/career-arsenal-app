import { z } from "zod";
import { computeRowRevision } from "./readers.ts";
import type { Database } from "../db/database.ts";
import { toFtsQuery } from "../db/search.ts";
import type { CanonicalState } from "./engine.ts";
import {
  APPLICATION_DOC_TYPE,
  META_ISSUE_COUNT,
  META_AMBIGUOUS_ALIASES,
  META_NO_NOTES_ALIASES,
  META_NO_STATUS_ALIASES,
  META_SYNCED_AT,
  META_TRACKER_FOUND,
  getMeta,
  loadStoredStates,
} from "./sync.ts";

export const AGE_FILTERS = ["all", "7d", "30d"] as const;
export const SORT_FIELDS = ["date", "score", "company", "status", "num"] as const;
export const SORT_DIRS = ["asc", "desc"] as const;

export const stateSummarySchema = z.object({
  id: z.string(),
  label: z.string(),
  terminal: z.boolean(),
});

export const applicationListItemSchema = z.object({
  id: z.string().min(1),
  num: z.number().int().positive(),
  date: z.string(),
  appliedDate: z.string().nullable(),
  appliedDateApprox: z.boolean(),
  company: z.string(),
  role: z.string(),
  via: z.string(),
  location: z.string(),
  score: z.number().nullable(),
  scoreText: z.string(),
  statusId: z.string().nullable(),
  statusLabel: z.string(),
  statusRaw: z.string(),
  pdfReady: z.boolean(),
  hasReport: z.boolean(),
  duplicateNum: z.boolean(),
});

export const applicationsSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  byStatus: z.record(z.string(), z.number().int().nonnegative()),
  active: z.number().int().nonnegative(),
  interviewing: z.number().int().nonnegative(),
  offers: z.number().int().nonnegative(),
});

export const applicationsListResponseSchema = z.object({
  ok: z.literal(true),
  trackerFound: z.boolean(),
  syncedAt: z.string().nullable(),
  issues: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  matched: z.number().int().nonnegative(),
  summary: applicationsSummarySchema,
  states: z.array(stateSummarySchema),
  items: z.array(applicationListItemSchema),
});

export const statusHistoryItemSchema = z.object({
  date: z.string(),
  from: z.string().nullable(),
  to: z.string(),
  source: z.string(),
  note: z.string(),
});

export const applicationReportSchema = z.object({
  numbers: z.array(z.number().int().positive()),
  available: z.boolean(),
  text: z.string().nullable(),
});

export const applicationDetailItemSchema = applicationListItemSchema.extend({
  rowKey: z.string().min(1),
  revision: z.string().regex(/^[0-9a-f]{24}$/),
  notes: z.string(),
  url: z.string().nullable(),
  report: applicationReportSchema.nullable(),
  history: z.array(statusHistoryItemSchema),
  /** True when the tracker number is shared, so the ledger cannot be tied to one row. */
  historyAmbiguous: z.boolean(),
  /** True when this row's tracker table has a Status column and an unambiguous ledger number. */
  canEditStatus: z.boolean(),
  /** True when this row's tracker table has a Notes column. */
  canEditNotes: z.boolean(),
});

export const applicationDetailResponseSchema = z.object({
  ok: z.literal(true),
  item: applicationDetailItemSchema,
});

export const applicationsStatesResponseSchema = z.object({
  ok: z.literal(true),
  states: z.array(stateSummarySchema),
});

export type ApplicationsListResponse = z.infer<typeof applicationsListResponseSchema>;
export type ApplicationDetailResponse = z.infer<typeof applicationDetailResponseSchema>;
export type ApplicationsStatesResponse = z.infer<typeof applicationsStatesResponseSchema>;

const positiveIntString = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d{1,7}$/, "must be a whole number")
    .transform((v) => Number.parseInt(v, 10))
    .pipe(z.number().int().min(min).max(max));

export const applicationsListQuerySchema = z
  .object({
    q: z.string().max(200).optional(),
    status: z.string().max(200).optional(),
    age: z.enum(AGE_FILTERS).default("all"),
    sort: z.enum(SORT_FIELDS).default("date"),
    dir: z.enum(SORT_DIRS).default("desc"),
    limit: positiveIntString(1, 200).default(50),
    offset: positiveIntString(0, 1_000_000).default(0),
  })
  .strict();

/**
 * Stable id: a tracker number (any positive safe integer, up to 16 digits), or
 * "num~hash" for a row sharing that number, with an optional "~n" tie-breaker.
 */
export const APPLICATION_ID_RE = /^[1-9]\d{0,15}(?:~[0-9a-f]{12}(?:~[1-9]\d{0,5})?)?$/;

export const applicationDetailQuerySchema = z
  .object({
    id: z.string().max(40).regex(APPLICATION_ID_RE, "must be an application id"),
  })
  .strict();

export type ApplicationsListQuery = z.infer<typeof applicationsListQuerySchema>;

const countRowSchema = z.object({ count: z.number() });
const statusCountRowSchema = z.object({
  status_id: z.string().nullable(),
  count: z.number(),
});

const appRowSchema = z.object({
  id: z.string(),
  alias: z.string(),
  num: z.number(),
  date: z.string(),
  company: z.string(),
  via: z.string(),
  role: z.string(),
  location: z.string(),
  url: z.string(),
  score_text: z.string(),
  score: z.number().nullable(),
  status_raw: z.string(),
  status_id: z.string().nullable(),
  pdf_ready: z.number(),
  report_numbers: z.string(),
  report_file: z.string().nullable(),
  report_text: z.string().nullable(),
  notes: z.string(),
  applied_date: z.string().nullable(),
  applied_date_approx: z.number(),
  duplicate_num: z.number(),
});

const listRowSchema = z.object({
  id: z.string(),
  num: z.number(),
  date: z.string(),
  company: z.string(),
  via: z.string(),
  role: z.string(),
  location: z.string(),
  score_text: z.string(),
  score: z.number().nullable(),
  status_raw: z.string(),
  status_id: z.string().nullable(),
  pdf_ready: z.number(),
  report_file: z.string().nullable(),
  applied_date: z.string().nullable(),
  applied_date_approx: z.number(),
  duplicate_num: z.number(),
});

/** Runs fn inside one read transaction, so a response never mixes two syncs. */
export function withReadSnapshot<T>(db: Database, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Keep the original error.
    }
    throw error;
  }
}

const LIST_COLUMNS = [
  "a.id",
  "a.num",
  "a.date",
  "a.company",
  "a.via",
  "a.role",
  "a.location",
  "a.score_text",
  "a.score",
  "a.status_raw",
  "a.status_id",
  "a.pdf_ready",
  "a.report_file",
  "a.applied_date",
  "a.applied_date_approx",
  "a.duplicate_num",
].join(", ");

const eventRowSchema = z.object({
  date: z.string(),
  from_state: z.string().nullable(),
  to_state: z.string(),
  source: z.string(),
  note: z.string(),
});

/** Returns url only when it is a valid http or https URL; otherwise null. */
export function safeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      // Never hand credentials from a stored link to the browser.
      parsed.username = "";
      parsed.password = "";
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function cutoffIsoDate(now: Date, days: number): string {
  const utc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days);
  return new Date(utc).toISOString().slice(0, 10);
}

/** Parses and validates the comma-separated status filter against canonical state ids + "other". */
export function parseStatusFilter(
  rawStatus: string | undefined,
  states: readonly CanonicalState[],
): { ids: string[]; includeOther: boolean } | null {
  if (rawStatus === undefined || rawStatus.trim() === "") return null;
  const allowed = new Set(states.map((s) => s.id));
  const ids: string[] = [];
  let includeOther = false;
  for (const part of rawStatus.split(",")) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (token === "other") {
      includeOther = true;
    } else if (allowed.has(token)) {
      if (!ids.includes(token)) ids.push(token);
    } else {
      throw new InvalidQueryError("Unknown status filter.");
    }
  }
  return ids.length > 0 || includeOther ? { ids, includeOther } : null;
}

export class InvalidQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidQueryError";
  }
}

function mapListItem(
  row: z.infer<typeof listRowSchema>,
  labelById: ReadonlyMap<string, string>,
): z.infer<typeof applicationListItemSchema> {
  const statusLabel =
    row.status_id !== null
      ? (labelById.get(row.status_id) ?? row.status_id)
      : row.status_raw || "Other";
  return {
    id: row.id,
    num: row.num,
    date: row.date,
    appliedDate: row.applied_date,
    appliedDateApprox: row.applied_date_approx === 1,
    company: row.company,
    role: row.role,
    via: row.via,
    location: row.location,
    score: row.score,
    scoreText: row.score_text,
    statusId: row.status_id,
    statusLabel,
    statusRaw: row.status_raw,
    pdfReady: row.pdf_ready === 1,
    hasReport: row.report_file !== null,
    duplicateNum: row.duplicate_num === 1,
  };
}

function buildOrderBy(
  sort: ApplicationsListQuery["sort"],
  dir: ApplicationsListQuery["dir"],
  states: readonly CanonicalState[],
): string {
  const dirSql = dir === "asc" ? "ASC" : "DESC";
  switch (sort) {
    case "date":
      return `a.applied_date IS NULL ASC, COALESCE(a.applied_date, a.date) ${dirSql}, a.num ${dirSql}, a.id ASC`;
    case "score":
      return `a.score IS NULL ASC, a.score ${dirSql}, a.num DESC, a.id ASC`;
    case "company":
      return `LOWER(a.company) ${dirSql}, LOWER(a.role) ASC, a.id ASC`;
    case "num":
      return `a.num ${dirSql}, a.id ASC`;
    case "status": {
      // Unknown statuses ("other") always sort last, in either direction.
      if (states.length === 0) {
        // Before the first successful sync there is no state list, and a CASE
        // with no WHEN is a SQL error. Sort known statuses by name instead.
        return `a.status_id IS NULL ASC, a.status_id ${dirSql}, a.id ASC`;
      }
      const cases = states
        .map((state, index) => `WHEN '${state.id.replaceAll("'", "''")}' THEN ${index}`)
        .join(" ");
      return `a.status_id IS NULL ASC, CASE a.status_id ${cases} ELSE 999 END ${dirSql}, a.id ASC`;
    }
  }
}

function loadAliasSet(db: Database, key: string): Set<string> {
  const raw = getMeta(db, key);
  if (raw === null) return new Set();
  try {
    return new Set(z.array(z.string()).parse(JSON.parse(raw)));
  } catch {
    return new Set();
  }
}

/** The state list saved with the last successful sync, never read from disk. */
export function queryApplicationsStates(db: Database): ApplicationsStatesResponse {
  return withReadSnapshot(db, () => {
    const states = loadStoredStates(db) ?? [];
    return applicationsStatesResponseSchema.parse({
      ok: true,
      states: states.map((s) => ({ id: s.id, label: s.label, terminal: s.terminal })),
    });
  });
}

/**
 * Checks the status filter syntax and names before any database access, using
 * the state list saved with the index. Returns false when the filter is invalid.
 */
export function isValidStatusQuery(db: Database, rawStatus: string | undefined): boolean {
  if (rawStatus === undefined) return true;
  try {
    parseStatusFilter(rawStatus, loadStoredStates(db) ?? []);
    return true;
  } catch (error) {
    if (error instanceof InvalidQueryError) return false;
    throw error;
  }
}

export function queryApplicationsList(
  db: Database,
  options: {
    rawQuery: Record<string, string>;
    now?: () => Date;
  },
): ApplicationsListResponse {
  return withReadSnapshot(db, () => {
    const parsed = applicationsListQuerySchema.safeParse(options.rawQuery);
    if (!parsed.success) {
      throw new InvalidQueryError("Invalid query parameters.");
    }
    const query = parsed.data;
    // Use the state list saved with the index, so a broken states.yml on disk
    // cannot turn a preserved index into a 500.
    const states = loadStoredStates(db) ?? [];
    const labelById = new Map(states.map((s) => [s.id, s.label]));
    const terminalIds = new Set(states.filter((s) => s.terminal).map((s) => s.id));
    const statusFilter = parseStatusFilter(query.status, states);

    // Portfolio-wide summary counts (unfiltered).
    const statusRows = z
      .array(statusCountRowSchema)
      .parse(
        db
          .prepare("SELECT status_id, COUNT(*) AS count FROM main.applications GROUP BY status_id")
          .all(),
      );
    const byStatus: Record<string, number> = {};
    let total = 0;
    let active = 0;
    let interviewing = 0;
    let offers = 0;
    for (const row of statusRows) {
      const key = row.status_id ?? "other";
      byStatus[key] = row.count;
      total += row.count;
      if (row.status_id !== null && !terminalIds.has(row.status_id)) {
        active += row.count;
      }
      if (row.status_id === "interview") interviewing += row.count;
      if (row.status_id === "offer") offers += row.count;
    }

    const syncedAt = getMeta(db, META_SYNCED_AT);
    const issues = Number.parseInt(getMeta(db, META_ISSUE_COUNT) ?? "0", 10) || 0;
    const trackerFound = getMeta(db, META_TRACKER_FOUND) === "1";

    const stateList = states.map((s) => ({ id: s.id, label: s.label, terminal: s.terminal }));

    // Build WHERE clause.
    const joins: string[] = [];
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    const trimmedQ = query.q?.trim() ?? "";
    if (trimmedQ.length > 0) {
      const fts = toFtsQuery(trimmedQ);
      if (fts === null) {
        return applicationsListResponseSchema.parse({
          ok: true,
          trackerFound,
          syncedAt,
          issues,
          total,
          matched: 0,
          summary: { total, byStatus, active, interviewing, offers },
          states: stateList,
          items: [],
        });
      }
      joins.push(
        "JOIN main.search_docs AS sd ON sd.doc_type = ? AND sd.doc_id = a.search_doc_id",
        "JOIN main.search_index AS si ON si.rowid = sd.id",
      );
      params.push(APPLICATION_DOC_TYPE);
      conditions.push("si.search_index MATCH ?");
      params.push(fts);
    }

    if (statusFilter !== null) {
      const statusParts: string[] = [];
      if (statusFilter.ids.length > 0) {
        const placeholders = statusFilter.ids.map(() => "?").join(", ");
        statusParts.push(`a.status_id IN (${placeholders})`);
        params.push(...statusFilter.ids);
      }
      if (statusFilter.includeOther) {
        statusParts.push("a.status_id IS NULL");
      }
      conditions.push(`(${statusParts.join(" OR ")})`);
    }

    if (query.age !== "all") {
      const days = query.age === "7d" ? 7 : 30;
      const cutoff = cutoffIsoDate(options.now ? options.now() : new Date(), days);
      conditions.push("a.applied_date IS NOT NULL AND a.applied_date >= ?");
      params.push(cutoff);
    }

    const fromSql = `FROM main.applications AS a ${joins.join(" ")}`;
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const matched = countRowSchema.parse(
      db.prepare(`SELECT COUNT(*) AS count ${fromSql} ${whereSql}`).get(...params),
    ).count;

    const orderBy = buildOrderBy(query.sort, query.dir, states);
    const rows = z.array(listRowSchema).parse(
      db
        // Only the columns the list returns; report bodies are not loaded.
        .prepare(
          `SELECT ${LIST_COLUMNS} ${fromSql} ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
        )
        .all(...params, query.limit, query.offset),
    );

    return applicationsListResponseSchema.parse({
      ok: true,
      trackerFound,
      syncedAt,
      issues,
      total,
      matched,
      summary: { total, byStatus, active, interviewing, offers },
      states: stateList,
      items: rows.map((row) => mapListItem(row, labelById)),
    });
  });
}

export function queryApplicationDetail(
  db: Database,
  options: {
    rawQuery: Record<string, string>;
    writable?: boolean;
  },
): ApplicationDetailResponse | null {
  return withReadSnapshot(db, () => {
    const parsed = applicationDetailQuerySchema.safeParse(options.rawQuery);
    if (!parsed.success) {
      throw new InvalidQueryError("Invalid application id.");
    }
    const { id } = parsed.data;
    let rawRow = db.prepare("SELECT * FROM main.applications WHERE id = ?").get(id);
    if (rawRow === undefined && id.includes("~")) {
      // An old duplicate link "num~hash" still finds its row after that row
      // became the only one with its number and went back to the plain id.
      const byAlias = db.prepare("SELECT * FROM main.applications WHERE alias = ?").all(id);
      if (byAlias.length === 1) rawRow = byAlias[0];
    }
    if (rawRow === undefined) return null;
    const row = appRowSchema.parse(rawRow);
    const states = loadStoredStates(db) ?? [];
    const labelById = new Map(states.map((s) => [s.id, s.label]));

    const base = mapListItem(row, labelById);
    const reportNumbers = z
      .array(z.number().int().positive())
      .parse(JSON.parse(row.report_numbers));

    let report: z.infer<typeof applicationReportSchema> | null = null;
    if (reportNumbers.length > 0 || row.report_file !== null) {
      // Report text comes from the synced snapshot, never from disk.
      const text = row.report_file !== null ? row.report_text : null;
      report = {
        numbers: reportNumbers,
        available: text !== null,
        text,
      };
    }

    const duplicate = row.duplicate_num === 1;
    const eventRows = duplicate
      ? []
      : z
          .array(eventRowSchema)
          .parse(
            db
              .prepare(
                "SELECT date, from_state, to_state, source, note FROM main.status_events WHERE num = ? ORDER BY line_no ASC",
              )
              .all(row.num),
          );

    return applicationDetailResponseSchema.parse({
      ok: true,
      item: {
        ...base,
        rowKey: row.alias,
        revision: computeRowRevision(row.alias, row.status_raw, row.notes),
        notes: row.notes,
        url: safeHttpUrl(row.url),
        report,
        historyAmbiguous: duplicate,
        canEditStatus:
          options.writable !== false &&
          !duplicate &&
          !loadAliasSet(db, META_AMBIGUOUS_ALIASES).has(row.alias) &&
          !loadAliasSet(db, META_NO_STATUS_ALIASES).has(row.alias),
        canEditNotes:
          options.writable !== false &&
          !loadAliasSet(db, META_AMBIGUOUS_ALIASES).has(row.alias) &&
          !loadAliasSet(db, META_NO_NOTES_ALIASES).has(row.alias),
        history: eventRows.map((event) => ({
          date: event.date,
          from: event.from_state,
          to: event.to_state,
          source: event.source,
          note: event.note,
        })),
      },
    });
  });
}
