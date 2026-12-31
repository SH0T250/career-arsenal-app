import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { Database } from "../db/database.ts";
import { safeHttps } from "./awesome.ts";
import { readConfinedFileText, readSkillGaps } from "./gaps.ts";
import {
  LEARN_STEP_KINDS,
  MAX_STEPS_PER_TOPIC,
  MAX_STEP_TITLE_LEN,
  MAX_TOPIC_NAME_LEN,
  MAX_TOPIC_WHY_LEN,
  MAX_URL_LEN,
  slugIdRegex,
  type LearnCert,
  type LearnCertStatus,
  type LearnNextStep,
  type LearnPostAction,
  type LearnResponse,
  type LearnStep,
  type LearnStepKind,
  type LearnStudyBlock,
  type LearnTopic,
} from "./schema.ts";

const KIND_SET = new Set<string>(LEARN_STEP_KINDS);
const MAX_JSON_FILE_BYTES = 1024 * 1024;
const LEGACY_IMPORT_META_KEY = "learn_legacy_imported";

export interface CleanStep {
  id: string;
  title: string;
  url: string;
  kind: LearnStepKind;
}

export interface LearnActionResult {
  ok: boolean;
  error?: string;
  status?: number;
}

function collapseString(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

export function slugTopicId(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
}

/**
 * Sanitizes an array of raw step inputs:
 * - up to 12 steps
 * - non-empty trimmed title (max 200 chars)
 * - https:// URL only within MAX_URL_LEN (invalid or non-https becomes "")
 * - known kind only (unknown defaults to "course")
 */
export function cleanSteps(steps: unknown): CleanStep[] | null {
  if (!Array.isArray(steps)) return null;
  const out: CleanStep[] = [];
  for (const raw of steps.slice(0, MAX_STEPS_PER_TOPIC)) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const title = collapseString(obj.title, MAX_STEP_TITLE_LEN);
    if (!title) continue;
    const url = safeHttps(obj.url);
    const kind: LearnStepKind =
      typeof obj.kind === "string" && KIND_SET.has(obj.kind)
        ? (obj.kind as LearnStepKind)
        : "course";
    out.push({
      id: `s${out.length + 1}`,
      title,
      url,
      kind,
    });
  }
  return out.length > 0 ? out : null;
}

function readConfinedJson(dataRoot: string, relPath: string): { exists: boolean; data: unknown } {
  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(dataRoot));
  } catch {
    return { exists: false, data: null };
  }
  const file = readConfinedFileText(realRoot, join(realRoot, relPath), MAX_JSON_FILE_BYTES);
  if (!file) return { exists: false, data: null };
  try {
    return { exists: true, data: JSON.parse(file.text) };
  } catch {
    return { exists: true, data: null };
  }
}

const certCatalogItemSchema = z.strictObject({
  id: z.string().regex(slugIdRegex),
  name: z.string().min(1).max(200),
  issuer: z.string().max(120).optional(),
  kind: z.string().min(1).max(40).optional(),
  cost: z.string().max(120).optional(),
  format: z.string().max(200).optional(),
  fit: z.string().max(400).optional(),
  plan: z.string().max(300).optional(),
  url: z.string().max(MAX_URL_LEN).optional(),
});

const certCatalogEnvelopeSchema = z.strictObject({
  note: z.string().max(500).optional(),
  checked: z.string().max(40).optional(),
  certs: z.array(z.unknown()).optional(),
});

const studyPlanBlockSchema = z.strictObject({
  start: z.string().min(1).max(20),
  end: z.string().min(1).max(20),
});

const studyPlanEnvelopeSchema = z.strictObject({
  note: z.string().max(500).optional(),
  blocks: z.array(z.unknown()).optional(),
});

const legacyLearningPathSchema = z.strictObject({
  note: z.string().max(500).optional(),
  topics: z.array(z.unknown()).optional(),
  done: z.record(z.string(), z.unknown()).optional(),
  certs: z.record(z.string(), z.unknown()).optional(),
});

function hasMetaFlag(db: Database, key: string): boolean {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      { value: string } | undefined;
    return row !== undefined;
  } catch {
    return false;
  }
}

