import { z } from "zod";
import type { Database } from "../db/database.ts";
import { removeDocument, upsertDocument } from "../db/search.ts";
import {
  canonicalStateSchema,
  isValidIsoDate,
  resolveLedgerState,
  type CanonicalState,
} from "./engine.ts";
import { readApplicationsWorkspace, TIE_BREAKER_ID_RE, type ParsedStatusEvent } from "./readers.ts";

export const APPLICATION_DOC_TYPE = "application";

export const META_FINGERPRINT = "applications_fingerprint";
export const META_SYNCED_AT = "applications_synced_at";
export const META_ISSUE_COUNT = "applications_issue_count";
export const META_TRACKER_FOUND = "applications_tracker_found";
export const META_STATES = "applications_states";
export const META_GENERATION = "applications_generation";
export const META_NO_STATUS_ALIASES = "applications_no_status_aliases";
export const META_NO_NOTES_ALIASES = "applications_no_notes_aliases";
export const META_AMBIGUOUS_ALIASES = "applications_ambiguous_aliases";
export const META_LEDGER_SOURCE = "applications_ledger_source";

export interface SyncApplicationsResult {
  synced: boolean;
  skipped: boolean;
  rowCount: number;
  eventCount: number;
  issueCount: number;
  syncedAt: string | null;
  error?: "read_failed";
  /** True when status-log.tsv had a transient read error (tracker still synced; caller should retry). */
  ledgerReadFailed?: boolean;
  /** System error code such as EACCES, never a path or message. */
  errorCode?: string;
}

const metaRowSchema = z.object({ value: z.string() });
const docIdRowSchema = z.object({ doc_id: z.string() });
const countRowSchema = z.object({ count: z.number() });
const previousReportSchema = z.object({
  num: z.number(),
  report_target: z.string().nullable(),
  report_file: z.string().nullable(),
  report_text: z.string().nullable(),
});
const storedEventSchema = z.object({
  num: z.number(),
  date: z.string(),
  from_state: z.string().nullable(),
  to_state: z.string(),
  source: z.string(),
  note: z.string(),
  line_no: z.number(),
});

function rollback(db: Database): void {
  if (db.isTransaction) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Keep the original error.
    }
  }
}

export function getMeta(db: Database, key: string): string | null {
  const row = db.prepare("SELECT value FROM main.meta WHERE key = ?").get(key);
  if (row === undefined) return null;
  return metaRowSchema.parse(row).value;
}

