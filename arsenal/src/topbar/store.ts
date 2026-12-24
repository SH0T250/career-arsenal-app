import type { Database } from "../db/database.ts";
import { toFtsQuery } from "../db/search.ts";
import { APPLICATION_DOC_TYPE, loadStoredStates } from "../applications/sync.ts";
import { listInterviews } from "../interviews/store.ts";
import { getReadyPayload } from "../ready/store.ts";
import { readLatestScanTimestamp } from "../scans/store.ts";
import { readTargetingRules } from "../targeting/rules.ts";
import {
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

const EXCLUDED_PROFILE_RE = /^stack(?:ing|ability)?(?:[-_\s].*)?$/i;
const DEFAULT_SEARCH_LIMIT = 8;

function isExcludedProfile(id: string, label: string): boolean {
  return EXCLUDED_PROFILE_RE.test(id.trim()) || EXCLUDED_PROFILE_RE.test(label.trim());
}

function escapeLikePattern(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function resolveLastScanTimestamp(dataRoot: string): string | null {
  try {
    return readLatestScanTimestamp(dataRoot);
  } catch {
    return null;
  }
}

async function resolveTopbarProfiles(dataRoot: string | undefined): Promise<TopbarProfile[]> {
  const byId = new Map<string, TopbarProfile>();
  for (const item of DEFAULT_TOPBAR_PROFILES) {
    byId.set(item.id, { ...item });
  }
  if (dataRoot) {
    try {
      const rules = await readTargetingRules(dataRoot);
      for (const rule of rules.profiles) {
        const id = rule.id.trim().toLowerCase();
        const label = rule.label.trim();
        if (!id || !label || id === "all") continue;
        if (isExcludedProfile(id, label)) continue;
        const existing = byId.get(id);
        byId.set(id, {
          id: id.slice(0, 32),
          label: label.slice(0, 40),
          description: (rule.description.trim() || existing?.description || "").slice(0, 240),
        });
      }
    } catch {
      // Fall back to default profiles when config/search-profiles.yml is missing or unreadable.
    }
  }
  return [...byId.values()];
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
}

interface InterviewSearchRow {
  id: string;
  company: string;
  role: string;
  round: string;
  interview_date: string;
}

const LEAD_STATUS_LABELS: Record<string, string> = {
  new: "New",
  reviewing: "Reviewing",
  saved: "Saved",
  applied: "Applied",
  dismissed: "Dismissed",
};

export function searchWorkspace(
  db: Database,
  rawQuery: string,
  limit = DEFAULT_SEARCH_LIMIT,
): SearchResponse {
  const query = rawQuery.trim();
  const cappedLimit = Math.max(1, Math.min(20, Math.trunc(limit)));
  if (!query) {
    return searchResponseSchema.parse({
      ok: true,
      query: "",
      total: 0,
      items: [],
    });
  }

  const items: SearchResultItem[] = [];
  const fts = toFtsQuery(query);
  const likePattern = `%${escapeLikePattern(query)}%`;

  // 1. Applications via SQLite FTS5 (roles, companies, notes, locations, reports).
  let appTotal = 0;
  if (fts) {
    try {
      const states = loadStoredStates(db) ?? [];
      const stateLabels = new Map(states.map((s) => [s.id, s.label]));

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
      appTotal = countRow?.cnt ?? 0;

      const appRows = db
        .prepare(
          `SELECT a.id, a.company, a.role, a.status_id, a.status_raw, a.score_text
             FROM applications a
             JOIN search_docs sd
               ON sd.doc_type = ? AND sd.doc_id = a.search_doc_id
             JOIN main.search_index
               ON main.search_index.rowid = sd.id
            WHERE search_index MATCH ?
            ORDER BY bm25(search_index, 0, 0, 4, 1), a.num DESC
            LIMIT ?`,
        )
        .all(APPLICATION_DOC_TYPE, fts, cappedLimit) as unknown as AppSearchRow[];

      for (const row of appRows) {
        const status =
          (row.status_id ? stateLabels.get(row.status_id) : null) ?? (row.status_raw || "Tracked");
        const metaParts = [status];
        if (row.score_text) metaParts.push(row.score_text);
        items.push({
          kind: "application",
          id: row.id,
          title: row.company || "Untitled company",
          subtitle: row.role || "Role",
          meta: metaParts.join(" | "),
          href: `#applications/${encodeURIComponent(row.id)}`,
        });
      }
    } catch {
      appTotal = 0;
    }
  }

  // 2. Interviews (company, role, round, location, notes).
  let ivTotal: number;
  try {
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
    ivTotal = ivCount?.cnt ?? 0;

    const remaining = cappedLimit - items.length;
    if (remaining > 0 && ivTotal > 0) {
      const ivRows = db
        .prepare(
          `SELECT id, company, role, round, interview_date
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
          remaining,
        ) as unknown as InterviewSearchRow[];

      for (const row of ivRows) {
        items.push({
          kind: "interview",
          id: row.id,
          title: row.company || "Interview",
          subtitle: row.role || row.round || "Scheduled round",
          meta: row.interview_date,
          href: "#interviews",
        });
      }
    }
  } catch {
    ivTotal = 0;
  }

  // 3. Job Leads (company, role, location, notes).
  let leadTotal: number;
  try {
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
    leadTotal = leadCount?.cnt ?? 0;

    const remaining = cappedLimit - items.length;
    if (remaining > 0 && leadTotal > 0) {
      const leadRows = db
        .prepare(
          `SELECT id, company, role, location, status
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
          remaining,
        ) as unknown as LeadSearchRow[];

      for (const row of leadRows) {
        const statusLabel = LEAD_STATUS_LABELS[row.status] ?? row.status;
        items.push({
          kind: "lead",
          id: row.id,
          title: row.company || "Job Lead",
          subtitle: row.role || "Posting",
          meta: row.location ? `${row.location} | ${statusLabel}` : statusLabel,
          href: "#leads",
        });
      }
    }
  } catch {
    leadTotal = 0;
  }

  return searchResponseSchema.parse({
    ok: true,
    query,
    total: appTotal + ivTotal + leadTotal,
    items,
  });
}
