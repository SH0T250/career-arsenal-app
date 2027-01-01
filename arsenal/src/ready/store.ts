import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Database } from "../db/database.ts";
import {
  buildFileRef,
  capText,
  READY_DECISIONS,
  resolveCareerCosts,
  resolvePacketCover,
  safeHttpsUrl,
  safeReadyFileName,
  splitReplyDraft,
  TOOL_HEALTH_RESULTS,
  type CostCategory,
  type CostCycle,
  type CostKind,
  type ReadyApproveAllUndoState,
  type ReadyCareerCostItem,
  type ReadyCostCreateInput,
  type ReadyCostDeleteInput,
  type ReadyDecision,
  type ReadyDecisionPayload,
  type ReadyFileRef,
  type ReadyPacketCard,
  type ReadyPacketCreateInput,
  type ReadyPacketDeleteInput,
  type ReadyPayload,
  type ReadyRecruiters,
  type ReadyReplyDraft,
  type ReadyToolHealth,
  type ToolHealthResult,
} from "./schema.ts";

export class ReadyStoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ReadyStoreError";
    this.status = status;
    this.code = code;
  }
}

export interface ReadyStoreOptions {
  dataRoot?: string;
  now?: () => Date;
  /** When true, a career-cost read failure returns empty costs instead of throwing. */
  ignoreCareerCostErrors?: boolean;
}

interface PacketRow {
  row_num: number;
  packet_id: string;
  version: number;
  company: string;
  role: string;
  location: string;
  pay: string;
  fit: number | null;
  reason: string;
  apply_url: string;
  apply_label: string;
  resume_file: string;
  cover_file: string;
  no_cover_note: string;
  notes_json: string;
  default_decision: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

interface DecisionRow {
  row_num: number;
  decision: string;
  decided_at: string;
  bulk_tag: string;
  packet_sig: string;
}

interface UndoRow {
  id: number;
  stamped_at: string;
  changed_json: string;
}

interface CostRow {
  id: string;
  service: string;
  plan: string;
  amount: number;
  tax: number;
  next_amount: number | null;
  last_charge: string;
  next_charge: string;
  next_charge_kind: string;
  next_amount_kind: string;
  cycle: string;
  category: string;
  status: string;
  notes: string;
  source_date: string;
  updated_at: string;
}

interface UndoChangeEntry {
  row: number;
  /** Stored on the first entry. Older saved batches do not have one. */
  batchId?: string;
  prev: { decision: string; decided_at: string; bulk_tag: string; packet_sig: string } | null;
}

interface SignatureInput {
  source: "db" | "file";
  packetId: string;
  company: string;
  role: string;
  applyUrl: string;
  location: string;
  resume: string;
  cover: string;
  postingId: string;
}

/**
 * Identity of the packet a decision belongs to. Besides company and role it
 * carries the source, packet id, posting id, apply URL, location, and file
 * names, so a different posting that reuses a row (or a recreated packet on
 * the same row) never inherits an earlier decision. JSON keeps the parts
 * unambiguous even when a field contains a separator character.
 */
function packetSignature(input: SignatureInput): string {
  const norm = (v: string): string => v.trim().toLowerCase();
  // A fixed-length digest, so even very long apply links or posting ids always fit the request limit.
  return createHash("sha256")
    .update(
      JSON.stringify([
        "v2",
        input.source,
        input.packetId,
        norm(input.company),
        norm(input.role),
        input.applyUrl.trim(),
        norm(input.location),
        // File names stay case-sensitive, because A.pdf and a.pdf can be different files.
        input.resume.trim(),
        input.cover.trim(),
        // Posting ids are case-sensitive and kept whole.
        input.postingId.trim(),
      ]),
    )
    .digest("hex");
}

/** A named cover letter whose file is not in output/ counts as still needed. */
function flagMissingCover(
  cover: ReadyFileRef | null,
  coverNote: string,
  needsCover: boolean,
  filesChecked: boolean,
): { coverNote: string; needsCover: boolean } {
  if (filesChecked && cover && !cover.exists) {
    return {
      coverNote: "Cover letter file missing. Cover letter still needed.",
      needsCover: true,
    };
  }
  return { coverNote, needsCover };
}

/** True when Approve All must leave this card alone until its cover letter is ready. */
export function isIncompletePacket(card: ReadyPacketCard): boolean {
  // needsCover is already raised when a named cover file is missing (see flagMissingCover).
  return card.needsCover;
}

function readReadyQueue(dataRoot: string | undefined): Record<string, unknown> | null {
  return dataRoot ? readOptionalJson(join(dataRoot, "data", "ready-queue.json")) : null;
}

/** Row numbers used by valid file-backed packets, matching loadFilePackets rules. */
function fileQueueRows(queue: Record<string, unknown> | null): Set<number> {
  const rows = new Set<number>();
  const packets = Array.isArray(queue?.packets) ? queue.packets : [];
  for (const item of packets) {
    if (!item || typeof item !== "object") continue;
    const p = item as Record<string, unknown>;
    const row = Number(p.row);
    if (!Number.isInteger(row) || row < 1 || !capText(p.company, 80) || rows.has(row)) continue;
    rows.add(row);
  }
  return rows;
}

function isReadyDecision(value: string): value is ReadyDecision {
  return (READY_DECISIONS as readonly string[]).includes(value);
}

function isToolResult(value: string): value is ToolHealthResult {
  return (TOOL_HEALTH_RESULTS as readonly string[]).includes(value);
}

function parseNotesJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => capText(item, 400))
      .filter(Boolean)
      .slice(0, 8);
  } catch {
    return [];
  }
}