function setMeta(db: Database, key: string, value: string): void {
  db.prepare(
    `INSERT INTO main.meta (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

const storedStatesSchema = z.array(canonicalStateSchema).min(1);

/** The state list saved with the last successful sync, or null before any sync. */
export function loadStoredStates(db: Database): CanonicalState[] | null {
  const raw = getMeta(db, META_STATES);
  if (raw === null) return null;
  try {
    return storedStatesSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

function systemCode(error: unknown): string | undefined {
  try {
    const code = Reflect.get(Object(error), "code");
    return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

export interface AppliedDateResult {
  appliedDate: string | null;
  appliedDateApprox: boolean;
}

/**
 * Replays one tracker number's ledger lines in file order like
 * engine/funnel-velocity.mjs replayObservations (retractions pop the latest,
 * corrections replace the latest same-state line), then sorts the survivors by
 * date with a stable sort like foldObservations, and returns the latest move
 * into Applied.
 */
export function resolveAppliedDate(
  rowDate: string,
  rowEvents: readonly ParsedStatusEvent[],
): AppliedDateResult {
  const surviving: ParsedStatusEvent[] = [];
  for (const event of rowEvents) {
    if (event.toState === "-") {
      surviving.pop();
      continue;
    }
    if (event.source === "correction") {
      let replaced = false;
      for (let i = surviving.length - 1; i >= 0; i -= 1) {
        if (surviving[i]?.toState === event.toState) {
          surviving[i] = event;
          replaced = true;
          break;
        }
      }
      if (!replaced) surviving.push(event);
      continue;
    }
    surviving.push(event);
  }

  const byDate = surviving
    .map((event, index) => ({ event, index }))
    .sort((a, b) =>
      a.event.date < b.event.date ? -1 : a.event.date > b.event.date ? 1 : a.index - b.index,
    )
    .map((entry) => entry.event);

  for (let i = byDate.length - 1; i >= 0; i -= 1) {
    const candidate = byDate[i];
    if (candidate && candidate.toId === "applied") {
      return { appliedDate: candidate.date, appliedDateApprox: false };
    }
  }

  if (isValidIsoDate(rowDate)) {
    return { appliedDate: rowDate.trim(), appliedDateApprox: true };
  }
  return { appliedDate: null, appliedDateApprox: true };
}

const MAX_SEARCH_BODY = 5_000_000;
const MAX_SEARCH_FIELD = 1_000_000;

/** Cuts text to maxLength UTF-16 units without leaving half of a character. */
function capSearchText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let end = maxLength;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function normalizeTarget(target: string | null): string {
  return (target ?? "").trim().replace(/^(?:\.\.\/)+/, "");
}

function stripNul(text: string): string {
  return text.includes("\u0000") ? text.replaceAll("\u0000", "") : text;
}

function currentCounts(db: Database): { rows: number; events: number } {
  return {
    rows: countRowSchema.parse(db.prepare("SELECT COUNT(*) AS count FROM main.applications").get())
      .count,
    events: countRowSchema.parse(
      db.prepare("SELECT COUNT(*) AS count FROM main.status_events").get(),
    ).count,
  };
}

/**
 * Syncs data/applications.md, status-log.tsv, and linked reports into SQLite.
 * Skips all writes when the content fingerprint matches the stored one.
 * On read errors, preserves the last good index without wiping SQLite.
 */
export function syncApplications(
  db: Database,
  options: {
    dataRoot: string;
    engineDir: string;
    env?: NodeJS.ProcessEnv;
    now?: () => Date;
  },
): SyncApplicationsResult {
  // Hold the write lock while reading the files, so two processes can never
  // publish snapshots out of order: a later reader always reads after an
  // earlier publisher committed, and sees the newer files.
  db.exec("BEGIN IMMEDIATE;");
  try {
    return syncLocked(db, options);
  } catch (error) {
    rollback(db);
    throw error;
  }
}

/** Runs while the write lock is held. The caller rolls back on any error. */
function syncLocked(
  db: Database,
  options: {
    dataRoot: string;
    engineDir: string;
    env?: NodeJS.ProcessEnv;
    now?: () => Date;
  },
): SyncApplicationsResult {
  let snapshot;
  try {
    snapshot = readApplicationsWorkspace({
      dataRoot: options.dataRoot,
      engineDir: options.engineDir,
      ...(options.env ? { env: options.env } : {}),
    });
  } catch (error) {
    rollback(db);
    const counts = currentCounts(db);
    const code = systemCode(error);
    return {
      synced: false,
      skipped: false,
      rowCount: counts.rows,
      eventCount: counts.events,
      issueCount: Number.parseInt(getMeta(db, META_ISSUE_COUNT) ?? "0", 10) || 0,
      syncedAt: getMeta(db, META_SYNCED_AT),
      error: "read_failed",
      ...(code ? { errorCode: code } : {}),
    };
  }

  const storedFingerprint = getMeta(db, META_FINGERPRINT);
  if (storedFingerprint === snapshot.fingerprint) {
    const storedEventCount = snapshot.ledgerReadFailed
      ? currentCounts(db).events
      : snapshot.events.length;
    db.exec("COMMIT;");
    return {
      synced: false,
      skipped: true,
      rowCount: snapshot.rows.length,
      eventCount: storedEventCount,
      issueCount: snapshot.issueCount,
      syncedAt: getMeta(db, META_SYNCED_AT),
      ...(snapshot.ledgerTransientError ? { ledgerReadFailed: true } : {}),
    };
  }

  // Reuse cached ledger events during a ledger read failure only when they came
  // from the same ledger file. After switching trackers, an unreadable ledger
  // must not attach the previous tracker's history to the new applications.
  const storedLedgerSource = getMeta(db, META_LEDGER_SOURCE);
  const reuseStoredEvents =
    snapshot.ledgerReadFailed &&
    storedLedgerSource !== null &&
    snapshot.ledgerSource !== null &&
    storedLedgerSource === snapshot.ledgerSource;
  const eventsForSync: ParsedStatusEvent[] = reuseStoredEvents
    ? z
        .array(storedEventSchema)
        .parse(
          db
            .prepare(
              "SELECT num, date, from_state, to_state, source, note, line_no FROM main.status_events ORDER BY id ASC",
            )
            .all(),
        )
        .map((row) => ({
          num: row.num,
          date: row.date,
          fromState: row.from_state,
          fromId:
            row.from_state === null
              ? null
              : (resolveLedgerState(row.from_state, snapshot.states)?.id ?? null),
          toState: row.to_state,
          toId:
            row.to_state === "-"
              ? null
              : (resolveLedgerState(row.to_state, snapshot.states)?.id ?? null),
          source: row.source,
          note: row.note,
          lineNo: row.line_no,
        }))
    : snapshot.events;

  const eventsByNum = new Map<number, ParsedStatusEvent[]>();
  for (const event of eventsForSync) {
    const list = eventsByNum.get(event.num);
    if (list) list.push(event);
    else eventsByNum.set(event.num, [event]);
  }

  const syncedAt = (options.now ? options.now() : new Date()).toISOString();

  try {
    // Keep the stored report copy for a row whose report could not be read now.
    // Keyed by tracker number plus the report link target, so a changed link
    // label or an id change (duplicate becoming unique) still finds the copy.
    const previous = new Map<string, { file: string | null; text: string | null }>();
    for (const raw of db
      .prepare(
        "SELECT num, report_target, report_file, report_text FROM main.applications WHERE report_file IS NOT NULL",
      )
      .all()) {
      const prev = previousReportSchema.parse(raw);
      previous.set(prev.num + "\u0000" + normalizeTarget(prev.report_target), {
        file: prev.report_file,
        text: prev.report_text,
      });
    }

    const existingDocIds = z
      .array(docIdRowSchema)
      .parse(
        db
          .prepare("SELECT doc_id FROM main.search_docs WHERE doc_type = ?")
          .all(APPLICATION_DOC_TYPE),
      )
      .map((row) => row.doc_id);

    db.exec("DELETE FROM main.applications;");
    if (!snapshot.ledgerReadFailed || !reuseStoredEvents) {
      db.exec("DELETE FROM main.status_events;");
    }

    const insertApp = db.prepare(`
      INSERT INTO main.applications (
        id, alias, num, line_no, date, company, via, role, location, url,
        score_text, score, status_raw, status_id, pdf_ready, report_numbers,
        report_file, report_link, report_target, report_text, notes, applied_date, applied_date_approx,
        duplicate_num, search_doc_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertEvent = db.prepare(`
      INSERT INTO main.status_events (
        id, num, date, from_state, to_state, source, note, line_no
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const nextDocIds = new Set<string>();

    for (const row of snapshot.rows) {
      const docId = row.key;
      nextDocIds.add(docId);

      let reportFile = row.reportFile;
      let reportText = row.reportText;
      if (row.reportReadFailed) {
        const prev =
          row.reportTarget === null
            ? undefined
            : previous.get(row.num + "\u0000" + normalizeTarget(row.reportTarget));
        if (prev) {
          reportFile = prev.file;
          reportText = prev.text;
        }
      }

      const { appliedDate, appliedDateApprox } = row.duplicateNum
        ? {
            appliedDate: isValidIsoDate(row.date) ? row.date.trim() : null,
            appliedDateApprox: true,
          }
        : resolveAppliedDate(row.date, eventsByNum.get(row.num) ?? []);

      insertApp.run(
        row.key,
        row.alias,
        row.num,
        row.lineNo,
        row.date,
        row.company,
        row.via,
        row.role,
        row.location,
        row.url,
        row.scoreText,
        row.score,
        row.statusRaw,
        row.statusId,
        row.pdfReady ? 1 : 0,
        JSON.stringify(row.reportNumbers),
        reportFile,
        row.reportLink,
        row.reportTarget,
        reportText,
        row.notes,
        appliedDate,
        appliedDateApprox ? 1 : 0,
        row.duplicateNum ? 1 : 0,
        docId,
      );

      // Cap each field on its own, so one huge cell cannot crowd the others
      // out of search.
      const bodyParts = [
        capSearchText(row.notes, MAX_SEARCH_FIELD),
        row.via,
        row.location,
        row.statusRaw,
        row.statusLabel ?? "",
        capSearchText(reportText ?? "", MAX_SEARCH_FIELD),
      ].filter((part) => part.length > 0);
      // Keep the searchable copy within the search index limit, so one huge
      // cell cannot fail the write and roll back the whole sync.
      const body = capSearchText(stripNul(bodyParts.join("\n")), MAX_SEARCH_BODY);
      const title = stripNul(
        `${capSearchText(row.company, 500)} ${capSearchText(row.role, 499)}`,
      ).slice(0, 1000);

      upsertDocument(db, { docType: APPLICATION_DOC_TYPE, docId, title, body });
    }

    if (!snapshot.ledgerReadFailed) {
      for (let i = 0; i < snapshot.events.length; i += 1) {
        const event = snapshot.events[i]!;
        insertEvent.run(
          i + 1,
          event.num,
          event.date,
          event.fromState,
          event.toState,
          event.source,
          event.note,
          event.lineNo,
        );
      }
    }

    for (const staleId of existingDocIds) {
      if (!nextDocIds.has(staleId)) {
        removeDocument(db, APPLICATION_DOC_TYPE, staleId);
      }
    }

    setMeta(db, META_FINGERPRINT, snapshot.fingerprint);
    setMeta(
      db,
      META_GENERATION,
      String((Number.parseInt(getMeta(db, META_GENERATION) ?? "0", 10) || 0) + 1),
    );
    setMeta(db, META_SYNCED_AT, syncedAt);
    setMeta(db, META_ISSUE_COUNT, String(snapshot.issueCount));
    setMeta(db, META_TRACKER_FOUND, snapshot.trackerFound ? "1" : "0");
    if (snapshot.ledgerSource !== null && (!snapshot.ledgerReadFailed || !reuseStoredEvents)) {
      setMeta(db, META_LEDGER_SOURCE, snapshot.ledgerSource);
    }
    setMeta(
      db,
      META_NO_STATUS_ALIASES,
      JSON.stringify(snapshot.rows.filter((row) => !row.hasStatusColumn).map((row) => row.alias)),
    );
    setMeta(
      db,
      META_NO_NOTES_ALIASES,
      JSON.stringify(snapshot.rows.filter((row) => !row.hasNotesColumn).map((row) => row.alias)),
    );
    const baseAliasCounts = new Map<string, number>();
    for (const row of snapshot.rows) {
      const base = row.alias.split("~").slice(0, 2).join("~");
      baseAliasCounts.set(base, (baseAliasCounts.get(base) ?? 0) + 1);
    }
    const ambiguousAliases = snapshot.rows
      .filter((row) => {
        const base = row.alias.split("~").slice(0, 2).join("~");
        return (
          row.uneditableRow ||
          (baseAliasCounts.get(base) ?? 0) > 1 ||
          TIE_BREAKER_ID_RE.test(row.alias)
        );
      })
      .map((row) => row.alias);
    setMeta(db, META_AMBIGUOUS_ALIASES, JSON.stringify(ambiguousAliases));
    setMeta(
      db,
      META_STATES,
      JSON.stringify(
        snapshot.states.map((s) => ({
          id: s.id,
          label: s.label,
          aliases: s.aliases,
          description: s.description,
          terminal: s.terminal,
        })),
      ),
    );

    db.exec("COMMIT;");
  } catch (error) {
    rollback(db);
    throw error;
  }

  return {
    synced: true,
    skipped: false,
    rowCount: snapshot.rows.length,
    eventCount: eventsForSync.length,
    issueCount: snapshot.issueCount,
    syncedAt,
    ...(snapshot.ledgerTransientError ? { ledgerReadFailed: true } : {}),
  };
}
