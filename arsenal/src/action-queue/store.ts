import { randomUUID } from "node:crypto";
import type { Database } from "../db/database.ts";
import {
  MAIL_SWEEP_MAX_DAYS,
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
  type RawActionQueueFile,
  type SourceHealthContext,
} from "./schema.ts";

const DAY_MS = 86_400_000;
const CLOSED_STATUSES = new Set(["done", "dismissed", "closed"]);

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

export interface ResolveActionQueueContext {
  now?: Date | number;
  mailScannedAt?: string;
  sourceHealth?: SourceHealthContext | null;
}

function nowMs(now: Date | number | undefined): number {
  if (typeof now === "number") return now;
  if (now instanceof Date) return now.getTime();
  return Date.now();
}

/**
 * Evaluates auto-close rules for a single open item.
 * Returns { visible: false } when the item closes itself, or { visible: true, detail }
 * with any auto-appended context (such as the last mail sweep date).
 */
function evaluateAutoRule(
  autoRule: ActionQueueAutoRule,
  detail: string,
  ctx: { now: number; mailScannedAt: string; sourceHealth: SourceHealthContext | null },
): { visible: boolean; detail: string } {
  if (autoRule === "mail-sweep") {
    const scanDay = isoDay(ctx.mailScannedAt);
    if (scanDay) {
      const at = Date.parse(`${scanDay}T23:59:59Z`);
      const age = (ctx.now - at) / DAY_MS;
      if (Number.isFinite(age) && age <= MAIL_SWEEP_MAX_DAYS) {
        return { visible: false, detail };
      }
      return { visible: true, detail: cap(`${detail} Last run ${scanDay}.`, 400) };
    }
    return { visible: true, detail };
  }
  if (autoRule === "source-health" && ctx.sourceHealth && ctx.sourceHealth.boards.length > 0) {
    const failing = ctx.sourceHealth.boards.filter(
      (b) => String(b.state).toLowerCase() === "failing",
    );
    if (failing.length === 0) {
      return { visible: false, detail };
    }
  }
  return { visible: true, detail };
}

/**
 * Pure resolver for an agent-written action-queue.json payload.
 * Mirrors the live Action Queue contract: caps open items at 20, completed items
 * checked off from the dashboard at 50 (most recent first), sanitizes links, and
 * applies auto-close rules.
 */
export function resolveActionQueue(
  raw: RawActionQueueFile | null | undefined,
  ctx: ResolveActionQueueContext = {},
): Omit<ActionQueueListResponse, "ok"> {
  const items: ActionQueueOpenItem[] = [];
  const done: ActionQueueDoneItem[] = [];
  let autoHidden = 0;
  const now = nowMs(ctx.now);
  const mailScannedAt = isoDay(ctx.mailScannedAt);
  const sourceHealth = ctx.sourceHealth ?? null;

  const rawItems = Array.isArray(raw?.items) ? raw.items : [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object") continue;
    const x = entry as Record<string, unknown>;
    if (typeof x.title !== "string" || !x.title.trim()) continue;
    const status = String(x.status ?? "open").toLowerCase();
    if (CLOSED_STATUSES.has(status)) {
      if (x.checked_by === "dashboard" && done.length < MAX_ACTION_QUEUE_DONE_ITEMS) {
        done.push({
          id: cap(x.id || x.title, 60),
          version: 1,
          title: cap(x.title, 120),
          doneAt: cap(x.done_at, 30),
        });
      }
      continue;
    }
    const autoRule = normalizeAutoRule(x.auto);
    const evaluated = evaluateAutoRule(autoRule, cap(x.detail, 400), {
      now,
      mailScannedAt,
      sourceHealth,
    });
    if (!evaluated.visible) {
      autoHidden += 1;
      continue;
    }
    if (items.length < MAX_ACTION_QUEUE_OPEN_ITEMS) {
      items.push({
        id: cap(x.id || x.title, 60),
        version: 1,
        title: cap(x.title, 120),
        detail: evaluated.detail,
        added: isoDay(x.added),
        by: cap(x.by, 40),
        link: sanitizeActionLink(x.link),
        autoRule,
      });
    }
  }

  return {
    updated: cap(raw?.updated, 30),
    mailScannedAt,
    items,
    done: done.reverse(),
    counts: {
      open: items.length,
      done: done.length,
      autoHidden,
    },
  };
}

function readLatestMailScanDay(db: Database): string {
  try {
    const row = db.prepare("SELECT scanned_at FROM email_sweep_meta WHERE id = 1").get() as
      { scanned_at?: string | null } | undefined;
    return isoDay(row?.scanned_at);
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
  options: { now?: () => Date; sourceHealth?: SourceHealthContext | null } = {},
): ActionQueueListResponse {
  const nowDate = options.now ? options.now() : new Date();
  const mailScannedAt = readLatestMailScanDay(db);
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
      mailScannedAt,
      sourceHealth: options.sourceHealth ?? null,
    });
    if (!evaluated.visible) {
      autoHidden += 1;
      continue;
    }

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
      done: cappedDone.length,
      autoHidden,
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
  const addedDate = input.addedDate || existing.added_date;
  const link = sanitizeActionLink(input.link);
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
      input.title,
      input.detail,
      addedDate,
      input.by,
      link,
      input.autoRule,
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
    title: input.title,
    detail: input.detail,
    added: addedDate,
    by: input.by,
    link,
    autoRule: input.autoRule,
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
 * Restore is only allowed for items checked off from the dashboard.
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
  if (input.version !== undefined && existing.version !== input.version) {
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
    const prevStatus = CLOSED_STATUSES.has(existing.status.toLowerCase())
      ? existing.prev_status || "open"
      : existing.status || "open";
    const result = db
      .prepare(
        `UPDATE action_queue_items
         SET version = ?, status = 'done', prev_status = ?, done_at = ?,
             checked_by = 'dashboard', updated_at = ?
         WHERE id = ? AND version = ?`,
      )
      .run(nextVersion, prevStatus, nowIso, nowIso, existing.id, existing.version);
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
    .run(nextVersion, restoredStatus, nowIso, existing.id, existing.version);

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