function readOptionalJson(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function makeOutputExistsChecker(dataRoot?: string): (safeName: string) => boolean {
  if (!dataRoot) return () => false;
  const outDir = resolve(dataRoot, "output");
  let realOut: string;
  try {
    realOut = realpathSync(outDir);
  } catch {
    return () => false;
  }
  return (safeName: string): boolean => {
    const clean = safeReadyFileName(safeName);
    if (!clean) return false;
    try {
      const target = realpathSync(join(realOut, clean));
      return target.startsWith(realOut + sep) && statSync(target).isFile();
    } catch {
      return false;
    }
  };
}

function readOptionalDraftText(dataRoot: string | undefined, rel: unknown): string {
  if (!dataRoot || typeof rel !== "string" || !rel.trim()) return "";
  const cleanRel = rel.trim();
  if (cleanRel.includes("..") || cleanRel.includes("\\") || cleanRel.startsWith("/")) return "";
  const outDir = resolve(dataRoot, "output");
  try {
    const realOut = realpathSync(outDir);
    const target = realpathSync(resolve(realOut, cleanRel));
    if (!target.startsWith(realOut + sep)) return "";
    return readFileSync(target, "utf8");
  } catch {
    return "";
  }
}

function resolveOptionalToolHealth(raw: Record<string, unknown> | null): ReadyToolHealth {
  const tools: ReadyToolHealth["tools"] = [];
  const rawTools = Array.isArray(raw?.tools) ? raw.tools : [];
  for (const item of rawTools) {
    if (!item || typeof item !== "object") continue;
    const t = item as Record<string, unknown>;
    const result = String(t.result ?? "").toLowerCase();
    const name = capText(t.name, 80);
    if (!name || !isToolResult(result)) continue;
    tools.push({ name, result, note: capText(t.note, 280) });
    if (tools.length >= 30) break;
  }
  const needsUser: ReadyToolHealth["needsUser"] = [];
  const rawNeeds = Array.isArray(raw?.needsUser)
    ? raw.needsUser
    : Array.isArray(raw?.needsAttention)
      ? raw.needsAttention
      : [];
  for (const item of rawNeeds) {
    if (!item || typeof item !== "object") continue;
    const n = item as Record<string, unknown>;
    const title = capText(n.title, 140);
    if (!title) continue;
    needsUser.push({
      id: capText(n.id ?? title, 60),
      title,
      detail: capText(n.detail, 400),
      required: n.required !== false,
    });
    if (needsUser.length >= 12) break;
  }
  return {
    updated: capText(raw?.updated, 30),
    source: capText(raw?.source, 120),
    tools,
    needsUser,
    failing: tools.filter((t) => t.result === "fail").length,
  };
}

function resolveOptionalRecruiters(raw: Record<string, unknown> | null): ReadyRecruiters {
  const items: ReadyRecruiters["items"] = [];
  const rawItems = Array.isArray(raw?.items) ? raw.items : [];
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const name = capText(r.name, 80);
    if (!name) continue;
    items.push({
      name,
      firm: capText(r.firm, 80),
      role: capText(r.role, 140),
      location: capText(r.location, 80),
      pay: capText(r.pay, 80),
      date: capText(r.date, 20),
      kind: r.kind === "interview" ? "interview" : "recruiter",
      note: capText(r.note, 200),
    });
    if (items.length >= 12) break;
  }
  return {
    updated: capText(raw?.updated, 30),
    note: capText(raw?.note, 200),
    items,
  };
}

function effectiveDecision(
  saved: DecisionRow | undefined,
  defaultDecision: string,
  sig: string,
): "" | ReadyDecision {
  if (saved && saved.packet_sig !== "" && saved.packet_sig === sig) {
    if (saved.decision === "none") return "";
    if (isReadyDecision(saved.decision)) return saved.decision;
  }
  return isReadyDecision(defaultDecision) ? defaultDecision : "";
}

function loadDecisionsMap(db: Database): Map<number, DecisionRow> {
  const rows = db
    .prepare("SELECT row_num, decision, decided_at, bulk_tag, packet_sig FROM main.ready_decisions")
    .all() as unknown as DecisionRow[];
  const map = new Map<number, DecisionRow>();
  for (const row of rows) map.set(row.row_num, row);
  return map;
}

