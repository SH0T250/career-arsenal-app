import { z } from "zod";
import type { Database } from "../db/database.ts";
import { removeDocument, upsertDocument } from "../db/search.ts";
import { isValidIsoDate } from "./engine.ts";
import { readApplicationsWorkspace, type ParsedStatusEvent } from "./readers.ts";

export const APPLICATION_DOC_TYPE = "application";

export const META_FINGERPRINT = "applications_fingerprint";
export const META_SYNCED_AT = "applications_synced_at";
export const META_ISSUE_COUNT = "applications_issue_count";
export const META_TRACKER_FOUND = "applications_tracker_found";

export interface SyncApplicationsResult {
  synced: boolean;
  skipped: boolean;
  rowCount: number;
  eventCount: number;
  issueCount: number;
  syncedAt: string | null;
  error?: string;
}

const metaRowSchema = z.object({ value: z.string() });
const docIdRowSchema = z.object({ doc_id: z.string() });
const countRowSchema = z.object({ count: z.number() });

function getMeta(db: Database, key: string): string | null {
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

/**
 * Replays status_events for one tracker# following engine/funnel-velocity.mjs
 * foldObservations rules, then returns the last surviving move into Applied.
 */
export function resolveAppliedDate(
  rowDate: string,
  rowEvents: readonly ParsedStatusEvent[],
): { appliedDate: string | null; appliedDateApprox: boolean } {
  const surviving: ParsedStatusEvent[] = [];
  for (const event of rowEvents) {
    if (event.toState === "-") {
      surviving.pop();
      continue;
    }
    if (event.source === "correction") {
      let replaced = false;
      for (let i = surviving.length - 1; i >= 0; i -= 1) {
        if (surviving[i]?.toState.toLowerCase() === event.toState.toLowerCase()) {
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

  for (let i = surviving.length - 1; i >= 0; i -= 1) {
    const candidate = surviving[i];
    if (candidate && candidate.toState.toLowerCase() === "applied") {
      return { appliedDate: candidate.date, appliedDateApprox: false };
    }
  }

  if (isValidIsoDate(rowDate)) {
    return { appliedDate: rowDate.trim(), appliedDateApprox: true };
  }
  return { appliedDate: null, appliedDateApprox: true };
}

function stripNul(text: string): string {
  return text.includes("\0") ? text.replaceAll("\0", "") : text;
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
  } catch {
    const existingCount = countRowSchema.parse(
      db.prepare("SELECT COUNT(*) AS count FROM main.applications").get(),
    ).count;
    const existingEvents = countRowSchema.parse(
      db.prepare("SELECT COUNT(*) AS count FROM main.status_events").get(),
    ).count;
    const existingIssues = Number.parseInt(getMeta(db, META_ISSUE_COUNT) ?? "0", 10) || 0;
    return {
      synced: false,
      skipped: false,
      rowCount: existingCount,
      eventCount: existingEvents,
      issueCount: existingIssues,
      syncedAt: getMeta(db, META_SYNCED_AT),
      error: "read_failed",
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
        score_text, score, status_raw, status_id, pdf, report_numbers,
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

    for (let i = 0; i < snapshot.rows.length; i += 1) {
      const row = snapshot.rows[i]!;
      const id = i + 1;
      const docId = String(id);
      nextDocIds.add(docId);

      const { appliedDate, appliedDateApprox } = resolveAppliedDate(
        row.date,
        eventsByNum.get(row.num) ?? [],
      );

      insertApp.run(
        id,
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
        row.pdf,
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

      upsertDocument(db, {
        docType: APPLICATION_DOC_TYPE,
        docId,
        title,
        body,
      });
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
