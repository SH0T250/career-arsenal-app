import { randomUUID } from "node:crypto";
import type { Database } from "../db/database.ts";
import {
  MAIL_CONFIRM_STATES,
  MAIL_ITEM_KINDS,
  MAIL_OUTREACH_STATES,
  MAIL_REPLY_KINDS,
  type EmailSweepAppRef,
  type EmailSweepItemRecord,
  type EmailSweepListResponse,
  type EmailSweepMetaRecord,
  type EmailSweepSummary,
  type MailConfirmState,
  type MailItemCreateInput,
  type MailItemDeleteInput,
  type MailItemKind,
  type MailItemTriageInput,
  type MailItemUpdateInput,
  type MailMetaUpdateInput,
  type MailOutreachState,
  type MailReplyKind,
} from "./schema.ts";

export class MailStoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "MailStoreError";
    this.status = status;
    this.code = code;
  }
}

interface RawMailItemRow {
  id: string;
  version: number;
  kind: string;
  app_num: number | null;
  event_date: string | null;
  who: string;
  firm: string;
  role: string;
  channel: string;
  title: string;
  detail: string;
  reply_kind: string;
  outreach_state: string;
  confirm_state: string;
  done: number;
  created_at: string;
  updated_at: string;
}

interface RawMailMetaRow {
  version: number;
  scanned_at: string | null;
  labels_json: string;
  notes: string;
  updated_at: string;
}

interface RawApplicationRow {
  id: string;
  num: number;
  company: string;
  role: string;
  status_id: string | null;
  status_raw: string;
  applied_date: string | null;
  date: string;
}

const VALID_KINDS = new Set<string>(MAIL_ITEM_KINDS);
const VALID_REPLY_KINDS = new Set<string>(MAIL_REPLY_KINDS);
const VALID_OUTREACH_STATES = new Set<string>(MAIL_OUTREACH_STATES);
const VALID_CONFIRM_STATES = new Set<string>(MAIL_CONFIRM_STATES);

const APPLIED_FAMILY_IDS = new Set([
  "applied",
  "responded",
  "assessment",
  "interview",
  "offer",
  "hired",
  "rejected",
]);

function formatLocalIsoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseLabelsJson(raw: string): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function toItemRecord(row: RawMailItemRow): EmailSweepItemRecord {
  const kind: MailItemKind = VALID_KINDS.has(row.kind) ? (row.kind as MailItemKind) : "action";
  const replyKind: MailReplyKind | "" = VALID_REPLY_KINDS.has(row.reply_kind)
    ? (row.reply_kind as MailReplyKind)
    : "";
  const outreachState: MailOutreachState | "" = VALID_OUTREACH_STATES.has(row.outreach_state)
    ? (row.outreach_state as MailOutreachState)
    : "";
  const confirmState: MailConfirmState | "" = VALID_CONFIRM_STATES.has(row.confirm_state)
    ? (row.confirm_state as MailConfirmState)
    : "";
  return {
    id: row.id,
    version: row.version,
    kind,
    appNum: row.app_num,
    eventDate: row.event_date,
    who: row.who,
    firm: row.firm,
    role: row.role,
    channel: row.channel,
    title: row.title,
    detail: row.detail,
    replyKind,
    outreachState,
    confirmState,
    done: row.done === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeForKind(input: MailItemCreateInput | MailItemUpdateInput): {
  appNum: number | null;
  eventDate: string | null;
  who: string;
  firm: string;
  role: string;
  channel: string;
  title: string;
  detail: string;
  replyKind: MailReplyKind | "";
  outreachState: MailOutreachState | "";
  confirmState: MailConfirmState | "";
  done: number;
} {
  switch (input.kind) {
    case "action":
      return {
        appNum: input.appNum,
        eventDate: input.eventDate,
        who: input.who,
        firm: "",
        role: "",
        channel: "",
        title: input.title,
        detail: input.detail,
        replyKind: "",
        outreachState: "",
        confirmState: "",
        done: input.done ? 1 : 0,
      };
    case "reply":
      return {
        appNum: input.appNum,
        eventDate: input.eventDate,
        who: input.who,
        firm: "",
        role: "",
        channel: "",
        title: input.title,
        detail: input.detail,
        replyKind: input.replyKind || "other",
        outreachState: "",
        confirmState: "",
        done: 0,
      };
    case "confirmation":
      return {
        appNum: input.appNum,
        eventDate: input.eventDate,
        who: input.who,
        firm: "",
        role: "",
        channel: "",
        title: "",
        detail: input.detail,
        replyKind: "",
        outreachState: "",
        confirmState: input.confirmState || "ok",
        done: 0,
      };
    case "outreach":
      return {
        appNum: null,
        eventDate: input.eventDate,
        who: input.who,
        firm: input.firm,
        role: input.role,
        channel: input.channel,
        title: "",
        detail: input.detail,
        replyKind: "",
        outreachState: input.outreachState || "none",
        confirmState: "",
        done: 0,
      };
    case "gig":
      return {
        appNum: null,
        eventDate: input.eventDate,
        who: input.who,
        firm: "",
        role: "",
        channel: "",
        title: input.title,
        detail: input.detail,
        replyKind: "",
        outreachState: "",
        confirmState: "",
        done: 0,
      };
  }
}

export function getMailMeta(
  db: Database,
  now: () => Date = () => new Date(),
): EmailSweepMetaRecord {
  const row = db
    .prepare(
      "SELECT version, scanned_at, labels_json, notes, updated_at FROM main.email_sweep_meta WHERE id = 1",
    )
    .get() as RawMailMetaRow | undefined;

  if (!row) {
    return {
      version: 1,
      scannedAt: null,
      labels: {},
      notes: "",
      updatedAt: now().toISOString(),
    };
  }

  return {
    version: row.version,
    scannedAt: row.scanned_at,
    labels: parseLabelsJson(row.labels_json),
    notes: row.notes,
    updatedAt: row.updated_at,
  };
}

export function getMailItemById(db: Database, id: string): EmailSweepItemRecord | null {
  const row = db
    .prepare(
      `SELECT id, version, kind, app_num, event_date, who, firm, role, channel, title, detail,
              reply_kind, outreach_state, confirm_state, done, created_at, updated_at
       FROM main.email_sweep_items
       WHERE id = ?`,
    )
    .get(id) as RawMailItemRow | undefined;
  return row ? toItemRecord(row) : null;
}

function listTrackedApplications(db: Database): EmailSweepAppRef[] {
  try {
    const rows = db
      .prepare(
        `SELECT id, num, company, role, status_id, status_raw, applied_date, date
         FROM main.applications
         ORDER BY num DESC, id ASC`,
      )
      .all() as unknown as RawApplicationRow[];

    return rows.map((row) => ({
      id: row.id,
      num: row.num,
      company: row.company,
      role: row.role,
      statusId: row.status_id,
      statusLabel: row.status_raw || row.status_id || "",
      appliedDate: row.applied_date,
      date: row.date,
    }));
  } catch (error) {
    if (error instanceof Error && /no such table/i.test(error.message)) {
      return [];
    }
    throw error;
  }
}

export function isAppliedFamilyStatus(statusId: string | null, statusLabel: string): boolean {
  if (statusId && APPLIED_FAMILY_IDS.has(statusId.toLowerCase())) return true;
  return APPLIED_FAMILY_IDS.has(statusLabel.trim().toLowerCase());
}

export function computeMailSummary(
  items: readonly EmailSweepItemRecord[],
  applications: readonly EmailSweepAppRef[],
  today: string,
): EmailSweepSummary {
  let needsAction = 0;
  let overdueAction = 0;
  let doneAction = 0;
  let repliesTotal = 0;
  let recruitersWaiting = 0;
  let recruitersTotal = 0;
  let gigTotal = 0;

  const confirmByAppNum = new Map<number, EmailSweepItemRecord>();

  for (const item of items) {
    if (item.kind === "action") {
      if (item.done) {
        doneAction += 1;
      } else {
        needsAction += 1;
        if (item.eventDate && item.eventDate < today) {
          overdueAction += 1;
        }
      }
    } else if (item.kind === "reply") {
      repliesTotal += 1;
    } else if (item.kind === "outreach") {
      recruitersTotal += 1;
      if (item.outreachState === "awaiting_you") {
        recruitersWaiting += 1;
      }
    } else if (item.kind === "confirmation" && item.appNum !== null) {
      confirmByAppNum.set(item.appNum, item);
    } else if (item.kind === "gig") {
      gigTotal += 1;
    }
  }

  let confirmedOk = 0;
  let confirmationGaps = 0;
  let confirmationUnscanned = 0;
  const numCounts = new Map<number, number>();
  for (const app of applications) {
    numCounts.set(app.num, (numCounts.get(app.num) ?? 0) + 1);
  }
  const appliedApps = applications.filter((app) =>
    isAppliedFamilyStatus(app.statusId, app.statusLabel),
  );

  for (const app of appliedApps) {
    const isDuplicateNum = (numCounts.get(app.num) ?? 0) > 1;
    const rec = isDuplicateNum ? undefined : confirmByAppNum.get(app.num);
    if (!rec) {
      confirmationUnscanned += 1;
    } else if (rec.confirmState === "gap") {
      confirmationGaps += 1;
    } else {
      confirmedOk += 1;
    }
  }

  return {
    needsAction,
    overdueAction,
    doneAction,
    repliesTotal,
    recruitersWaiting,
    recruitersTotal,
    confirmedOk,
    confirmedTotal: appliedApps.length,
    confirmationGaps,
    confirmationUnscanned,
    gigTotal,
  };
}

export function listEmailSweep(
  db: Database,
  options: { now?: () => Date } = {},
): EmailSweepListResponse {
  const nowFn = options.now ?? (() => new Date());
  const today = formatLocalIsoDate(nowFn());
  const meta = getMailMeta(db, nowFn);
  const rows = db
    .prepare(
      `SELECT id, version, kind, app_num, event_date, who, firm, role, channel, title, detail,
              reply_kind, outreach_state, confirm_state, done, created_at, updated_at
       FROM main.email_sweep_items
       ORDER BY updated_at DESC, id ASC`,
    )
    .all() as unknown as RawMailItemRow[];

  const items = rows.map(toItemRecord);
  const applications = listTrackedApplications(db);
  const summary = computeMailSummary(items, applications, today);

  return {
    ok: true,
    today,
    meta,
    items,
    applications,
    summary,
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return (
    code === "ERR_SQLITE_ERROR" &&
    (error.message.includes("UNIQUE constraint failed") ||
      error.message.includes("idx_email_sweep_confirm_app"))
  );
}

export function createMailItem(
  db: Database,
  input: MailItemCreateInput,
  options: { now?: () => Date } = {},
): EmailSweepItemRecord {
  const timestamp = (options.now ? options.now() : new Date()).toISOString();
  const id = `mail_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const normalized = normalizeForKind(input);

  try {
    db.prepare(
      `INSERT INTO main.email_sweep_items (
         id, version, kind, app_num, event_date, who, firm, role, channel, title, detail,
         reply_kind, outreach_state, confirm_state, done, created_at, updated_at
       ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.kind,
      normalized.appNum,
      normalized.eventDate,
      normalized.who,
      normalized.firm,
      normalized.role,
      normalized.channel,
      normalized.title,
      normalized.detail,
      normalized.replyKind,
      normalized.outreachState,
      normalized.confirmState,
      normalized.done,
      timestamp,
      timestamp,
    );
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new MailStoreError(
        409,
        "duplicate_confirmation",
        `Application #${normalized.appNum} already has a confirmation entry.`,
      );
    }
    throw error;
  }

  const created = getMailItemById(db, id);
  if (!created) {
    throw new MailStoreError(500, "create_failed", "Email sweep item could not be read back.");
  }
  return created;
}

export function updateMailItem(
  db: Database,
  input: MailItemUpdateInput,
  options: { now?: () => Date } = {},
): EmailSweepItemRecord {
  const timestamp = (options.now ? options.now() : new Date()).toISOString();
  const normalized = normalizeForKind(input);

  let changes: number;
  try {
    const result = db
      .prepare(
        `UPDATE main.email_sweep_items
         SET version = version + 1,
             kind = ?,
             app_num = ?,
             event_date = ?,
             who = ?,
             firm = ?,
             role = ?,
             channel = ?,
             title = ?,
             detail = ?,
             reply_kind = ?,
             outreach_state = ?,
             confirm_state = ?,
             done = ?,
             updated_at = ?
         WHERE id = ? AND version = ?`,
      )
      .run(
        input.kind,
        normalized.appNum,
        normalized.eventDate,
        normalized.who,
        normalized.firm,
        normalized.role,
        normalized.channel,
        normalized.title,
        normalized.detail,
        normalized.replyKind,
        normalized.outreachState,
        normalized.confirmState,
        normalized.done,
        timestamp,
        input.id,
        input.expectedVersion,
      );
    changes = Number(result.changes);
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new MailStoreError(
        409,
        "duplicate_confirmation",
        `Application #${normalized.appNum} already has a confirmation entry.`,
      );
    }
    throw error;
  }

  if (changes === 0) {
    const existing = getMailItemById(db, input.id);
    if (!existing) {
      throw new MailStoreError(404, "not_found", "Email sweep item no longer exists.");
    }
    throw new MailStoreError(
      409,
      "version_conflict",
      "This item changed in another tab. Refresh and try again.",
    );
  }

  const updated = getMailItemById(db, input.id);
  if (!updated) {
    throw new MailStoreError(500, "update_failed", "Email sweep item could not be read back.");
  }
  return updated;
}

