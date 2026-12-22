import { randomUUID } from "node:crypto";
import type { Database } from "../db/database.ts";
import {
  LEAD_KINDS,
  LEAD_LANES,
  LEAD_STATUSES,
  parseRegionTerms,
  type JobLeadRecord,
  type JobLeadsPayload,
  type LeadCreateInput,
  type LeadDeleteInput,
  type LeadKind,
  type LeadLane,
  type LeadRegionConfig,
  type LeadRegionConfigInput,
  type LeadStatus,
  type LeadTriageInput,
  type LeadUpdateInput,
} from "./schema.ts";

export class LeadStoreError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "LeadStoreError";
    this.status = status;
    this.code = code;
  }
}

interface RawLeadRow {
  id: string;
  version: number;
  kind: string;
  company: string;
  role: string;
  location: string;
  region: string;
  source: string;
  url: string | null;
  status: string;
  lane: string;
  remote_ok: number;
  unread: number;
  inmail: number;
  sender_name: string;
  message_preview: string;
  posted_date: string | null;
  notes: string;
  created_at: string;
  updated_at: string;
}

interface RawSettingRow {
  key: string;
  value: string;
  updated_at: string;
}

const VALID_KINDS = new Set<string>(LEAD_KINDS);
const VALID_STATUSES = new Set<string>(LEAD_STATUSES);
const VALID_LANES = new Set<string>(LEAD_LANES);

const KEY_REGION_LABEL = "onsite_region_label";
const KEY_REGION_TERMS = "onsite_region_terms";
const KEY_REGION_VERSION = "onsite_region_version";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Work mode words. An uppercase two-letter code right after one of these, and followed by a
 * lowercase word, reads as the English word "or" (for example "Remote OR hybrid"), not a state.
 */
const MODE_WORD_BEFORE_RE =
  /(?:^|[^A-Za-z])(?:remote|hybrid|onsite|on-site|office|in-person|in office|fully|flexible|either|from home|wfh)\s+$/i;
const MODE_WORD_BEFORE_COMMA_RE =
  /(?:^|[^A-Za-z])(?:remote|hybrid|onsite|on-site|office|in-person|in office|fully|flexible|either|from home|wfh)\s*,\s*$/i;
const MODE_WORD_AFTER_RE =
  /^\s+(?:remote|hybrid|onsite|on-site|office|in-person|in office|fully|flexible|either|wfh)(?![A-Za-z])/i;

/**
 * Finds an uppercase two-letter state code in a location part.
 * The code must be bounded by the start, whitespace, or , ( / - on the left and by the end,
 * whitespace, or , ) . ! - / on the right. A code that follows a work mode word (or starts the
 * part, or a work mode word followed by a comma) and is followed by a lowercase word is skipped,
 * so "Remote OR hybrid" and "Remote, OR hybrid" do not match OR. After a comma, the code is only
 * skipped when a work mode word also follows it, so "Sweet Home, OR area" still matches OR. The
 * code is only read as "or" when a work mode word follows it, so "WA residents only" matches WA.
 * @param {string} part
 * @param {string} upper
 * @returns {boolean}
 */
function upperStateCodeMatches(part: string, upper: string): boolean {
  const re = new RegExp(`(?:^|[\\s,(/\\-])${escapeRegExp(upper)}(?=$|[\\s,).!\\-/])`, "g");
  let match = re.exec(part);
  while (match !== null) {
    const start = match.index + match[0].length - upper.length;
    const before = part.slice(0, start);
    const after = part.slice(start + upper.length);
    const spacedBefore = start === 0 || /\s$/.test(before);
    const conjunction =
      spacedBefore &&
      MODE_WORD_AFTER_RE.test(after) &&
      ((start === 0 && upper === "OR") ||
        (start !== 0 &&
          (MODE_WORD_BEFORE_RE.test(before) || MODE_WORD_BEFORE_COMMA_RE.test(before))));
    if (!conjunction) return true;
    match = re.exec(part);
  }
  return false;
}

/**
 * Matches a lead's location or region field against configured region terms.
 * Empty term list matches every lead. Two-letter state/region codes require
 * either uppercase word boundaries or a preceding comma so ordinary words like
 * "or" / "in" do not trigger false positives.
 */
