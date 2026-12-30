import { createHash } from "node:crypto";
import type { Database } from "../db/database.ts";
import { toFtsQuery } from "../db/search.ts";
import { APPLICATION_DOC_TYPE, loadStoredStates } from "../applications/sync.ts";
import { listInterviews } from "../interviews/store.ts";
import { getReadyPayload } from "../ready/store.ts";
import { readLatestScanTimestamp } from "../scans/store.ts";
import { readTargetingRules } from "../targeting/rules.ts";
import type { ProfileRule } from "../targeting/schema.ts";
import {
  DEFAULT_PROFILE_ID,
  DEFAULT_TOPBAR_PROFILES,
  searchResponseSchema,
  topbarResponseSchema,
  type SearchResponse,
  type SearchResultItem,
  type TopbarProfile,
  type TopbarResponse,
} from "./schema.ts";

export interface TopbarSummaryOptions {
  db?: Database | undefined;
  dataRoot?: string | undefined;
  now?: (() => Date) | undefined;
}

export interface SearchWorkspaceOptions {
  profile?: string | undefined;
  limit?: number | undefined;
  dataRoot?: string | undefined;
}

const DEFAULT_SEARCH_LIMIT = 8;

function escapeLikePattern(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/**
 * Adds a prefix wildcard to the last FTS5 token so partial words (e.g., "North")
 * match full words ("Northwind") consistently with LIKE searches.
 */
function toPrefixFtsQuery(raw: string): string | null {
  const base = toFtsQuery(raw);
  if (!base) return null;
  const parts = base.split(" ");
  const last = parts[parts.length - 1];
  if (!last) return base;
  parts[parts.length - 1] = `${last}*`;
  return parts.join(" ");
}

function resolveLastScanTimestamp(dataRoot: string): string | null {
  try {
    return readLatestScanTimestamp(dataRoot);
  } catch {
    return null;
  }
}

async function loadProfileRules(dataRoot: string | undefined): Promise<ProfileRule[]> {
  if (!dataRoot) return [];
  try {
    const rules = await readTargetingRules(dataRoot);
    return rules.profiles;
  } catch {
    return [];
  }
}

const PROFILE_ID_MAX = 32;

/**
 * Maps each configured search profile to the id the top bar and search use.
 * Ids are limited to 32 characters, so a longer id is shortened to its first 32
 * characters without a trailing space. An id that fits in 32 characters keeps
 * itself. When a shortened id would be shared by two longer profiles, match an
 * id that fits, or be "all", each such longer profile gets a short hash of its
 * full id instead, so every profile keeps its own filter. The result is keyed
 * by the public id, in configuration order.
 */
export function publicProfileIds(rules: readonly ProfileRule[]): Map<string, ProfileRule> {
  const byFullId = new Map<string, ProfileRule>();
  for (const rule of rules) {
    const full = rule.id.trim().toLowerCase();
    if (!full || !rule.label.trim() || full === DEFAULT_PROFILE_ID) continue;
    byFullId.set(full, rule);
  }
  const cut = (text: string, max: number): string => {
    let part = text.slice(0, max);
    const last = part.charCodeAt(part.length - 1);
    // Do not split a surrogate pair, which would leave an unpaired surrogate.
    if (last >= 0xd800 && last <= 0xdbff) part = part.slice(0, -1);
    return part;
  };
  const shortOf = (full: string): string => cut(full, PROFILE_ID_MAX).trimEnd();
  // An id that fits in 32 characters is its own public id and is reserved first, so
  // adding a longer id that starts with it never changes it.
  const exact = new Set<string>();
  for (const full of byFullId.keys()) {
    if (full.length <= PROFILE_ID_MAX) exact.add(full);
  }
  const counts = new Map<string, number>();
  for (const full of byFullId.keys()) {
    if (full.length <= PROFILE_ID_MAX) continue;
    const short = shortOf(full);
    counts.set(short, (counts.get(short) ?? 0) + 1);
  }
  const assigned = new Map<string, string>();
  const taken = new Set<string>([DEFAULT_PROFILE_ID, ...exact]);
  for (const full of byFullId.keys()) {
    if (full.length <= PROFILE_ID_MAX) {
      assigned.set(full, full);
      continue;
    }
    const short = shortOf(full);
    if (counts.get(short) === 1 && !exact.has(short) && short !== DEFAULT_PROFILE_ID) {
      assigned.set(full, short);
      taken.add(short);
    }
  }
  for (const full of byFullId.keys()) {
    if (assigned.has(full)) continue;
    let id: string;
    for (let salt = 0; ; salt += 1) {
      const hash = createHash("sha256")
        .update(salt + ":" + full)
        .digest("hex")
        .slice(0, 8);
      const prefix = cut(shortOf(full), PROFILE_ID_MAX - hash.length - 1).trimEnd();
      id = prefix + "~" + hash;
      if (!taken.has(id) && !exact.has(id)) break;
    }
    assigned.set(full, id);
    taken.add(id);
  }
  const out = new Map<string, ProfileRule>();
  for (const [full, rule] of byFullId) {
    const id = assigned.get(full);
    if (id !== undefined) out.set(id, rule);
  }
  return out;
}

export async function resolveTopbarProfiles(
  dataRoot: string | undefined,
): Promise<TopbarProfile[]> {
  const byId = new Map<string, TopbarProfile>();
  for (const item of DEFAULT_TOPBAR_PROFILES) {
    byId.set(item.id, { ...item });
  }
  const rules = await loadProfileRules(dataRoot);
  for (const [id, rule] of publicProfileIds(rules)) {
    const label = rule.label.trim();
    const description = rule.description.trim();
    const existing = byId.get(id);
    byId.set(id, {
      id,
      label: label.slice(0, 40),
      description: (description || existing?.description || "").slice(0, 240),
    });
  }
  return [...byId.values()];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesKeywordRule(haystack: string, rawKeyword: string): boolean {
  const trimmed = rawKeyword.trim();
  if (!trimmed) return false;
  const isWord = /^word:/i.test(trimmed);
  const isStem = /^stem:/i.test(trimmed);
  const clean = trimmed
    .replace(/^(?:word|stem):/i, "")
    .trim()
    .toLowerCase();
  if (!clean) return false;
  const wholeWord = isWord || (!isStem && clean.length <= 3 && /^[a-z0-9]+$/i.test(clean));
  if (wholeWord) {
    return new RegExp(`(?<![a-z0-9])${escapeRegExp(clean)}(?![a-z0-9])`, "i").test(haystack);
  }
  return haystack.includes(clean);
}

function matchesProfile(
  profileId: string,
  rulesById: Map<string, ProfileRule>,
  fields: { company: string; role: string; notes: string },
): boolean {
  if (profileId === DEFAULT_PROFILE_ID) return true;
  const hayRole = fields.role.toLowerCase();
  const hayCompany = fields.company.toLowerCase();

  const rule = rulesById.get(profileId);
  if (rule) {
    for (const ex of rule.title_exclude) {
      if (matchesKeywordRule(hayRole, ex)) return false;
    }
    const includeRole = rule.title_keywords.map((k) => k.trim()).filter(Boolean);
    const includeCompany = rule.company_keywords.map((k) => k.trim()).filter(Boolean);
    if (includeRole.length > 0 || includeCompany.length > 0) {
      const roleHit = includeRole.some((k) => matchesKeywordRule(hayRole, k));
      const companyHit = includeCompany.some((k) => matchesKeywordRule(hayCompany, k));
      return roleHit || companyHit;
    }
  }

  return true;
}

export async function buildTopbarSummary(
  options: TopbarSummaryOptions = {},
): Promise<TopbarResponse> {
  const now = options.now ? options.now() : new Date();
  let readyCount = 0;
  let upcomingInterviewsCount = 0;
  let nextInterview: TopbarResponse["nextInterview"] = null;

  if (options.db && options.db.isOpen) {
    try {
      const readyOpts = options.dataRoot
        ? { dataRoot: options.dataRoot, now: () => now }
        : { now: () => now };
      const ready = getReadyPayload(options.db, readyOpts);
      readyCount = Math.max(0, ready.counts.pending);
    } catch {
      readyCount = 0;
    }

    try {
      const interviews = listInterviews(options.db, { now: () => now });
      upcomingInterviewsCount = Math.max(0, interviews.summary.upcomingCount);
      if (interviews.summary.nextInterview) {
        const next = interviews.summary.nextInterview;
        nextInterview = {
          id: next.id,
          company: next.company,
          role: next.role,
          date: next.interviewDate,
          time: next.interviewTime,
        };
      }
    } catch {
      upcomingInterviewsCount = 0;
      nextInterview = null;
    }
  }

  const lastScanAt = options.dataRoot ? resolveLastScanTimestamp(options.dataRoot) : null;
  const profiles = await resolveTopbarProfiles(options.dataRoot);

  return topbarResponseSchema.parse({
    ok: true,
    readyCount,
    upcomingInterviewsCount,
    nextInterview,
    lastScanAt,
    profiles,
  });
}

interface AppSearchRow {
  id: string;
  company: string;
  role: string;
  notes: string;
  status_id: string | null;
  status_raw: string;
  score_text: string;
}

interface LeadSearchRow {
  id: string;
  company: string;
  role: string;
  location: string;
  status: string;
  notes: string;
}

interface InterviewSearchRow {
  id: string;
  company: string;
  role: string;
  round: string;
  interview_date: string;
  notes: string;
}

const LEAD_STATUS_LABELS: Record<string, string> = {
  new: "New",
  reviewing: "Reviewing",
  saved: "Saved",
  applied: "Applied",
  dismissed: "Dismissed",
};

function isMissingTableError(error: unknown): boolean {
  return error instanceof Error && /no such table/i.test(error.message);
}

/**
 * Combines buckets fairly so no single category crowds out the others when limit is small.
 */
function mergeBalancedBuckets(
  buckets: readonly (readonly SearchResultItem[])[],
  limit: number,
): SearchResultItem[] {
  const nonEmpty = buckets.filter((b) => b.length > 0);
  if (nonEmpty.length === 0) return [];
  const chosen: SearchResultItem[] = [];
  let index = 0;
  while (chosen.length < limit) {
    let added = false;
    for (const bucket of nonEmpty) {
      const item = bucket[index];
      if (item) {
        chosen.push(item);
        added = true;
        if (chosen.length >= limit) break;
      }
    }
    if (!added) break;
    index += 1;
  }
  return chosen;
}

export class UnknownSearchProfileError extends Error {
  constructor() {
    super("Search profile is not one of the configured profiles.");
    this.name = "UnknownSearchProfileError";
  }
}

export async function searchWorkspace(
  db: Database,
  rawQuery: string,
  options: SearchWorkspaceOptions = {},
): Promise<SearchResponse> {
  const query = rawQuery.trim();
  const cappedLimit = Math.max(1, Math.min(20, Math.trunc(options.limit ?? DEFAULT_SEARCH_LIMIT)));
  const rawProfile = (options.profile ?? DEFAULT_PROFILE_ID).trim().toLowerCase();
  const profile = !rawProfile ? DEFAULT_PROFILE_ID : rawProfile;

  const rules = await loadProfileRules(options.dataRoot);
  const rulesById = publicProfileIds(rules);
  if (profile !== DEFAULT_PROFILE_ID && !rulesById.has(profile)) {
    throw new UnknownSearchProfileError();
  }

  if (!query) {
    return searchResponseSchema.parse({
      ok: true,
      query: "",
      profile,
      total: 0,
      items: [],
    });
  }

  const fts = toPrefixFtsQuery(query);
  const likePattern = `%${escapeLikePattern(query)}%`;
  // SQLite treats LIMIT -1 as unlimited so profile filtering sees every match before limiting.
  const fetchCap = profile === DEFAULT_PROFILE_ID ? cappedLimit : -1;

  // 1. Applications via SQLite FTS5 (prefix-matched roles, companies, notes, locations, reports).
  const appItems: SearchResultItem[] = [];
  let appTotal = 0;
  if (fts) {
    try {
      const states = loadStoredStates(db) ?? [];
      const stateLabels = new Map(states.map((s) => [s.id, s.label]));

      const appRows = db
        .prepare(
          `SELECT a.id, a.company, a.role, a.notes, a.status_id, a.status_raw, a.score_text
             FROM applications a
             JOIN search_docs sd
               ON sd.doc_type = ? AND sd.doc_id = a.search_doc_id
             JOIN main.search_index
               ON main.search_index.rowid = sd.id
            WHERE search_index MATCH ?
            ORDER BY bm25(search_index, 0, 0, 4, 1), a.num DESC
            LIMIT ?`,
        )
        .all(APPLICATION_DOC_TYPE, fts, fetchCap) as unknown as AppSearchRow[];

      const filteredApps = appRows.filter((row) =>
        matchesProfile(profile, rulesById, {
          company: row.company,
          role: row.role,
          notes: row.notes,
        }),
      );

      if (profile === DEFAULT_PROFILE_ID) {
        const countRow = db
          .prepare(
            `SELECT COUNT(*) AS cnt
               FROM applications a
               JOIN search_docs sd
                 ON sd.doc_type = ? AND sd.doc_id = a.search_doc_id
               JOIN main.search_index
                 ON main.search_index.rowid = sd.id
              WHERE search_index MATCH ?`,
          )
          .get(APPLICATION_DOC_TYPE, fts) as { cnt: number } | undefined;
        appTotal = countRow?.cnt ?? filteredApps.length;
      } else {
        appTotal = filteredApps.length;
      }

      for (const row of filteredApps) {
        const status =
          (row.status_id ? stateLabels.get(row.status_id) : null) ?? (row.status_raw || "Tracked");
        const metaParts = [status];
        if (row.score_text) metaParts.push(row.score_text);
        appItems.push({
          kind: "application",
          id: row.id,
          title: row.company || "Untitled company",
          subtitle: row.role || "Role",
          meta: metaParts.join(" | "),
          href: `#applications/${encodeURIComponent(row.id)}`,
        });
      }
    } catch (error) {
      if (!isMissingTableError(error)) throw error;
    }
  }

  // 2. Interviews (company, role, round, location, notes).
  const ivItems: SearchResultItem[] = [];
  let ivTotal = 0;
  try {
    const ivRows = db
      .prepare(
        `SELECT id, company, role, round, interview_date, notes
           FROM interviews
          WHERE company LIKE ? ESCAPE '\\'
             OR role LIKE ? ESCAPE '\\'
             OR round LIKE ? ESCAPE '\\'
             OR location LIKE ? ESCAPE '\\'
             OR notes LIKE ? ESCAPE '\\'
          ORDER BY interview_date DESC, id ASC
          LIMIT ?`,
      )
      .all(
        likePattern,
        likePattern,
        likePattern,
        likePattern,
        likePattern,
        fetchCap,
      ) as unknown as InterviewSearchRow[];

    const filteredIv = ivRows.filter((row) =>
      matchesProfile(profile, rulesById, {
        company: row.company,
        role: `${row.role} ${row.round}`,
        notes: row.notes,
      }),
    );

    if (profile === DEFAULT_PROFILE_ID) {
      const ivCount = db
        .prepare(
          `SELECT COUNT(*) AS cnt
             FROM interviews
            WHERE company LIKE ? ESCAPE '\\'
               OR role LIKE ? ESCAPE '\\'
               OR round LIKE ? ESCAPE '\\'
               OR location LIKE ? ESCAPE '\\'
               OR notes LIKE ? ESCAPE '\\'`,
        )
        .get(likePattern, likePattern, likePattern, likePattern, likePattern) as
        { cnt: number } | undefined;
      ivTotal = ivCount?.cnt ?? filteredIv.length;
    } else {
      ivTotal = filteredIv.length;
    }

    for (const row of filteredIv) {
      ivItems.push({
        kind: "interview",
        id: row.id,
        title: row.company || "Interview",
        subtitle: row.role || row.round || "Scheduled round",
        meta: row.interview_date,
        href: "#interviews",
      });
    }
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
  }

  // 3. Job Leads (company, role, location, notes).
  const leadItems: SearchResultItem[] = [];
  let leadTotal = 0;
  try {
    const leadRows = db
      .prepare(
        `SELECT id, company, role, location, status, notes
           FROM job_leads
          WHERE company LIKE ? ESCAPE '\\'
             OR role LIKE ? ESCAPE '\\'
             OR location LIKE ? ESCAPE '\\'
             OR notes LIKE ? ESCAPE '\\'
          ORDER BY updated_at DESC, id ASC
          LIMIT ?`,
      )
      .all(
        likePattern,
        likePattern,
        likePattern,
        likePattern,
        fetchCap,
      ) as unknown as LeadSearchRow[];

    const filteredLeads = leadRows.filter((row) =>
      matchesProfile(profile, rulesById, {
        company: row.company,
        role: row.role,
        notes: row.notes,
      }),
    );

    if (profile === DEFAULT_PROFILE_ID) {
      const leadCount = db
        .prepare(
          `SELECT COUNT(*) AS cnt
             FROM job_leads
            WHERE company LIKE ? ESCAPE '\\'
               OR role LIKE ? ESCAPE '\\'
               OR location LIKE ? ESCAPE '\\'
               OR notes LIKE ? ESCAPE '\\'`,
        )
        .get(likePattern, likePattern, likePattern, likePattern) as { cnt: number } | undefined;
      leadTotal = leadCount?.cnt ?? filteredLeads.length;
    } else {
      leadTotal = filteredLeads.length;
    }

    for (const row of filteredLeads) {
      const statusLabel = LEAD_STATUS_LABELS[row.status] ?? row.status;
      leadItems.push({
        kind: "lead",
        id: row.id,
        title: row.company || "Job Lead",
        subtitle: row.role || "Posting",
        meta: row.location ? `${row.location} | ${statusLabel}` : statusLabel,
        href: "#leads",
      });
    }
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
  }

  const items = mergeBalancedBuckets([appItems, ivItems, leadItems], cappedLimit);

  return searchResponseSchema.parse({
    ok: true,
    query,
    profile,
    total: appTotal + ivTotal + leadTotal,
    items,
  });
}