export function triageMailItem(
  db: Database,
  input: MailItemTriageInput,
  options: { now?: () => Date } = {},
): EmailSweepItemRecord {
  const timestamp = (options.now ? options.now() : new Date()).toISOString();
  const existing = getMailItemById(db, input.id);
  if (!existing) {
    throw new MailStoreError(404, "not_found", "Email sweep item no longer exists.");
  }
  if (existing.version !== input.expectedVersion) {
    throw new MailStoreError(
      409,
      "version_conflict",
      "This item changed in another tab. Refresh and try again.",
    );
  }

  if (input.done !== undefined && existing.kind !== "action") {
    throw new MailStoreError(400, "bad_triage", "Only action items can be marked done.");
  }
  if (input.outreachState !== undefined && existing.kind !== "outreach") {
    throw new MailStoreError(
      400,
      "bad_triage",
      "Only recruiter outreach items have an outreach state.",
    );
  }
  if (input.confirmState !== undefined && existing.kind !== "confirmation") {
    throw new MailStoreError(
      400,
      "bad_triage",
      "Only confirmation items have a confirmation state.",
    );
  }

  const nextDone = existing.kind === "action" ? ((input.done ?? existing.done) ? 1 : 0) : 0;
  const nextOutreachState =
    existing.kind === "outreach" ? (input.outreachState ?? existing.outreachState) : "";
  const nextConfirmState =
    existing.kind === "confirmation" ? (input.confirmState ?? existing.confirmState) : "";
  const nextDetail = input.detail !== undefined ? input.detail : existing.detail;

  const result = db
    .prepare(
      `UPDATE main.email_sweep_items
       SET version = version + 1,
           done = ?,
           outreach_state = ?,
           confirm_state = ?,
           detail = ?,
           updated_at = ?
       WHERE id = ? AND version = ?`,
    )
    .run(
      nextDone,
      nextOutreachState,
      nextConfirmState,
      nextDetail,
      timestamp,
      input.id,
      input.expectedVersion,
    );

  if (Number(result.changes) === 0) {
    throw new MailStoreError(
      409,
      "version_conflict",
      "This item changed in another tab. Refresh and try again.",
    );
  }

  const updated = getMailItemById(db, input.id);
  if (!updated) {
    throw new MailStoreError(500, "update_failed", "Email sweep item could not be read back.");
  }
  return updated;
}

