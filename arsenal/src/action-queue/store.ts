import { randomUUID } from "node:crypto";
import type { Database } from "../db/database.ts";
import {
  MAIL_SWEEP_MAX_HOURS,
  MAX_ACTION_QUEUE_DONE_ITEMS,
  MAX_ACTION_QUEUE_OPEN_ITEMS,
  normalizeAutoRule,
  sanitizeActionLink,
  type ActionQueueAutoRule,
  type ActionQueueCheckInput,
  type ActionQueueCreateInput,
  type ActionQueueDeleteInput,
  type ActionQueueDoneItem,
  type ActionQueueListResponse,
  type ActionQueueOpenItem,
  type ActionQueueUpdateInput,
} from "./schema.ts";

const HOUR_MS = 3_600_000;
const MAIL_SWEEP_MAX_MS = MAIL_SWEEP_MAX_HOURS * HOUR_MS;
const CLOSED_STATUSES = new Set(["done", "dismissed", "closed"]);
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export class ActionQueueStoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ActionQueueStoreError";
    this.status = status;
    this.code = code;
  }
}

interface RawActionQueueRow {
  id: string;
  version: number;
  title: string;
  detail: string;
  added_date: string;
  by_label: string;
  link: string;
  auto_rule: string;
  status: string;
  prev_status: string;
  done_at: string | null;
  checked_by: string;
  created_at: string;
  updated_at: string;
}