function savedUndoBatchId(snap: UndoRow, changed: UndoChangeEntry[]): string {
  const id = changed[0]?.batchId;
  return typeof id === "string" && id.length > 0 ? id : `legacy:${snap.stamped_at}`;
}

export function getApproveAllUndoState(db: Database): ReadyApproveAllUndoState {
  const snap = db
    .prepare("SELECT id, stamped_at, changed_json FROM main.ready_approve_all_undo WHERE id = 1")
    .get() as unknown as UndoRow | undefined;
  if (!snap) return { canUndo: false, count: 0 };
  let changed: UndoChangeEntry[];
  try {
    const parsed: unknown = JSON.parse(snap.changed_json);
    if (!Array.isArray(parsed) || parsed.length === 0) return { canUndo: false, count: 0 };
    changed = parsed as UndoChangeEntry[];
  } catch {
    return { canUndo: false, count: 0 };
  }
  const decisions = loadDecisionsMap(db);
  let still = 0;
  for (const ch of changed) {
    const cur = decisions.get(ch.row);
    if (
      cur &&
      cur.decision === "approve" &&
      cur.decided_at === snap.stamped_at &&
      cur.bulk_tag === "approve-all"
    ) {
      still += 1;
    }
  }
  return still > 0
    ? { canUndo: true, count: still, batchId: savedUndoBatchId(snap, changed) }
    : { canUndo: false, count: still };
}

function loadFilePackets(
  queue: Record<string, unknown> | null,
  decisions: Map<number, DecisionRow>,
  existsFn: (safeName: string) => boolean,
  filesChecked: boolean,
): ReadyPacketCard[] {
  const packets = Array.isArray(queue?.packets) ? queue.packets : [];
  const cards: ReadyPacketCard[] = [];
  const seenRows = new Set<number>();
  for (const item of packets) {
    if (!item || typeof item !== "object") continue;
    const p = item as Record<string, unknown>;
    const row = Number(p.row);
    const company = capText(p.company, 80);
    if (!Number.isInteger(row) || row < 1 || !company || seenRows.has(row)) continue;
    seenRows.add(row);
    const role = capText(p.role, 120);
    const coverInfo = resolvePacketCover(p.cover, p.noCoverNote);
    const applyUrl = safeHttpsUrl(p.applyUrl);
    const location = capText(p.location, 80);
    const resumeRef = buildFileRef(p.resume, existsFn);
    const coverRef = buildFileRef(coverInfo.cover, existsFn);
    const postingRaw = [p.postingId, p.jobId, p.id].find(
      (v) => (typeof v === "string" && v.trim() !== "") || typeof v === "number",
    );
    const sig = packetSignature({
      source: "file",
      packetId: `file-${row}`,
      company,
      role,
      applyUrl,
      location,
      resume: resumeRef?.name ?? "",
      cover: coverRef?.name ?? "",
      postingId:
        typeof postingRaw === "string"
          ? postingRaw
          : typeof postingRaw === "number"
            ? String(postingRaw)
            : "",
    });
    const saved = decisions.get(row);
    const defDec = typeof p.defaultDecision === "string" ? p.defaultDecision : "";
    const decision = effectiveDecision(saved, defDec, sig);
    const fitNum = p.fit === null || p.fit === undefined || p.fit === "" ? null : Number(p.fit);
    cards.push({
      row,
      packetId: `file-${row}`,
      version: 1,
      source: "file",
      company,
      role,
      signature: sig,
      location,
      pay: capText(p.pay, 80) || "Not listed",
      fit: fitNum !== null && Number.isFinite(fitNum) ? fitNum : null,
      reason: capText(p.reason, 300),
      applyUrl,
      applyLabel: capText(p.applyLabel, 60) || "Open apply page",
      resume: resumeRef,
      cover: coverRef,
      ...flagMissingCover(coverRef, coverInfo.coverNote, coverInfo.needsCover, filesChecked),
      notes: (Array.isArray(p.notes) ? p.notes : [])
        .map((n) => capText(n, 400))
        .filter(Boolean)
        .slice(0, 8),
      decision,
      decidedAt: saved?.decided_at ?? "",
      held: decision === "hold" || decision === "skip",
    });
  }
  return cards;
}