export function matchesRegionTerms(
  location: string,
  region: string,
  parsedTerms: readonly string[],
): boolean {
  if (parsedTerms.length === 0) return true;
  const locationParts = location
    .split(/[;·|]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const regionParts = region
    .split(/[;·|,]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (locationParts.length === 0 && regionParts.length === 0) return false;

  for (const term of parsedTerms) {
    const escaped = escapeRegExp(term);
    const wordRe = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i");
    // Explicit region tag field is dedicated to region labels, so match case-insensitively.
    if (regionParts.some((part) => wordRe.test(part))) {
      return true;
    }
    if (/^[a-z]{2}$/i.test(term)) {
      const upper = term.toUpperCase();
      // After a comma, allow lowercase two-letter code only when it ends the segment or is followed by punctuation/digits (not words like "Remote, or hybrid").
      const afterCommaRe = new RegExp(`,\\s*${escaped}(?:$|\\s*(?:[0-9]{5}|[,).!\\-/]|$))`, "i");
      if (
        locationParts.some((part) => upperStateCodeMatches(part, upper) || afterCommaRe.test(part))
      ) {
        return true;
      }
      continue;
    }
    if (locationParts.some((part) => wordRe.test(part))) {
      return true;
    }
  }
  return false;
}

function toLeadRecord(row: RawLeadRow): JobLeadRecord {
  const kind: LeadKind = VALID_KINDS.has(row.kind) ? (row.kind as LeadKind) : "posting";
  const status: LeadStatus = VALID_STATUSES.has(row.status) ? (row.status as LeadStatus) : "new";
  const lane: LeadLane = VALID_LANES.has(row.lane) ? (row.lane as LeadLane) : "unsorted";
  return {
    id: row.id,
    version: Number(row.version),
    kind,
    company: row.company,
    role: row.role,
    location: row.location,
    region: row.region,
    source: row.source,
    url: row.url ?? null,
    status,
    lane,
    remoteOk: Number(row.remote_ok) === 1,
    unread: Number(row.unread) === 1,
    inmail: Number(row.inmail) === 1,
    senderName: row.sender_name,
    messagePreview: row.message_preview,
    postedDate: row.posted_date ?? null,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getLeadById(db: Database, id: string): JobLeadRecord | null {
  const row = db
    .prepare(
      `SELECT id, version, kind, company, role, location, region, source, url, status, lane,
              remote_ok, unread, inmail, sender_name, message_preview, posted_date, notes,
              created_at, updated_at
       FROM main.job_leads
       WHERE id = ?`,
    )
    .get(id) as RawLeadRow | undefined;
  return row ? toLeadRecord(row) : null;
}

export function getRegionConfig(db: Database): LeadRegionConfig {
  const rows = db
    .prepare(
      `SELECT key, value, updated_at
       FROM main.job_leads_settings
       WHERE key IN (?, ?, ?)`,
    )
    .all(KEY_REGION_LABEL, KEY_REGION_TERMS, KEY_REGION_VERSION) as unknown as RawSettingRow[];
  let version = 0;
  let label = "";
  let terms = "";
  let updatedAt: string | null = null;
  for (const row of rows) {
    if (row.key === KEY_REGION_VERSION) {
      const parsed = Number.parseInt(row.value, 10);
      if (Number.isInteger(parsed) && parsed >= 0) version = parsed;
    }
    if (row.key === KEY_REGION_LABEL) label = row.value;
    if (row.key === KEY_REGION_TERMS) terms = row.value;
    if (updatedAt === null || row.updated_at > updatedAt) updatedAt = row.updated_at;
  }
  return {
    version,
    label,
    terms,
    parsedTerms: parseRegionTerms(terms),
    updatedAt,
  };
}

export function updateRegionConfig(
  db: Database,
  input: LeadRegionConfigInput,
  options: { now?: () => Date } = {},
): LeadRegionConfig {
  const timestamp = (options.now ? options.now() : new Date()).toISOString();
  const upsert = db.prepare(
    `INSERT INTO main.job_leads_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = getRegionConfig(db);
    if (current.version !== input.expectedVersion) {
      throw new LeadStoreError(
        409,
        "version_conflict",
        "Region settings changed in another tab. Refresh and try again.",
      );
    }
    const nextVersion = current.version + 1;
    upsert.run(KEY_REGION_LABEL, input.label, timestamp);
    upsert.run(KEY_REGION_TERMS, input.terms, timestamp);
    upsert.run(KEY_REGION_VERSION, String(nextVersion), timestamp);
    db.exec("COMMIT");
    return {
      version: nextVersion,
      label: input.label,
      terms: input.terms,
      parsedTerms: parseRegionTerms(input.terms),
      updatedAt: timestamp,
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback fault when nothing was open.
    }
    throw error;
  }
}

export function listLeads(db: Database, options: { now?: () => Date } = {}): JobLeadsPayload {
  const now = options.now ? options.now() : new Date();
  const rows = db
    .prepare(
      `SELECT id, version, kind, company, role, location, region, source, url, status, lane,
              remote_ok, unread, inmail, sender_name, message_preview, posted_date, notes,
              created_at, updated_at
       FROM main.job_leads
       ORDER BY COALESCE(posted_date, substr(created_at, 1, 10)) DESC, updated_at DESC, id ASC`,
    )
    .all() as unknown as RawLeadRow[];

  const leads = rows.map(toLeadRecord);
  const regionConfig = getRegionConfig(db);

  let totalActiveCount = 0;
  let postingsCount = 0;
  let messagesCount = 0;
  let unreadMessagesCount = 0;
  let onsiteTotalCount = 0;
  let onsiteMatchingCount = 0;
  let savedCount = 0;
  let reviewingCount = 0;

  for (const lead of leads) {
    if (lead.status === "dismissed") continue;
    totalActiveCount += 1;
    if (lead.status === "saved") savedCount += 1;
    if (lead.status === "reviewing") reviewingCount += 1;
    if (lead.kind === "posting") {
      postingsCount += 1;
    } else if (lead.kind === "linkedin_message") {
      messagesCount += 1;
      if (lead.unread) unreadMessagesCount += 1;
    } else if (lead.kind === "onsite") {
      onsiteTotalCount += 1;
      if (matchesRegionTerms(lead.location, lead.region, regionConfig.parsedTerms)) {
        onsiteMatchingCount += 1;
      }
    }
  }

  return {
    leads,
    summary: {
      totalActiveCount,
      postingsCount,
      messagesCount,
      unreadMessagesCount,
      onsiteTotalCount,
      onsiteMatchingCount,
      savedCount,
      reviewingCount,
    },
    regionConfig,
    generatedAt: now.toISOString(),
  };
}

export function createLead(
  db: Database,
  input: LeadCreateInput,
  options: { now?: () => Date; id?: string } = {},
): JobLeadRecord {
  const id = options.id ?? randomUUID();
  const timestamp = (options.now ? options.now() : new Date()).toISOString();
  const unread = input.kind === "linkedin_message" ? (input.unread ? 1 : 0) : 0;
  const inmail = input.kind === "linkedin_message" ? (input.inmail ? 1 : 0) : 0;
  const senderName = input.kind === "linkedin_message" ? input.senderName : "";
  const messagePreview = input.kind === "linkedin_message" ? input.messagePreview : "";
  const remoteOk = input.kind === "onsite" ? 0 : input.remoteOk ? 1 : 0;

  db.prepare(
    `INSERT INTO main.job_leads (
       id, version, kind, company, role, location, region, source, url, status, lane,
       remote_ok, unread, inmail, sender_name, message_preview, posted_date, notes,
       created_at, updated_at
     ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.kind,
    input.company,
    input.role,
    input.location,
    input.region,
    input.source,
    input.url,
    input.status,
    input.lane,
    remoteOk,
    unread,
    inmail,
    senderName,
    messagePreview,
    input.postedDate,
    input.notes,
    timestamp,
    timestamp,
  );

  const created = getLeadById(db, id);
  if (!created) {
    throw new LeadStoreError(500, "create_failed", "Lead was saved but could not be read back.");
  }
  return created;
}

export function updateLead(
  db: Database,
  input: LeadUpdateInput,
  options: { now?: () => Date } = {},
): JobLeadRecord {
  const timestamp = (options.now ? options.now() : new Date()).toISOString();
  const unread = input.kind === "linkedin_message" ? (input.unread ? 1 : 0) : 0;
  const inmail = input.kind === "linkedin_message" ? (input.inmail ? 1 : 0) : 0;
  const senderName = input.kind === "linkedin_message" ? input.senderName : "";
  const messagePreview = input.kind === "linkedin_message" ? input.messagePreview : "";
  const remoteOk = input.kind === "onsite" ? 0 : input.remoteOk ? 1 : 0;

  const result = db
    .prepare(
      `UPDATE main.job_leads
       SET version = version + 1,
           kind = ?,
           company = ?,
           role = ?,
           location = ?,
           region = ?,
           source = ?,
           url = ?,
           status = ?,
           lane = ?,
           remote_ok = ?,
           unread = ?,
           inmail = ?,
           sender_name = ?,
           message_preview = ?,
           posted_date = ?,
           notes = ?,
           updated_at = ?
       WHERE id = ? AND version = ?`,
    )
    .run(
      input.kind,
      input.company,
      input.role,
      input.location,
      input.region,
      input.source,
      input.url,
      input.status,
      input.lane,
      remoteOk,
      unread,
      inmail,
      senderName,
      messagePreview,
      input.postedDate,
      input.notes,
      timestamp,
      input.id,
      input.expectedVersion,
    );

  if (Number(result.changes) === 0) {
    const existing = getLeadById(db, input.id);
    if (!existing) {
      throw new LeadStoreError(404, "not_found", "Lead no longer exists.");
    }
    throw new LeadStoreError(
      409,
      "version_conflict",
      "This lead changed in another tab. Refresh and try again.",
    );
  }

  const updated = getLeadById(db, input.id);
  if (!updated) {
    throw new LeadStoreError(500, "update_failed", "Lead was updated but could not be read back.");
  }
  return updated;
}

export function triageLead(
  db: Database,
  input: LeadTriageInput,
  options: { now?: () => Date } = {},
): JobLeadRecord {
  const timestamp = (options.now ? options.now() : new Date()).toISOString();
  const existing = getLeadById(db, input.id);
  if (!existing) {
    throw new LeadStoreError(404, "not_found", "Lead no longer exists.");
  }
  if (existing.version !== input.expectedVersion) {
    throw new LeadStoreError(
      409,
      "version_conflict",
      "This lead changed in another tab. Refresh and try again.",
    );
  }

  const nextStatus = input.status ?? existing.status;
  const nextLane = input.lane ?? existing.lane;
  const nextUnread =
    existing.kind === "linkedin_message" ? ((input.unread ?? existing.unread) ? 1 : 0) : 0;

  const result = db
    .prepare(
      `UPDATE main.job_leads
       SET version = version + 1,
           status = ?,
           lane = ?,
           unread = ?,
           updated_at = ?
       WHERE id = ? AND version = ?`,
    )
    .run(nextStatus, nextLane, nextUnread, timestamp, input.id, input.expectedVersion);

  if (Number(result.changes) === 0) {
    throw new LeadStoreError(
      409,
      "version_conflict",
      "This lead changed in another tab. Refresh and try again.",
    );
  }

  const updated = getLeadById(db, input.id);
  if (!updated) {
    throw new LeadStoreError(500, "update_failed", "Lead was updated but could not be read back.");
  }
  return updated;
}

export function deleteLead(db: Database, input: LeadDeleteInput): { deletedId: string } {
  const result = db
    .prepare("DELETE FROM main.job_leads WHERE id = ? AND version = ?")
    .run(input.id, input.expectedVersion);

  if (Number(result.changes) === 0) {
    const existing = getLeadById(db, input.id);
    if (!existing) {
      throw new LeadStoreError(404, "not_found", "Lead no longer exists.");
    }
    throw new LeadStoreError(
      409,
      "version_conflict",
      "This lead changed in another tab. Refresh and try again.",
    );
  }
  return { deletedId: input.id };
}