function cap(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function isoDay(value: unknown): string {
  const s = String(value ?? "");
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : "";
}

function formatUtcIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Parses a stored mail sweep timestamp into epoch milliseconds.
 * Full ISO timestamps are parsed directly; date-only YYYY-MM-DD values
 * are anchored at 00:00:00Z so they never silently extend past 72 hours.
 */
function parseMailScanTimestamp(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  if (ISO_DATE_ONLY_RE.test(trimmed)) {
    return Date.parse(`${trimmed}T00:00:00Z`);
  }
  return Date.parse(trimmed);
}

/**
 * Evaluates read-time auto-close rules for a single open item.
 * For "mail-sweep": hides the item only while 0 <= (now - scannedAt) <= 72 hours.
 * Future timestamps (age < 0) or invalid/missing timestamps never hide the reminder.
 */
function evaluateAutoRule(
  autoRule: ActionQueueAutoRule,
  detail: string,
  ctx: { now: number; mailScannedAtRaw: string },
): { visible: boolean; detail: string } {
  if (autoRule === "mail-sweep") {
    const at = parseMailScanTimestamp(ctx.mailScannedAtRaw);
    const scanDay = isoDay(ctx.mailScannedAtRaw);
    if (Number.isFinite(at)) {
      const ageMs = ctx.now - at;
      if (ageMs >= 0 && ageMs <= MAIL_SWEEP_MAX_MS) {
        return { visible: false, detail };
      }
      if (scanDay && ageMs > MAIL_SWEEP_MAX_MS) {
        return { visible: true, detail: cap(`${detail} Last run ${scanDay}.`, 400) };
      }
    }
    return { visible: true, detail };
  }
  return { visible: true, detail };
}

function readLatestMailScanRaw(db: Database): string {
  try {
    const row = db.prepare("SELECT scanned_at FROM email_sweep_meta WHERE id = 1").get() as
      { scanned_at?: string | null } | undefined;
    return typeof row?.scanned_at === "string" ? row.scanned_at.trim() : "";
  } catch {
    return "";
  }
}

function selectRowById(db: Database, id: string): RawActionQueueRow | undefined {
  return db
    .prepare(
      `SELECT id, version, title, detail, added_date, by_label, link, auto_rule,
              status, prev_status, done_at, checked_by, created_at, updated_at
       FROM action_queue_items
       WHERE id = ?`,
    )
    .get(id) as RawActionQueueRow | undefined;
}

export function listActionQueue(
  db: Database,
  options: { now?: () => Date } = {},
): ActionQueueListResponse {
  const nowDate = options.now ? options.now() : new Date();
  const mailScannedAtRaw = readLatestMailScanRaw(db);
  const mailScannedAt = isoDay(mailScannedAtRaw);
  const rows = db
    .prepare(
      `SELECT id, version, title, detail, added_date, by_label, link, auto_rule,
              status, prev_status, done_at, checked_by, created_at, updated_at
       FROM action_queue_items
       ORDER BY created_at ASC, id ASC`,
    )
    .all() as unknown as RawActionQueueRow[];

  const items: ActionQueueOpenItem[] = [];
  const done: ActionQueueDoneItem[] = [];
  let totalOpen = 0;
  let autoHidden = 0;
  let latestUpdated = "";

  for (const row of rows) {
    const updatedDay = isoDay(row.updated_at);
    if (updatedDay > latestUpdated) latestUpdated = updatedDay;

    if (CLOSED_STATUSES.has(row.status.toLowerCase())) {
      if (row.checked_by === "dashboard") {
        done.push({
          id: row.id,
          version: row.version,
          title: row.title,
          doneAt: cap(row.done_at, 30),
        });
      }
      continue;
    }

    const autoRule = normalizeAutoRule(row.auto_rule);
    const evaluated = evaluateAutoRule(autoRule, row.detail, {
      now: nowDate.getTime(),
      mailScannedAtRaw,
    });
    if (!evaluated.visible) {
      autoHidden += 1;
      continue;
    }

    totalOpen += 1;
    if (items.length < MAX_ACTION_QUEUE_OPEN_ITEMS) {
      items.push({
        id: row.id,
        version: row.version,
        title: row.title,
        detail: evaluated.detail,
        added: isoDay(row.added_date),
        by: row.by_label,
        link: sanitizeActionLink(row.link),
        autoRule,
      });
    }
  }

  done.sort((a, b) => b.doneAt.localeCompare(a.doneAt) || b.id.localeCompare(a.id));
  const cappedDone = done.slice(0, MAX_ACTION_QUEUE_DONE_ITEMS);

  return {
    ok: true,
    updated: latestUpdated,
    mailScannedAt,
    items,
    done: cappedDone,
    counts: {
      open: items.length,
      totalOpen,
      done: cappedDone.length,
      autoHidden,
      capped: totalOpen > items.length,
    },
  };
}

export function createActionQueueItem(
  db: Database,
  input: ActionQueueCreateInput,
  options: { now?: () => Date } = {},
): ActionQueueOpenItem {
  const nowDate = options.now ? options.now() : new Date();
  const nowIso = nowDate.toISOString();
  const addedDate = input.addedDate || formatUtcIsoDate(nowDate);
  const id = randomUUID();
  const link = sanitizeActionLink(input.link);

  db.prepare(
    `INSERT INTO action_queue_items (
      id, version, title, detail, added_date, by_label, link, auto_rule,
      status, prev_status, done_at, checked_by, created_at, updated_at
    ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, 'open', '', NULL, '', ?, ?)`,
  ).run(id, input.title, input.detail, addedDate, input.by, link, input.autoRule, nowIso, nowIso);

  return {
    id,
    version: 1,
    title: input.title,
    detail: input.detail,
    added: addedDate,
    by: input.by,
    link,
    autoRule: input.autoRule,
  };
}

export function updateActionQueueItem(
  db: Database,
  input: ActionQueueUpdateInput,
  options: { now?: () => Date } = {},
): ActionQueueOpenItem {
  const existing = selectRowById(db, input.id);
  if (!existing) {
    throw new ActionQueueStoreError(404, "not_found", "Action queue item not found.");
  }
  if (existing.version !== input.version) {
    throw new ActionQueueStoreError(
      409,
      "version_conflict",
      "That item changed in another window. Refresh and try again.",
    );
  }
  const nowDate = options.now ? options.now() : new Date();
  const nowIso = nowDate.toISOString();
  const nextTitle = input.title ?? existing.title;
  const nextDetail = input.detail ?? existing.detail;
  const nextAddedDate =
    input.addedDate !== undefined ? input.addedDate || existing.added_date : existing.added_date;
  const nextBy = input.by ?? existing.by_label;
  const nextLink =
    input.link !== undefined ? sanitizeActionLink(input.link) : sanitizeActionLink(existing.link);
  const nextAutoRule =
    input.autoRule !== undefined ? input.autoRule : normalizeAutoRule(existing.auto_rule);
  const nextVersion = existing.version + 1;

  const result = db
    .prepare(
      `UPDATE action_queue_items
       SET version = ?, title = ?, detail = ?, added_date = ?, by_label = ?,
           link = ?, auto_rule = ?, updated_at = ?
       WHERE id = ? AND version = ?`,
    )
    .run(
      nextVersion,
      nextTitle,
      nextDetail,
      nextAddedDate,
      nextBy,
      nextLink,
      nextAutoRule,
      nowIso,
      input.id,
      input.version,
    );

  if (result.changes !== 1) {
    throw new ActionQueueStoreError(
      409,
      "version_conflict",
      "That item changed in another window. Refresh and try again.",
    );
  }

  return {
    id: input.id,
    version: nextVersion,
    title: nextTitle,
    detail: nextDetail,
    added: nextAddedDate,
    by: nextBy,
    link: nextLink,
    autoRule: nextAutoRule,
  };
}

export interface ActionQueueCheckResult {
  id: string;
  version: number;
  done: boolean;
  label: string;
}

/**
 * Checks off or restores an Action Queue item. Never deletes the row.
 * Requires the caller's optimistic version. Restore is only allowed for items
 * checked off from the dashboard.
 */
export function setActionQueueItemDone(
  db: Database,
  input: ActionQueueCheckInput,
  options: { now?: () => Date } = {},
): ActionQueueCheckResult {
  const existing = selectRowById(db, input.id);
  if (!existing) {
    throw new ActionQueueStoreError(
      404,
      "not_found",
      "That item is not on the list any more. Reload and try again.",
    );
  }
  if (existing.version !== input.version) {
    throw new ActionQueueStoreError(
      409,
      "version_conflict",
      "That item changed in another window. Refresh and try again.",
    );
  }

  const nowDate = options.now ? options.now() : new Date();
  const nowIso = nowDate.toISOString();
  const nextVersion = existing.version + 1;

  if (input.done) {
    if (CLOSED_STATUSES.has(existing.status.toLowerCase()) && existing.checked_by !== "dashboard") {
      throw new ActionQueueStoreError(
        409,
        "already_closed",
        "That item was already closed externally.",
      );
    }
    const alreadyDoneByDashboard =
      existing.status.toLowerCase() === "done" && existing.checked_by === "dashboard";
    const prevStatus = CLOSED_STATUSES.has(existing.status.toLowerCase())
      ? existing.prev_status || "open"
      : existing.status || "open";
    const doneAt = alreadyDoneByDashboard && existing.done_at ? existing.done_at : nowIso;
    const result = db
      .prepare(
        `UPDATE action_queue_items
         SET version = ?, status = 'done', prev_status = ?, done_at = ?,
             checked_by = 'dashboard', updated_at = ?
         WHERE id = ? AND version = ?`,
      )
      .run(nextVersion, prevStatus, doneAt, nowIso, existing.id, input.version);
    if (result.changes !== 1) {
      throw new ActionQueueStoreError(
        409,
        "version_conflict",
        "That item changed in another window. Refresh and try again.",
      );
    }
    return {
      id: existing.id,
      version: nextVersion,
      done: true,
      label: `Checked off: ${cap(existing.title, 80)}`,
    };
  }

  if (existing.checked_by !== "dashboard") {
    throw new ActionQueueStoreError(
      409,
      "cannot_restore",
      "That item was closed externally, not checked off here.",
    );
  }

  const restoredStatus =
    existing.prev_status && existing.prev_status !== "done" ? existing.prev_status : "open";
  const result = db
    .prepare(
      `UPDATE action_queue_items
       SET version = ?, status = ?, prev_status = '', done_at = NULL,
           checked_by = '', updated_at = ?
       WHERE id = ? AND version = ?`,
    )
    .run(nextVersion, restoredStatus, nowIso, existing.id, input.version);

  if (result.changes !== 1) {
    throw new ActionQueueStoreError(
      409,
      "version_conflict",
      "That item changed in another window. Refresh and try again.",
    );
  }

  return {
    id: existing.id,
    version: nextVersion,
    done: false,
    label: `Restored: ${cap(existing.title, 80)}`,
  };
}

export function deleteActionQueueItem(db: Database, input: ActionQueueDeleteInput): { id: string } {
  const existing = selectRowById(db, input.id);
  if (!existing) {
    throw new ActionQueueStoreError(404, "not_found", "Action queue item not found.");
  }
  if (existing.version !== input.version) {
    throw new ActionQueueStoreError(
      409,
      "version_conflict",
      "That item changed in another window. Refresh and try again.",
    );
  }
  const result = db
    .prepare("DELETE FROM action_queue_items WHERE id = ? AND version = ?")
    .run(input.id, input.version);
  if (result.changes !== 1) {
    throw new ActionQueueStoreError(
      409,
      "version_conflict",
      "That item changed in another window. Refresh and try again.",
    );
  }
  return { id: input.id };
}