function loadDbPackets(
  db: Database,
  decisions: Map<number, DecisionRow>,
  existsFn: (safeName: string) => boolean,
  filesChecked: boolean,
): { cards: ReadyPacketCard[]; latestUpdated: string } {
  const rows = db
    .prepare(
      `SELECT row_num, packet_id, version, company, role, location, pay, fit, reason,
              apply_url, apply_label, resume_file, cover_file, no_cover_note,
              notes_json, default_decision, sort_order, created_at, updated_at
       FROM main.ready_packets
       ORDER BY sort_order ASC, row_num ASC`,
    )
    .all() as unknown as PacketRow[];
  let latestUpdated = "";
  const cards: ReadyPacketCard[] = rows.map((r) => {
    if (r.updated_at > latestUpdated) latestUpdated = r.updated_at;
    const coverInfo = resolvePacketCover(r.cover_file, r.no_cover_note);
    const packetId = r.packet_id || `db-${r.row_num}`;
    const applyUrl = safeHttpsUrl(r.apply_url);
    const resumeRef = buildFileRef(r.resume_file, existsFn);
    const coverRef = buildFileRef(coverInfo.cover, existsFn);
    const sig = packetSignature({
      source: "db",
      packetId,
      company: r.company,
      role: r.role,
      applyUrl,
      location: r.location,
      resume: resumeRef?.name ?? "",
      cover: coverRef?.name ?? "",
      postingId: "",
    });
    const saved = decisions.get(r.row_num);
    const decision = effectiveDecision(saved, r.default_decision, sig);
    return {
      row: r.row_num,
      packetId,
      version: r.version,
      source: "db",
      signature: sig,
      company: r.company,
      role: r.role,
      location: r.location,
      pay: r.pay || "Not listed",
      fit: r.fit !== null && Number.isFinite(r.fit) ? r.fit : null,
      reason: r.reason,
      applyUrl,
      applyLabel: r.apply_label || "Open apply page",
      resume: resumeRef,
      cover: coverRef,
      ...flagMissingCover(coverRef, coverInfo.coverNote, coverInfo.needsCover, filesChecked),
      notes: parseNotesJson(r.notes_json),
      decision,
      decidedAt: saved?.decided_at ?? "",
      held: decision === "hold" || decision === "skip",
    };
  });
  return { cards, latestUpdated };
}

function loadCareerCosts(
  db: Database,
  dataRoot: string | undefined,
  today: Date,
): ReadyPayload["careerCosts"] {
  const dbRows = db
    .prepare(
      `SELECT id, service, plan, amount, tax, next_amount, last_charge, next_charge,
              next_charge_kind, next_amount_kind, cycle, category, status, notes,
              source_date, updated_at
       FROM main.ready_career_costs
       WHERE status = 'active'`,
    )
    .all() as unknown as CostRow[];

  if (dbRows.length > 0) {
    let updated = "";
    const items: ReadyCareerCostItem[] = dbRows.map((r) => {
      if (r.updated_at > updated) updated = r.updated_at;
      const nextAmt =
        r.next_amount !== null && Number.isFinite(r.next_amount)
          ? Math.round(r.next_amount * 100) / 100
          : Math.round((r.amount + r.tax) * 100) / 100;
      return {
        id: r.id,
        source: "db",
        service: r.service,
        plan: r.plan,
        amount: Math.round(r.amount * 100) / 100,
        tax: Math.round(r.tax * 100) / 100,
        lastCharge: r.last_charge,
        nextCharge: r.next_charge,
        nextChargeKind: r.next_charge_kind === "stated" ? "stated" : "estimate",
        nextAmount: nextAmt,
        nextAmountKind: r.next_amount_kind === "stated" ? "stated" : "estimate",
        cycle: r.cycle === "annual" ? "annual" : "monthly",
        category: r.category === "tools" ? "tools" : "career",
        notes: r.notes,
        sourceDate: r.source_date,
        soonest: false,
      };
    });
    return resolveCareerCosts(items, { updated: updated.slice(0, 10), today });
  }

  const raw = dataRoot ? readOptionalJson(join(dataRoot, "data", "career-costs.json")) : null;
  const rawItems = Array.isArray(raw?.items) ? raw.items : [];
  const items: ReadyCareerCostItem[] = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const entry = rawItems[i];
    if (!entry || typeof entry !== "object") continue;
    const it = entry as Record<string, unknown>;
    const service = capText(it.service, 80);
    if (!service) continue;
    const status = String(it.status ?? "active").toLowerCase();
    if (status !== "active") continue;
    let cycleStr = String(it.cycle ?? "").toLowerCase();
    if (cycleStr === "yearly") cycleStr = "annual";
    if (cycleStr !== "monthly" && cycleStr !== "annual") continue;
    const cycle: CostCycle = cycleStr;
    const amount = Number(it.amount);
    if (!Number.isFinite(amount) || amount < 0) continue;
    const taxNum = Number(it.tax);
    const tax = Number.isFinite(taxNum) && taxNum >= 0 ? Math.round(taxNum * 100) / 100 : 0;
    const hasNextRaw =
      it.next_amount !== null &&
      it.next_amount !== undefined &&
      String(it.next_amount).trim() !== "";
    const nextRaw = hasNextRaw ? Number(it.next_amount) : Number.NaN;
    const nextAmount =
      Number.isFinite(nextRaw) && nextRaw >= 0
        ? Math.round(nextRaw * 100) / 100
        : Math.round((amount + tax) * 100) / 100;
    const nextChargeKind: CostKind = it.next_charge_kind === "stated" ? "stated" : "estimate";
    const nextAmountKind: CostKind = it.next_amount_kind === "stated" ? "stated" : "estimate";
    const category: CostCategory = it.category === "tools" ? "tools" : "career";
    items.push({
      id: `file-${i + 1}`,
      source: "file",
      service,
      plan: capText(it.plan, 120),
      amount: Math.round(amount * 100) / 100,
      tax,
      lastCharge: capText(it.last_charge, 12),
      nextCharge: capText(it.next_charge, 12),
      nextChargeKind,
      nextAmount,
      nextAmountKind,
      cycle,
      category,
      notes: capText(it.notes, 500),
      sourceDate: capText(it.source_email_date, 12),
      soonest: false,
    });
  }
  return resolveCareerCosts(items, {
    updated: capText(raw?.updated, 30),
    notes: capText(raw?.notes, 600),
    today,
  });
}