export function deleteMailItem(db: Database, input: MailItemDeleteInput): { deletedId: string } {
  const result = db
    .prepare("DELETE FROM main.email_sweep_items WHERE id = ? AND version = ?")
    .run(input.id, input.expectedVersion);

  if (Number(result.changes) === 0) {
    const existing = getMailItemById(db, input.id);
    if (!existing) {
      throw new MailStoreError(404, "not_found", "Email sweep item no longer exists.");
    }
    throw new MailStoreError(
      409,
      "version_conflict",
      "This item changed in another tab. Refresh and try again.",
    );
  }
  return { deletedId: input.id };
}

export function updateMailMeta(
  db: Database,
  input: MailMetaUpdateInput,
  options: { now?: () => Date } = {},
): EmailSweepMetaRecord {
  const timestamp = (options.now ? options.now() : new Date()).toISOString();
  const labelsJson = JSON.stringify(input.labels);

  const existing = db.prepare("SELECT version FROM main.email_sweep_meta WHERE id = 1").get() as
    { version: number } | undefined;

  if (!existing) {
    if (input.expectedVersion !== 1) {
      throw new MailStoreError(
        409,
        "version_conflict",
        "Sweep settings changed in another tab. Refresh and try again.",
      );
    }
    try {
      db.prepare(
        `INSERT INTO main.email_sweep_meta (id, version, scanned_at, labels_json, notes, updated_at)
         VALUES (1, 2, ?, ?, ?, ?)`,
      ).run(input.scannedAt, labelsJson, input.notes, timestamp);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new MailStoreError(
          409,
          "version_conflict",
          "Sweep settings changed in another tab. Refresh and try again.",
        );
      }
      throw error;
    }
  } else {
    const result = db
      .prepare(
        `UPDATE main.email_sweep_meta
         SET version = version + 1,
             scanned_at = ?,
             labels_json = ?,
             notes = ?,
             updated_at = ?
         WHERE id = 1 AND version = ?`,
      )
      .run(input.scannedAt, labelsJson, input.notes, timestamp, input.expectedVersion);

    if (Number(result.changes) === 0) {
      throw new MailStoreError(
        409,
        "version_conflict",
        "Sweep settings changed in another tab. Refresh and try again.",
      );
    }
  }

  return getMailMeta(db, options.now);
}
