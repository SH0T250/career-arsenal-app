import { z } from "zod";
import type { Database } from "../db/database.ts";
import { removeDocument, upsertDocument } from "../db/search.ts";
import { canonicalStateSchema, isValidIsoDate, type CanonicalState } from "./engine.ts";
import { readApplicationsWorkspace, type ParsedStatusEvent } from "./readers.ts";

export const APPLICATION_DOC_TYPE = "application";

export const META_FINGERPRINT = "applications_fingerprint";
export const META_SYNCED_AT = "applications_synced_at";
export const META_ISSUE_COUNT = "applications_issue_count";
export const META_TRACKER_FOUND = "applications_tracker_found";
export const META_STATES = "applications_states";

export interface SyncApplicationsResult {
  synced: boolean;
  skipped: boolean;
  rowCount: number;
  eventCount: number;
  issueCount: number;
  syncedAt: string | null;
  error?: "read_failed";
  /** System error code such as EACCES, never a path or message. */
  errorCode?: string;
}

const metaRowSchema = z.object({ value: z.string() });
const docIdRowSchema = z.object({ doc_id: z.string() });
const countRowSchema = z.object({ count: z.number() });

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
  let snapshot;
  try {
    snapshot = readApplicationsWorkspace({
      dataRoot: options.dataRoot,
      engineDir: options.engineDir,
      ...(options.env ? { env: options.env } : {}),
    });
  } catch (error) {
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
    return {
      synced: false,
      skipped: true,
      rowCount: snapshot.rows.length,
      eventCount: snapshot.events.length,
      issueCount: snapshot.issueCount,
      syncedAt: getMeta(db, META_SYNCED_AT),
    };
  }

  const eventsByNum = new Map<number, ParsedStatusEvent[]>();
  for (const event of snapshot.events) {
    const list = eventsByNum.get(event.num);
    if (list) list.push(event);
    else eventsByNum.set(event.num, [event]);
  }

  const syncedAt = (options.now ? options.now() : new Date()).toISOString();

  db.exec("BEGIN IMMEDIATE;");
  try {
    // Another server process may have published this same snapshot while we read.
    if (getMeta(db, META_FINGERPRINT) === snapshot.fingerprint) {
      db.exec("COMMIT;");
      return {
        synced: false,
        skipped: true,
        rowCount: snapshot.rows.length,
        eventCount: snapshot.events.length,
        issueCount: snapshot.issueCount,
        syncedAt: getMeta(db, META_SYNCED_AT),
      };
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
    db.exec("DELETE FROM main.status_events;");

    const insertApp = db.prepare(`
      INSERT INTO main.applications (
        id, num, line_no, date, company, via, role, location, url,
        score_text, score, status_raw, status_id, pdf_ready, report_numbers,
        report_file, notes, applied_date, applied_date_approx,
        duplicate_num, search_doc_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

      const { appliedDate, appliedDateApprox } = row.duplicateNum
        ? {
            appliedDate: isValidIsoDate(row.date) ? row.date.trim() : null,
            appliedDateApprox: true,
          }
        : resolveAppliedDate(row.date, eventsByNum.get(row.num) ?? []);

      insertApp.run(
        row.key,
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
        row.reportFile,
        row.notes,
        appliedDate,
        appliedDateApprox ? 1 : 0,
        row.duplicateNum ? 1 : 0,
        docId,
      );

      const title = stripNul(`${row.company} ${row.role}`).slice(0, 1000);
      const bodyParts = [
        row.notes,
        row.via,
        row.location,
        row.statusRaw,
        row.statusLabel ?? "",
        row.reportText ?? "",
      ].filter((part) => part.length > 0);
      const body = stripNul(bodyParts.join("\n"));

      upsertDocument(db, { docType: APPLICATION_DOC_TYPE, docId, title, body });
    }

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

    for (const staleId of existingDocIds) {
      if (!nextDocIds.has(staleId)) {
        removeDocument(db, APPLICATION_DOC_TYPE, staleId);
      }
    }

    setMeta(db, META_FINGERPRINT, snapshot.fingerprint);
    setMeta(db, META_SYNCED_AT, syncedAt);
    setMeta(db, META_ISSUE_COUNT, String(snapshot.issueCount));
    setMeta(db, META_TRACKER_FOUND, snapshot.trackerFound ? "1" : "0");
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
    if (db.isTransaction) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Keep the original error.
      }
    }
    throw error;
  }

  return {
    synced: true,
    skipped: false,
    rowCount: snapshot.rows.length,
    eventCount: snapshot.events.length,
    issueCount: snapshot.issueCount,
    syncedAt,
  };
}