export function getReadyPayload(db: Database, options: ReadyStoreOptions = {}): ReadyPayload {
  const now = options.now ? options.now() : new Date();
  const decisions = loadDecisionsMap(db);
  const existsFn = makeOutputExistsChecker(options.dataRoot);
  // Without a data root there is no output/ folder to check, so file presence is unknown.
  const filesChecked = options.dataRoot !== undefined;

  const dbPackets = loadDbPackets(db, decisions, existsFn, filesChecked);
  const fileQueue = readReadyQueue(options.dataRoot);

  const fileCards = loadFilePackets(fileQueue, decisions, existsFn, filesChecked);
  const dbRowSet = new Set(dbPackets.cards.map((c) => c.row));
  const cards = [...dbPackets.cards, ...fileCards.filter((c) => !dbRowSet.has(c.row))];

  let replyDraft: ReadyReplyDraft | null = null;
  const rawDraftObj =
    fileQueue && typeof fileQueue.replyDraft === "object" && fileQueue.replyDraft !== null
      ? (fileQueue.replyDraft as Record<string, unknown>)
      : null;
  if (rawDraftObj) {
    const draftText =
      typeof rawDraftObj.body === "string" && rawDraftObj.body.trim()
        ? rawDraftObj.body
        : readOptionalDraftText(options.dataRoot, rawDraftObj.draft);
    if (draftText) {
      const split = splitReplyDraft(draftText);
      const rawAtts = Array.isArray(rawDraftObj.attachments) ? rawDraftObj.attachments : [];
      const attachments: { label: string; file: NonNullable<ReturnType<typeof buildFileRef>> }[] =
        [];
      for (const a of rawAtts) {
        if (!a || typeof a !== "object") continue;
        const att = a as Record<string, unknown>;
        const ref = buildFileRef(att.file, existsFn);
        if (ref) attachments.push({ label: capText(att.label, 80) || ref.name, file: ref });
      }
      replyDraft = {
        title: capText(rawDraftObj.title, 120) || "Reply draft",
        channel: capText(rawDraftObj.channel, 80),
        threadUrl: safeHttpsUrl(rawDraftObj.threadUrl),
        parts: split.parts,
        blanks: split.blanks,
        attachments,
        notSent: true,
      };
    }
  }

  const rebuild: { row: number; company: string }[] = [];
  if (Array.isArray(fileQueue?.rebuild)) {
    for (const item of fileQueue.rebuild) {
      if (!item || typeof item !== "object") continue;
      const x = item as Record<string, unknown>;
      const row = Number(x.row);
      const company = capText(x.company, 60);
      if (Number.isInteger(row) && row >= 1 && company) rebuild.push({ row, company });
    }
  }

  const ready = cards.filter((c) => !c.held);
  const held = cards.filter((c) => c.held);
  const approved = ready.filter((c) => c.decision === "approve").length;
  const pendingCards = ready.filter((c) => c.decision !== "approve");
  const incompletePending = pendingCards.filter((c) => isIncompletePacket(c)).length;

  const toolHealth = resolveOptionalToolHealth(
    options.dataRoot ? readOptionalJson(join(options.dataRoot, "data", "tool-health.json")) : null,
  );
  const recruiters = resolveOptionalRecruiters(
    options.dataRoot
      ? readOptionalJson(join(options.dataRoot, "data", "recruiters-waiting.json"))
      : null,
  );
  // The Ready page still fails loudly when career costs cannot be read.
  // Overview asks to ignore that failure so packet counts stay visible.
  let careerCosts: ReadyPayload["careerCosts"];
  if (options.ignoreCareerCostErrors) {
    try {
      careerCosts = loadCareerCosts(db, options.dataRoot, now);
    } catch {
      careerCosts = {
        updated: "",
        notes: "",
        monthlyTotal: 0,
        annualMonthly: 0,
        monthlyEquivalent: 0,
        soonest: null,
        items: [],
      };
    }
  } else {
    careerCosts = loadCareerCosts(db, options.dataRoot, now);
  }
  const undoState = getApproveAllUndoState(db);

  const updated =
    dbPackets.latestUpdated !== ""
      ? dbPackets.latestUpdated.slice(0, 10)
      : capText(fileQueue?.updated, 30);

  return {
    updated,
    title: capText(fileQueue?.title, 120) || "Ready to Send",
    ready,
    held,
    replyDraft,
    rebuild,
    counts: {
      ready: ready.length,
      approved,
      pending: ready.length - approved,
      approvable: pendingCards.length - incompletePending,
      incompletePending,
      held: held.length,
    },
    careerCosts,
    recruiters,
    toolHealth,
    undoState,
  };
}