function setMetaFlag(db: Database, key: string, value: string): void {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

/**
 * One-time import from legacy data/learning-path.json into SQLite when the
 * SQLite learn tables are empty and the legacy file exists.
 * Uses BEGIN IMMEDIATE, rechecks eligibility inside the transaction, and only
 * commits the imported marker when valid data (or an intentionally empty file)
 * was imported.
 */
function importLegacyLearningPathIfNeeded(db: Database, dataRoot: string): void {
  if (hasMetaFlag(db, LEGACY_IMPORT_META_KEY)) return;

  const read = readConfinedJson(dataRoot, join("data", "learning-path.json"));
  if (!read.exists) return;
  const parsed = legacyLearningPathSchema.safeParse(read.data);
  if (!parsed.success) return;

  const rawTopics = parsed.data.topics ?? [];
  const rawDone = parsed.data.done ?? {};
  const rawCerts = parsed.data.certs ?? {};

  const nowIso = new Date().toISOString();
  const validStatuses = new Set(["planned", "studying", "booked", "passed"]);

  const insertTopic = db.prepare(
    "INSERT OR IGNORE INTO learn_topics (id, name, why, added_at, sort_order) VALUES (?, ?, ?, ?, ?)",
  );
  const insertStep = db.prepare(
    "INSERT OR IGNORE INTO learn_steps (topic_id, id, title, url, kind, done_at, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insertCert = db.prepare(
    "INSERT OR IGNORE INTO learn_cert_statuses (cert_id, status, updated_at) VALUES (?, ?, ?)",
  );

  db.exec("BEGIN IMMEDIATE");
  try {
    if (hasMetaFlag(db, LEGACY_IMPORT_META_KEY)) {
      db.exec("COMMIT");
      return;
    }
    const topicCount = (db.prepare("SELECT COUNT(*) AS c FROM learn_topics").get() as { c: number })
      .c;
    const certCount = (
      db.prepare("SELECT COUNT(*) AS c FROM learn_cert_statuses").get() as { c: number }
    ).c;
    if (topicCount > 0 || certCount > 0) {
      setMetaFlag(db, LEGACY_IMPORT_META_KEY, "1");
      db.exec("COMMIT");
      return;
    }

    let topicOrder = 0;
    let certsImported = 0;
    for (const item of rawTopics) {
      if (!item || typeof item !== "object") continue;
      const t = item as Record<string, unknown>;
      const name = collapseString(t.name, MAX_TOPIC_NAME_LEN);
      if (!name) continue;
      const rawId = typeof t.id === "string" && slugIdRegex.test(t.id) ? t.id : slugTopicId(name);
      if (!rawId) continue;
      const why = collapseString(t.why, MAX_TOPIC_WHY_LEN);
      const addedAt =
        typeof t.addedAt === "string" && t.addedAt.length >= 10 ? t.addedAt.slice(0, 40) : nowIso;
      insertTopic.run(rawId, name, why, addedAt, topicOrder);
      topicOrder += 1;

      // Look up done state by the step's explicit original id when present. A step
      // without an id falls back to its ORIGINAL position in the legacy array, so a
      // skipped earlier step (empty title) cannot shift another step's done date.
      const rawSteps = Array.isArray(t.steps) ? t.steps.slice(0, MAX_STEPS_PER_TOPIC) : [];
      let stepIdx = 0;
      for (const [rawPos, rawStep] of rawSteps.entries()) {
        if (!rawStep || typeof rawStep !== "object") continue;
        const s = rawStep as Record<string, unknown>;
        const title = collapseString(s.title, MAX_STEP_TITLE_LEN);
        if (!title) continue;
        const newId = `s${stepIdx + 1}`;
        const hasOrigId = typeof s.id === "string" && s.id.length > 0;
        const lookupId = hasOrigId ? (s.id as string) : `s${rawPos + 1}`;
        const url = safeHttps(s.url);
        const kind: LearnStepKind =
          typeof s.kind === "string" && KIND_SET.has(s.kind) ? (s.kind as LearnStepKind) : "course";
        const doneVal = rawDone[`${rawId}/${lookupId}`];
        const doneAt =
          typeof doneVal === "string" && /^\d{4}-\d{2}-\d{2}$/.test(doneVal) ? doneVal : null;
        insertStep.run(rawId, newId, title, url, kind, doneAt, stepIdx);
        stepIdx += 1;
      }
    }

    for (const [certId, val] of Object.entries(rawCerts)) {
      if (!slugIdRegex.test(certId) || !val || typeof val !== "object") continue;
      const entry = val as Record<string, unknown>;
      const status = typeof entry.status === "string" ? entry.status : "";
      if (!validStatuses.has(status)) continue;
      const at =
        typeof entry.at === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry.at)
          ? entry.at
          : nowIso.slice(0, 10);
      insertCert.run(certId, status, at);
      certsImported += 1;
    }

    const hadRawRecords = rawTopics.length > 0 || Object.keys(rawCerts).length > 0;
    if (!hadRawRecords || topicOrder > 0 || certsImported > 0) {
      setMetaFlag(db, LEGACY_IMPORT_META_KEY, "1");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function buildLearn(db: Database, dataRoot: string): LearnResponse {
  importLegacyLearningPathIfNeeded(db, dataRoot);

  const topicRows = db
    .prepare(
      "SELECT id, name, why, added_at FROM learn_topics ORDER BY sort_order ASC, added_at ASC",
    )
    .all() as { id: string; name: string; why: string; added_at: string }[];

  const stepRows = db
    .prepare(
      "SELECT topic_id, id, title, url, kind, done_at FROM learn_steps ORDER BY topic_id ASC, sort_order ASC",
    )
    .all() as {
    topic_id: string;
    id: string;
    title: string;
    url: string;
    kind: LearnStepKind;
    done_at: string | null;
  }[];

  const stepsByTopic = new Map<string, LearnStep[]>();
  for (const row of stepRows) {
    const list = stepsByTopic.get(row.topic_id) ?? [];
    list.push({
      id: row.id,
      title: row.title,
      url: safeHttps(row.url),
      kind: row.kind,
      done: row.done_at,
    });
    stepsByTopic.set(row.topic_id, list);
  }

  const topics: LearnTopic[] = topicRows.map((row) => {
    const steps = stepsByTopic.get(row.id) ?? [];
    const doneCount = steps.filter((s) => s.done !== null).length;
    return {
      id: row.id,
      name: row.name,
      why: row.why,
      addedAt: row.added_at,
      steps,
      doneCount,
    };
  });

  let next: LearnNextStep | null = null;
  for (const topic of topics) {
    const firstUndone = topic.steps.find((s) => s.done === null);
    if (firstUndone) {
      next = {
        topic: topic.id,
        topicName: topic.name,
        id: firstUndone.id,
        title: firstUndone.title,
        url: firstUndone.url,
        kind: firstUndone.kind,
        done: null,
      };
      break;
    }
  }

  const topicNamesLower = topics.map((t) => t.name.toLowerCase());
  const escapeSkillRe = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const gaps = readSkillGaps(dataRoot).map((g) => {
    const skillRe = new RegExp(
      `(^|[^a-z0-9+#])${escapeSkillRe(g.skill.toLowerCase())}([^a-z0-9+#]|$)`,
    );
    return {
      skill: g.skill,
      postings: g.postings,
      tier: g.tier,
      onPath: topicNamesLower.some((name) => skillRe.test(name)),
    };
  });

  const certStatusRows = db
    .prepare("SELECT cert_id, status, updated_at FROM learn_cert_statuses")
    .all() as { cert_id: string; status: LearnCertStatus; updated_at: string }[];
  const certStatusMap = new Map(certStatusRows.map((r) => [r.cert_id, r]));

  // Validate certifications one at a time so one malformed item never wipes out the catalog.
  const rawCatalogRead = readConfinedJson(dataRoot, join("data", "certifications.json"));
  const parsedEnvelope = certCatalogEnvelopeSchema.safeParse(rawCatalogRead.data);
  const certs: LearnCert[] = [];
  if (parsedEnvelope.success && parsedEnvelope.data.certs) {
    for (const rawItem of parsedEnvelope.data.certs) {
      const parsedItem = certCatalogItemSchema.safeParse(rawItem);
      if (!parsedItem.success) continue;
      const c = parsedItem.data;
      const saved = certStatusMap.get(c.id);
      certs.push({
        id: c.id,
        name: c.name,
        issuer: c.issuer ?? "",
        kind: c.kind ?? "course",
        cost: c.cost ?? "",
        format: c.format ?? "",
        fit: c.fit ?? "",
        plan: c.plan ?? "",
        url: safeHttps(c.url),
        status: saved?.status ?? "",
        statusAt: saved?.updated_at ?? null,
      });
    }
  }
  const certsChecked =
    parsedEnvelope.success && parsedEnvelope.data.checked ? parsedEnvelope.data.checked : null;

  const rawStudyRead = readConfinedJson(dataRoot, join("data", "study-plan.json"));
  const parsedStudy = studyPlanEnvelopeSchema.safeParse(rawStudyRead.data);
  let study: LearnStudyBlock | null = null;
  if (parsedStudy.success && parsedStudy.data.blocks?.[0]) {
    const first = studyPlanBlockSchema.safeParse(parsedStudy.data.blocks[0]);
    if (first.success) {
      study = { start: first.data.start, end: first.data.end };
    }
  }

  return {
    topics,
    next,
    gaps,
    certs,
    certsChecked,
    study,
  };
}

export interface ApplyLearnOptions {
  now?: () => Date;
  dataRoot?: string;
}

export function applyLearnAction(
  db: Database,
  action: LearnPostAction,
  options: ApplyLearnOptions = {},
): LearnActionResult {
  if (options.dataRoot) {
    importLegacyLearningPathIfNeeded(db, options.dataRoot);
  }
  const now = options.now ? options.now() : new Date();
  const nowIso = now.toISOString();
  const today = nowIso.slice(0, 10);

  switch (action.action) {
    case "addTopic": {
      const name = collapseString(action.name, MAX_TOPIC_NAME_LEN);
      if (!name) return { ok: false, status: 400, error: "Type a topic first." };
      const id = slugTopicId(name) || `t${now.getTime().toString(36)}`;
      const existing = db.prepare("SELECT id FROM learn_topics WHERE id = ?").get(id);
      if (existing) {
        return { ok: false, status: 400, error: "That topic is already on your list." };
      }
      const why = collapseString(action.why, MAX_TOPIC_WHY_LEN) || "Added by you";
      const nextOrder =
        ((db.prepare("SELECT MAX(sort_order) AS m FROM learn_topics").get() as { m: number | null })
          .m ?? -1) + 1;
      db.prepare(
        "INSERT INTO learn_topics (id, name, why, added_at, sort_order) VALUES (?, ?, ?, ?, ?)",
      ).run(id, name, why, nowIso, nextOrder);
      return { ok: true };
    }

    case "removeTopic": {
      const existing = db.prepare("SELECT id FROM learn_topics WHERE id = ?").get(action.topic);
      if (!existing) return { ok: false, status: 404, error: "Not found." };
      db.exec("BEGIN");
      try {
        db.prepare("DELETE FROM learn_steps WHERE topic_id = ?").run(action.topic);
        db.prepare("DELETE FROM learn_topics WHERE id = ?").run(action.topic);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return { ok: true };
    }

    case "toggleStep": {
      const existing = db
        .prepare("SELECT id FROM learn_steps WHERE topic_id = ? AND id = ?")
        .get(action.topic, action.step);
      if (!existing) {
        return { ok: false, status: 404, error: "Not found. Refresh the page." };
      }
      db.prepare("UPDATE learn_steps SET done_at = ? WHERE topic_id = ? AND id = ?").run(
        action.done ? today : null,
        action.topic,
        action.step,
      );
      return { ok: true };
    }

    case "certStatus": {
      if (action.status === "") {
        db.prepare("DELETE FROM learn_cert_statuses WHERE cert_id = ?").run(action.id);
      } else {
        db.prepare(
          `INSERT INTO learn_cert_statuses (cert_id, status, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(cert_id) DO UPDATE SET
             status = excluded.status,
             updated_at = excluded.updated_at`,
        ).run(action.id, action.status, today);
      }
      return { ok: true };
    }

    case "setPath": {
      const existing = db.prepare("SELECT id FROM learn_topics WHERE id = ?").get(action.topic);
      if (!existing) return { ok: false, status: 404, error: "Unknown topic." };
      const cleaned = cleanSteps(action.steps);
      if (!cleaned) {
        return {
          ok: false,
          status: 400,
          error: "steps must be a non-empty array of {title, url, kind}",
        };
      }
      db.exec("BEGIN");
      try {
        db.prepare("DELETE FROM learn_steps WHERE topic_id = ?").run(action.topic);
        const insertStep = db.prepare(
          "INSERT INTO learn_steps (topic_id, id, title, url, kind, done_at, sort_order) VALUES (?, ?, ?, ?, ?, NULL, ?)",
        );
        cleaned.forEach((step, idx) => {
          insertStep.run(action.topic, step.id, step.title, step.url, step.kind, idx);
        });
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return { ok: true };
    }
  }
}