export function saveReadyDecision(
  db: Database,
  input: ReadyDecisionPayload,
  options: ReadyStoreOptions = {},
): { ok: true; row: number; decision: string; at: string } {
  const now = (options.now ? options.now() : new Date()).toISOString();
  const stored = input.decision === "clear" ? "none" : input.decision;
  db.exec("BEGIN IMMEDIATE");
  try {
    const payload = getReadyPayload(db, options);
    const card = [...payload.ready, ...payload.held].find((c) => c.row === input.row);
    if (!card) {
      throw new ReadyStoreError(
        404,
        "not_found",
        `Row ${input.row} no longer has a packet. Refresh to see the current queue.`,
      );
    }
    // Bind the decision to the packet the user actually reviewed.
    if (card.packetId !== input.packetId || card.signature !== input.signature) {
      throw new ReadyStoreError(
        409,
        "stale_packet",
        "This packet changed since you loaded it. Refresh and review it again.",
      );
    }
    const sig = card.signature;
    db.prepare(
      `INSERT INTO main.ready_decisions (row_num, decision, decided_at, bulk_tag, packet_sig)
     VALUES (?, ?, ?, '', ?)
     ON CONFLICT(row_num) DO UPDATE SET
       decision = excluded.decision,
       decided_at = excluded.decided_at,
       bulk_tag = '',
       packet_sig = excluded.packet_sig`,
    ).run(input.row, stored, now, sig);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { ok: true, row: input.row, decision: input.decision, at: now };
}

export function approveAllReady(
  db: Database,
  options: ReadyStoreOptions & {
    rows?: readonly number[];
    packets?: readonly { row: number; signature: string }[];
    eligible?: readonly number[];
  } = {},
): {
  ok: true;
  approved: number[];
  count: number;
  skipped: number[];
  skippedCount: number;
  canUndo: boolean;
  at?: string;
  batchId?: string;
} {
  const at = (options.now ? options.now() : new Date()).toISOString();
  const allowedRows = options.rows ? new Set(options.rows) : null;
  db.exec("BEGIN IMMEDIATE");
  try {
    const payload = getReadyPayload(db, options);
    // When the page sends the reviewed packets, a row only counts if it still holds the same packet.
    const reviewed = options.packets
      ? new Map(options.packets.map((x) => [x.row, x.signature] as const))
      : null;
    const pending = payload.ready.filter(
      (c) =>
        c.decision !== "approve" &&
        (allowedRows === null || allowedRows.has(c.row)) &&
        (reviewed === null || reviewed.get(c.row) === c.signature),
    );
    // Packets that still need a cover letter, or whose cover file is missing, are never bulk approved.
    // eligible lists the rows that were approvable when the user started confirming.
    const eligible = options.eligible ? new Set(options.eligible) : null;
    const canApprove = (c: ReadyPacketCard): boolean =>
      !isIncompletePacket(c) && (eligible === null || eligible.has(c.row));
    const targets = pending.filter(canApprove);
    const skipped = pending.filter((c) => !canApprove(c)).map((c) => c.row);
    if (targets.length === 0) {
      const existingUndo = getApproveAllUndoState(db);
      db.exec("COMMIT");
      return {
        ok: true,
        approved: [],
        count: 0,
        skipped,
        skippedCount: skipped.length,
        canUndo: existingUndo.canUndo,
      };
    }
    const decisions = loadDecisionsMap(db);
    const changed: UndoChangeEntry[] = [];
    const batchId = randomUUID();
    const upsert = db.prepare(
      `INSERT INTO main.ready_decisions (row_num, decision, decided_at, bulk_tag, packet_sig)
       VALUES (?, 'approve', ?, 'approve-all', ?)
       ON CONFLICT(row_num) DO UPDATE SET
         decision = 'approve',
         decided_at = excluded.decided_at,
         bulk_tag = 'approve-all',
         packet_sig = excluded.packet_sig`,
    );
    for (const c of targets) {
      const prev = decisions.get(c.row);
      changed.push({
        row: c.row,
        prev: prev
          ? {
              decision: prev.decision,
              decided_at: prev.decided_at,
              bulk_tag: prev.bulk_tag,
              packet_sig: prev.packet_sig,
            }
          : null,
      });
      upsert.run(c.row, at, c.signature);
    }
    const first = changed[0];
    if (first) first.batchId = batchId;
    db.prepare(
      `INSERT INTO main.ready_approve_all_undo (id, stamped_at, changed_json)
       VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         stamped_at = excluded.stamped_at,
         changed_json = excluded.changed_json`,
    ).run(at, JSON.stringify(changed));
    db.exec("COMMIT");
    return {
      ok: true,
      approved: targets.map((c) => c.row),
      count: targets.length,
      skipped,
      skippedCount: skipped.length,
      canUndo: true,
      at,
      batchId,
    };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function undoApproveAll(
  db: Database,
  expectedBatchId?: string,
):
  | { ok: true; restored: number[]; kept: number[] }
  | { ok: false; error: string; restored: number[]; kept: number[] } {
  db.exec("BEGIN IMMEDIATE");
  try {
    const snap = db
      .prepare("SELECT id, stamped_at, changed_json FROM main.ready_approve_all_undo WHERE id = 1")
      .get() as unknown as UndoRow | undefined;
    if (!snap) {
      db.exec("COMMIT");
      return { ok: false, error: "Nothing to undo.", restored: [], kept: [] };
    }
    let changed: UndoChangeEntry[];
    try {
      const parsed: unknown = JSON.parse(snap.changed_json);
      if (!Array.isArray(parsed) || parsed.length === 0) {
        db.exec("COMMIT");
        return { ok: false, error: "Nothing to undo.", restored: [], kept: [] };
      }
      changed = parsed as UndoChangeEntry[];
    } catch {
      db.exec("COMMIT");
      return { ok: false, error: "Nothing to undo.", restored: [], kept: [] };
    }

    if (expectedBatchId !== undefined && savedUndoBatchId(snap, changed) !== expectedBatchId) {
      db.exec("COMMIT");
      return {
        ok: false,
        error: "The approved packets changed in another tab. Nothing was undone.",
        restored: [],
        kept: [],
      };
    }

    const decisions = loadDecisionsMap(db);
    const restored: number[] = [];
    const kept: number[] = [];
    const upsertPrev = db.prepare(
      `INSERT INTO main.ready_decisions (row_num, decision, decided_at, bulk_tag, packet_sig)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(row_num) DO UPDATE SET
         decision = excluded.decision,
         decided_at = excluded.decided_at,
         bulk_tag = excluded.bulk_tag,
         packet_sig = excluded.packet_sig`,
    );
    const delRow = db.prepare("DELETE FROM main.ready_decisions WHERE row_num = ?");
    for (const ch of changed) {
      const nowRow = decisions.get(ch.row);
      if (
        nowRow &&
        nowRow.decision === "approve" &&
        nowRow.decided_at === snap.stamped_at &&
        nowRow.bulk_tag === "approve-all"
      ) {
        if (ch.prev) {
          upsertPrev.run(
            ch.row,
            ch.prev.decision,
            ch.prev.decided_at,
            ch.prev.bulk_tag,
            ch.prev.packet_sig ?? "",
          );
        } else {
          delRow.run(ch.row);
        }
        restored.push(ch.row);
      } else {
        kept.push(ch.row);
      }
    }
    db.prepare("DELETE FROM main.ready_approve_all_undo WHERE id = 1").run();
    db.exec("COMMIT");
    return { ok: true, restored, kept };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function createReadyPacket(
  db: Database,
  input: ReadyPacketCreateInput,
  options: ReadyStoreOptions = {},
): ReadyPacketCard {
  const now = (options.now ? options.now() : new Date()).toISOString();
  const notes = input.notes
    .map((n) => capText(n, 400))
    .filter(Boolean)
    .slice(0, 8);

  let rowNum = 1;
  db.exec("BEGIN IMMEDIATE");
  try {
    const seqRow = db
      .prepare("SELECT next_row FROM main.ready_sequence WHERE id = 1")
      .get() as unknown as { next_row: number } | undefined;
    const nextRowQuery = db
      .prepare(
        `SELECT
           MAX(max_row) AS max_row,
           COALESCE((SELECT MAX(sort_order) FROM main.ready_packets), 0) AS max_ord
         FROM (
           SELECT COALESCE(MAX(row_num), 0) AS max_row FROM main.ready_packets
           UNION ALL
           SELECT COALESCE(MAX(row_num), 0) AS max_row FROM main.ready_decisions
         )`,
      )
      .get() as unknown as { max_row: number; max_ord: number };
    // File-backed queue rows are reserved too, even when they have no saved decision yet,
    // so a new packet never lands on one and hides it.
    const fileRows = fileQueueRows(readReadyQueue(options.dataRoot));
    const maxFileRow = fileRows.size > 0 ? Math.max(...fileRows) : 0;
    const minAutoRow = Math.max(
      (nextRowQuery.max_row ?? 0) + 1,
      seqRow?.next_row ?? 1,
      maxFileRow + 1,
    );
    rowNum = input.row ?? minAutoRow;
    const sortOrder = (nextRowQuery.max_ord ?? 0) + 1;

    if (input.row !== undefined && fileRows.has(rowNum)) {
      throw new ReadyStoreError(
        409,
        "duplicate_row",
        `Row ${rowNum} already holds a packet from the file queue.`,
      );
    }

    const existing = db
      .prepare("SELECT row_num FROM main.ready_packets WHERE row_num = ?")
      .get(rowNum);
    if (existing) {
      throw new ReadyStoreError(409, "duplicate_row", `A packet for row ${rowNum} already exists.`);
    }

    const nextSeq = Math.max(minAutoRow, rowNum + 1);
    db.prepare(
      `INSERT INTO main.ready_sequence (id, next_row) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET next_row = excluded.next_row`,
    ).run(nextSeq);

    const packetId = `pkt-${randomUUID().slice(0, 12)}`;
    // Clear any stale decision for this row so a newly created packet never inherits an old status.
    db.prepare("DELETE FROM main.ready_decisions WHERE row_num = ?").run(rowNum);
    db.prepare(
      `INSERT INTO main.ready_packets (
         row_num, packet_id, version, company, role, location, pay, fit, reason,
         apply_url, apply_label, resume_file, cover_file, no_cover_note,
         notes_json, default_decision, sort_order, created_at, updated_at
       ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      rowNum,
      packetId,
      input.company,
      input.role,
      input.location,
      input.pay,
      input.fit,
      input.reason,
      input.applyUrl,
      input.applyLabel || "Open apply page",
      input.resume,
      input.cover,
      input.noCoverNote,
      JSON.stringify(notes),
      input.defaultDecision,
      sortOrder,
      now,
      now,
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  const payload = getReadyPayload(db, options);
  const found = [...payload.ready, ...payload.held].find((c) => c.row === rowNum);
  if (!found) {
    throw new ReadyStoreError(500, "create_failed", "Could not read back the created packet.");
  }
  return found;
}

export function deleteReadyPacket(
  db: Database,
  input: ReadyPacketDeleteInput,
): { deleted: true; row: number } {
  const existing = db
    .prepare("SELECT row_num, packet_id, version FROM main.ready_packets WHERE row_num = ?")
    .get(input.row) as unknown as
    { row_num: number; packet_id: string; version: number } | undefined;
  if (!existing) {
    throw new ReadyStoreError(404, "not_found", `Packet row ${input.row} was not found.`);
  }
  if (
    existing.version !== input.version ||
    (input.packetId !== undefined && existing.packet_id !== input.packetId)
  ) {
    throw new ReadyStoreError(
      409,
      "version_conflict",
      "This packet changed since you loaded it. Refresh and try again.",
    );
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM main.ready_packets WHERE row_num = ?").run(input.row);
    db.prepare("DELETE FROM main.ready_decisions WHERE row_num = ?").run(input.row);
    db.exec("COMMIT");
    return { deleted: true, row: input.row };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function createReadyCost(
  db: Database,
  input: ReadyCostCreateInput,
  options: ReadyStoreOptions = {},
): ReadyCareerCostItem {
  const now = (options.now ? options.now() : new Date()).toISOString();
  const id = `cost-${randomUUID().slice(0, 12)}`;
  db.prepare(
    `INSERT INTO main.ready_career_costs (
       id, service, plan, amount, tax, next_amount, last_charge, next_charge,
       next_charge_kind, next_amount_kind, cycle, category, status, notes,
       source_date, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, '', ?)`,
  ).run(
    id,
    input.service,
    input.plan,
    input.amount,
    input.tax,
    input.nextAmount,
    input.lastCharge,
    input.nextCharge,
    input.nextChargeKind,
    input.nextAmountKind,
    input.cycle,
    input.category,
    input.notes,
    now,
  );
  const summary = loadCareerCosts(db, options.dataRoot, options.now ? options.now() : new Date());
  const item = summary.items.find((x) => x.id === id);
  if (!item) {
    throw new ReadyStoreError(500, "create_failed", "Could not read back the created cost item.");
  }
  return item;
}

export function deleteReadyCost(
  db: Database,
  input: ReadyCostDeleteInput,
): { deleted: true; id: string } {
  const result = db.prepare("DELETE FROM main.ready_career_costs WHERE id = ?").run(input.id);
  if (result.changes === 0) {
    throw new ReadyStoreError(404, "not_found", "Cost item was not found.");
  }
  return { deleted: true, id: input.id };
}
