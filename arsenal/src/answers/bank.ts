import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { parseApplicationAnswersSection } from "../../../engine/application-answers.mjs";
import type { Database } from "../db/database.ts";
import {
  MAX_ANSWER_LEN,
  MAX_COMPANY_LEN,
  MAX_KEY_LEN,
  MAX_QUESTION_LEN,
  MAX_SAVED_QUESTION_LEN,
  type AnswerAction,
  type AnswerBankResponse,
  type AnswerEntry,
  type AnswerRules,
  type AnswerWhere,
  type LearnedQuestion,
  type StandingAnswer,
} from "./schema.ts";

export const EEO_DECLINE_ANSWER = "Prefer not to answer";

export const ANSWER_RULES: AnswerRules = {
  can: [
    "Fill every standing answer below and every answer you saved on this page",
    'Answer all EEO questions (gender, race, Hispanic or Latino, veteran, disability) with "Prefer not to answer" or the closest decline option',
    "Tick standard consent boxes and type your full name in e-signature fields, listed in the review before you submit",
    "Tick Yes to text messages (SMS) about your application",
    "Upload the tailored resume and signed cover letter for that job",
    "Write free-text answers from your CV and profile only, never invented detail",
    "Log any question it could not answer here, so you answer it once",
  ],
  ask: [
    "Credit checks, arbitration agreements, non-competes",
    "Anything asking for payment, or an SSN",
    'Job-specific experience questions with no evidence in your CV ("5 years of Procore?")',
    "Salary numbers outside your saved floor and target",
    "Any question it has not seen before and has no saved answer for",
  ],
  never: [
    "Type your SSN, driver's license number, or other government ID numbers",
    "Create accounts or type passwords",
    "Click Submit, Send or Apply. You always make the final click",
    "Press Enter inside a form (Rippling submits on it)",
    "Opt into marketing emails or job alerts",
    "Guess an answer it does not have",
  ],
};

function yn(value: unknown): string {
  if (value === true) return "Yes";
  if (value === false) return "No";
  if (value === null || value === undefined) return "";
  return String(value);
}

interface ProfileScreenerMap {
  [key: string]: unknown;
}

interface ProfileApplicationDefaults {
  screener_answers?: ProfileScreenerMap;
  salary_answer?: { anchor?: unknown };
}

export interface TopicDefinition {
  id: string;
  label: string;
  re: RegExp;
  alias?: boolean;
  eeo?: boolean;
  from?: (screener: ProfileScreenerMap, defaults: ProfileApplicationDefaults) => string;
}

// Order matters: first match wins, so narrow patterns sit before broad ones.
export const TOPICS: readonly TopicDefinition[] = [
  {
    id: "work_auth",
    label: "Legally authorized to work in the US",
    re: /\bwithout\b(?:\s+(?!sponsorship\b)[\w'\u2019-]+){0,6}\s+(?:visa\s+)?sponsorship\b/i,
    alias: true,
  },
  {
    id: "sponsorship",
    label: "Visa sponsorship (H-1B or other), now or future",
    re: /sponsor|h-?1b|visa|immigration status/i,
    from: (s) => yn(s.requires_visa_sponsorship_now_or_future),
  },
  {
    id: "work_auth",
    label: "Legally authorized to work in the US",
    re: /authori[sz]ed to work|legal(ly)? (to )?work|eligib\w* to work|right to work|work authori[sz]ation/i,
    from: (s) => yn(s.legally_authorized_to_work_in_us),
  },
  {
    id: "citizen",
    label: "US citizen",
    re: /\bcitizen/i,
    from: (s) => yn(s.us_citizen),
  },
  { id: "hispanic", label: "Hispanic or Latino", re: /hispanic|latin[oax]/i, eeo: true },
  { id: "race", label: "Race or ethnicity", re: /\brace\b|ethnicit/i, eeo: true },
  { id: "gender", label: "Gender", re: /(?<!trans)gender|\bsex\b/i, eeo: true },
  { id: "veteran", label: "Protected veteran status", re: /veteran|military service/i, eeo: true },
  { id: "disability", label: "Disability status", re: /disabilit/i, eeo: true },
  {
    id: "orientation",
    label: "Sexual orientation or LGBTQ+",
    re: /sexual[- ]orientation|\blgbt|transgender|\b(?:your|gender) orientation\b|^\s*orientation\s*[:?]?\s*$/i,
    eeo: true,
  },
  {
    id: "eeo_any",
    label: "Voluntary EEO or self-identification questions",
    re: /demographic|self-identif|\beeo\b|equal (employment )?opportunity/i,
    eeo: true,
  },
  {
    id: "salary",
    label: "Desired salary",
    re: /salary|compensation expectation|desired (pay|comp)|pay expectation/i,
    from: (_s, d) => yn(d.salary_answer?.anchor),
  },
  {
    id: "age18",
    label: "18 or older",
    re: /18 (years|or older)|at least 18|over 18|legal age/i,
    from: (s) => yn(s.age_18_or_older),
  },
  {
    id: "relocate",
    label: "Willing to relocate",
    re: /relocat/i,
    from: (s) => yn(s.willing_to_relocate),
  },
  {
    id: "travel",
    label: "Willing to travel",
    re: /travel/i,
    from: (s) => yn(s.willing_to_travel),
  },
  {
    id: "start",
    label: "Earliest start date",
    re: /start date|when can you start|available to start|earliest start/i,
    from: (s) => yn(s.earliest_start),
  },
  {
    id: "background",
    label: "Consent to a background check",
    re: /background (check|screen)/i,
    from: (s) => yn(s.can_pass_background_check),
  },
  {
    id: "drug",
    label: "Willing to take a drug test",
    re: /drug (test|screen)/i,
    from: (s) => yn(s.willing_to_take_drug_test),
  },
  {
    id: "felony",
    label: "Felony convictions",
    re: /felon|convicted|conviction|criminal/i,
    from: (s) => yn(s.felony_convictions),
  },
  {
    id: "license",
    label: "Valid driver's license",
    re: /driver'?s? licen[cs]e|driving licen[cs]e/i,
    from: (s) => yn(s.has_valid_drivers_license),
  },
  {
    id: "transport",
    label: "Reliable transportation",
    re: /transportation/i,
    from: (s) => yn(s.reliable_transportation),
  },
  {
    id: "employed",
    label: "Currently employed",
    re: /currently employed|current(ly)? work/i,
    from: (s) => yn(s.currently_employed),
  },
  {
    id: "worked_here",
    label: "Worked for this company before",
    re: /(employed|worked) (by|for|at) .*before|previously (been )?(employed|worked)|former employee/i,
    from: (s) => yn(s.previously_worked_here),
  },
  {
    id: "heard",
    label: "How did you hear about this job",
    re: /how did you (hear|find|learn)|where did you (hear|find|see)|referral source/i,
    from: (s) => yn(s.how_did_you_hear),
  },
  {
    id: "pmp",
    label: "PMP certification",
    re: /\bpmp\b|project management professional/i,
    from: (s) => yn(s.pmp),
  },
  {
    id: "osha",
    label: "OSHA certification",
    re: /osha/i,
    from: (s) => yn(s.osha_30),
  },
  {
    id: "clearance",
    label: "Security clearance",
    re: /clearance/i,
    from: (s) => yn(s.security_clearance),
  },
  {
    id: "contract",
    label: "Open to contract or 1099 work",
    re: /1099|contract(or)? (role|work|basis|position)|independent contractor/i,
    from: (s) => yn(s.open_to_contract_1099),
  },
  {
    id: "marketing",
    label: "Marketing or job-alert opt-in",
    re: /marketing|job alert|newsletter|talent community/i,
    from: (s) => yn(s.marketing_or_job_alert_consent),
  },
  {
    id: "sms",
    label: "Text message (SMS) consent",
    re: /\bsms\b|text message|receive texts?\b|texts? (consent|opt)/i,
    from: (s) => yn(s.sms_consent),
  },
];

/**
 * Countries and regions other than the US. A work-authorization question that names one of
 * these without also naming the US (for example "authorized to work in Canada?") is not
 * answered by the US work-authorization default.
 */
const NON_US_PLACE_RE =
  /\b(?:canada|canadian|united kingdom|u\.?k\.?|britain|british|england|scotland|wales|ireland|irish|europe|european union|eu|eea|schengen|australia|australian|new zealand|mexico|mexican|germany|german|france|french|spain|spanish|italy|italian|netherlands|dutch|belgium|switzerland|swiss|austria|sweden|norway|denmark|finland|portugal|poland|india|indian|singapore|japan|japanese|china|chinese|hong kong|south korea|taiwan|philippines|malaysia|thailand|vietnam|indonesia|turkey|brazil|argentina|chile|colombia|south africa|israel|united arab emirates|uae|dubai|saudi arabia|qatar|costa rica|panama|guatemala|peru|ecuador|uruguay|nigeria|kenya|egypt|pakistan|bangladesh|morocco)\b/i;

/** US references. The bare abbreviation "US" is case-sensitive so the pronoun "us" never counts. */
const US_PLACE_RE =
  /\b[Uu]nited [Ss]tates\b|\b[Uu]\.[Ss]\.|\b[Uu]\.[Ss]\.[Aa]\.|\b[Uu][Ss][Aa]\b|\bUS\b|\b[Aa]merica(?:n)?\b/;

/** Questions about a past or present salary, which the desired-salary default must not answer. */
const CURRENT_OR_PAST_PAY_RE =
  /\b(?:current(?:ly)?|present|previous(?:ly)?|prior|last|former|most recent|recent|starting|ending|final)\b[^?]*\b(?:salary|salaries|compensation|pay|wage|wages|earnings|income)\b|\b(?:salary|compensation|pay|wage)\s+history\b|\b(?:salary|compensation|pay|wage)s?\s+(?:at|on|upon)\s+leaving\b/i;

/** Desired, expected, or target pay wording, which keeps a question on the desired-salary topic. */
const DESIRED_PAY_RE =
  /\b(?:desired|expect(?:ed|ations?)?|target|seeking|requested|requirements?|asking|looking for|hope|hoping)\b/i;

/** Driver's license number fields and license history questions, not "do you have a license". */
const LICENSE_DETAIL_RE =
  /\b(?:number|num)\b|\bno\.|#|\b(?:suspend(?:ed)?|suspensions?|revok(?:ed|e)|revocations?|restrict(?:ed|ion|ions)?|violations?|tickets?|infractions?|points|convict(?:ed|ions?)|dui|dwi|offen[cs]es?)\b/i;

function isOutsideTopic(topicId: string, text: string): boolean {
  if (topicId === "work_auth") {
    return NON_US_PLACE_RE.test(text) && !US_PLACE_RE.test(text);
  }
  if (topicId === "salary") {
    return CURRENT_OR_PAST_PAY_RE.test(text) && !DESIRED_PAY_RE.test(text);
  }
  if (topicId === "license") {
    return LICENSE_DETAIL_RE.test(text);
  }
  if (
    topicId === "orientation" &&
    !/sexual|lgbt|transgender/i.test(text) &&
    NOT_EEO_ORIENTATION_RE.test(text)
  ) {
    return true;
  }
  return false;
}

/** Onboarding, scheduling, and workspace-layout questions that only use "orientation" loosely. */
const NOT_EEO_ORIENTATION_RE =
  /\b(?:attend|onboarding|new[- ]hires?|orientation (?:session|week|day|program|class)|office|layout|desk|seating)\b/i;

export function topicOf(question: string): TopicDefinition | null {
  const text = String(question || "");
  const topic = TOPICS.find((t) => t.re.test(text)) ?? null;
  // A question that matched a topic but asks something that topic's standing answer
  // cannot answer (non-US work authorization, current or past pay, license number or
  // history, loose "orientation") is left for the user instead of guessed.
  if (topic && isOutsideTopic(topic.id, text)) return null;
  return topic;
}

const STOP_WORDS = new Set(
  "a an the of to in on for and or is are do does did you your have has with at by be this that what which any will would can our we us".split(
    " ",
  ),
);

function questionKey(topic: string | null, question: string): string {
  const rawKey = topic ? `topic:${topic}` : `q:${qKey(question)}`;
  if (rawKey.length <= MAX_KEY_LEN) return rawKey;
  return `${rawKey.slice(0, MAX_KEY_LEN - 17)}:${createHash("sha256").update(rawKey).digest("hex").slice(0, 16)}`;
}

export function qKey(question: string): string {
  return String(question || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0 && !STOP_WORDS.has(w))
    .join(" ");
}

function overlap(a: string, b: string): number {
  const setA = new Set(a.split(" ").filter(Boolean));
  const setB = new Set(b.split(" ").filter(Boolean));
  if (setA.size === 0 || setB.size === 0) return 0;
  let shared = 0;
  for (const word of setA) {
    if (setB.has(word)) shared += 1;
  }
  return shared / Math.max(setA.size, setB.size);
}

function isInsideRealRoot(realRoot: string, realTarget: string): boolean {
  try {
    const rootStats = statSync(realRoot, { bigint: true });
    if (rootStats.ino === 0n) return false;
    let current = realTarget;
    for (;;) {
      const stats = statSync(current, { bigint: true });
      if (stats.dev === rootStats.dev && stats.ino === rootStats.ino) return true;
      const parent = resolve(current, "..");
      if (parent === current) return false;
      current = parent;
    }
  } catch {
    return false;
  }
}

function readConfinedText(dataRoot: string, relativeParts: readonly string[]): string | null {
  try {
    const realRoot = realpathSync.native(dataRoot);
    const candidate = join(realRoot, ...relativeParts);
    const realCandidate = realpathSync.native(candidate);
    if (!isInsideRealRoot(realRoot, realCandidate)) return null;
    const stats = statSync(realCandidate);
    if (!stats.isFile() || stats.size > 2_000_000) return null;
    return readFileSync(realCandidate, "utf8");
  } catch {
    return null;
  }
}

function readProfileConfig(dataRoot: string): Record<string, unknown> {
  const text = readConfinedText(dataRoot, ["config", "profile.yml"]);
  if (text === null) return {};
  try {
    const parsed: unknown = parseYaml(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function standingAnswers(profile: Record<string, unknown>): StandingAnswer[] {
  const rawDefaults = profile.application_defaults;
  const defaults: ProfileApplicationDefaults =
    rawDefaults !== null && typeof rawDefaults === "object" && !Array.isArray(rawDefaults)
      ? (rawDefaults as ProfileApplicationDefaults)
      : {};
  const rawScreener = defaults.screener_answers;
  const screener: ProfileScreenerMap =
    rawScreener !== null && typeof rawScreener === "object" && !Array.isArray(rawScreener)
      ? rawScreener
      : {};

  const out: StandingAnswer[] = [];
  for (const topic of TOPICS) {
    if (topic.alias) continue;
    const answer = topic.eeo
      ? EEO_DECLINE_ANSWER
      : topic.from
        ? topic.from(screener, defaults)
        : "";
    if (!answer) continue;
    out.push({
      topic: topic.id,
      question: topic.label,
      answer,
      eeo: Boolean(topic.eeo),
    });
  }
  return out;
}

const cleanAnswerText = (value: unknown): string =>
  String(value ?? "")
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(yes|no)\.$/i, "$1");

const BLANK_RE = /^left blank\b|^needs \S+\b|not in \S+(?:'s)? files|^not recorded\.?$/i;

export interface ReportInput {
  num: number | null;
  slug: string;
  text: string;
}

export interface HarvestedQuestion {
  key: string;
  topic: string | null;
  question: string;
  wordings: string[];
  answers: { answer: string; count: number }[];
  blank: number;
  count: number;
  seen: { report: number | null; company: string; date: string | null }[];
}

/** Group every recorded application answer by question. Pure: takes [{ num, slug, text }]. */
export function harvestReports(reports: readonly ReportInput[]): HarvestedQuestion[] {
  interface Accumulator {
    key: string;
    topic: string | null;
    question: string;
    wordings: Set<string>;
    answers: Map<string, number>;
    blank: number;
    seen: { report: number | null; company: string; date: string | null }[];
  }

  const groups = new Map<string, Accumulator>();
  for (const report of reports) {
    let section;
    try {
      section = parseApplicationAnswersSection(report.text);
    } catch {
      continue;
    }
    if (!section) continue;

    const asRec = (entry: object): Record<string, unknown> => entry as Record<string, unknown>;
    const items: [unknown, unknown][] = [
      ...(section.selections ?? []).map((entry): [unknown, unknown] => {
        const x = asRec(entry);
        return [x.question, x.selection ?? x.answer];
      }),
      ...(section.freeText ?? []).map((entry): [unknown, unknown] => {
        const x = asRec(entry);
        return [x.question, x.answer];
      }),
      ...(section.fieldValues ?? [])
        .filter((entry) => {
          const x = asRec(entry);
          const cleaned = cleanAnswerText(x.answer ?? x.value);
          return cleaned === "" || BLANK_RE.test(cleaned);
        })
        .map((entry): [unknown, unknown] => {
          const x = asRec(entry);
          return [x.question ?? x.field, x.answer ?? x.value];
        }),
    ];

    for (const [qRaw, aRaw] of items) {
      const q = cleanAnswerText(qRaw).slice(0, MAX_SAVED_QUESTION_LEN);
      const a = cleanAnswerText(aRaw);
      if (!q) continue;
      const topic = topicOf(q);
      if (!topic && qKey(q) === "") continue;
      const key = questionKey(topic?.id ?? null, q);

      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          topic: topic?.id ?? null,
          question: topic ? topic.label : q,
          wordings: new Set<string>(),
          answers: new Map<string, number>(),
          blank: 0,
          seen: [],
        };
        groups.set(key, group);
      }
      group.wordings.add(q);
      if (!a || BLANK_RE.test(a)) {
        group.blank += 1;
      } else {
        const clipped = a.length > 90 ? `${a.slice(0, 87)}...` : a;
        group.answers.set(clipped, (group.answers.get(clipped) ?? 0) + 1);
      }
      group.seen.push({
        report: report.num,
        company: report.slug,
        date: section.date || null,
      });
    }
  }

  return [...groups.values()].map((g) => ({
    key: g.key,
    topic: g.topic,
    question: g.question,
    wordings: [...g.wordings].slice(0, 6),
    answers: [...g.answers.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([answer, count]) => ({ answer, count })),
    blank: g.blank,
    count: g.seen.length,
    seen: g.seen
      .sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")))
      .slice(0, 5),
  }));
}

export function readWorkspaceReports(dataRoot: string): ReportInput[] {
  let realRoot: string;
  let realDir: string;
  try {
    realRoot = realpathSync.native(dataRoot);
    const reportsDir = join(realRoot, "reports");
    realDir = realpathSync.native(reportsDir);
    if (!isInsideRealRoot(realRoot, realDir)) return [];
    if (!statSync(realDir).isDirectory()) return [];
  } catch {
    return [];
  }

  let names: string[];
  try {
    names = readdirSync(realDir)
      .filter((name) => name.endsWith(".md"))
      .sort();
  } catch {
    return [];
  }

  const out: ReportInput[] = [];
  for (const name of names) {
    try {
      const full = join(realDir, name);
      if (lstatSync(full).isSymbolicLink()) continue;
      const realFile = realpathSync.native(full);
      if (!isInsideRealRoot(realRoot, realFile)) continue;
      const stats = statSync(realFile);
      if (!stats.isFile() || stats.size > 2_000_000) continue;
      const text = readFileSync(realFile, "utf8");
      if (!text.includes("## Application Answers")) continue;
      const match = /^(\d+)-(.+?)-\d{4}-\d{2}-\d{2}\.md$/.exec(name);
      out.push({
        num: match ? Number(match[1]) : null,
        slug: match?.[2] ? match[2].replace(/-/g, " ") : name,
        text,
      });
    } catch {
      continue;
    }
  }
  return out;
}

interface AnswerRow {
  id: string;
  question: string;
  topic: string | null;
  answer: string;
  status: "saved" | "needed" | "review";
  source: "user" | "agent";
  where_json: string;
  updated_at: string;
}

function parseWhereJson(raw: string): AnswerWhere[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is Record<string, unknown> =>
          item !== null && typeof item === "object" && !Array.isArray(item),
      )
      .map((item) => ({
        row:
          typeof item.row === "number" && Number.isInteger(item.row) && item.row > 0
            ? item.row
            : null,
        company: typeof item.company === "string" ? item.company.slice(0, MAX_COMPANY_LEN) : null,
        date: typeof item.date === "string" ? item.date : "",
      }));
  } catch {
    return [];
  }
}

function rowToEntry(row: AnswerRow): AnswerEntry {
  return {
    id: row.id,
    question: row.question,
    topic: row.topic,
    answer: row.answer,
    status: row.status,
    source: row.source,
    where: parseWhereJson(row.where_json),
    at: row.updated_at,
  };
}

export function countOpenAnswers(db: Database): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM main.answer_entries WHERE status IN ('needed', 'review')`,
    )
    .get() as { count: number } | undefined;
  return row?.count ?? 0;
}

export function listAnswerEntries(db: Database): AnswerEntry[] {
  const rows = db
    .prepare(
      `SELECT id, question, topic, answer, status, source, where_json, updated_at
         FROM main.answer_entries
        ORDER BY updated_at DESC, id ASC`,
    )
    .all() as unknown as AnswerRow[];
  return rows.map(rowToEntry);
}

export function listHiddenAnswerKeys(db: Database): string[] {
  const rows = db
    .prepare(`SELECT key FROM main.answer_hidden_keys ORDER BY hidden_at ASC, key ASC`)
    .all() as unknown as { key: string }[];
  return rows.map((r) => r.key);
}

export function buildAnswerBank(db: Database, dataRoot: string): AnswerBankResponse {
  const entries = listAnswerEntries(db);
  const hiddenKeys = new Set(listHiddenAnswerKeys(db));
  const standing = standingAnswers(readProfileConfig(dataRoot));

  const covered = new Set<string>(standing.map((s) => `topic:${s.topic}`));
  const saved = entries.filter((e) => e.status === "saved");
  for (const entry of saved) {
    covered.add(questionKey(entry.topic, entry.question));
  }

  const learned: LearnedQuestion[] = harvestReports(readWorkspaceReports(dataRoot))
    .filter((g) => !hiddenKeys.has(g.key))
    .map((g) => ({
      ...g,
      covered: covered.has(g.key),
      mixed: g.answers.length > 1,
    }))
    .sort(
      (a, b) =>
        Number(a.covered) - Number(b.covered) ||
        b.blank - a.blank ||
        b.count - a.count ||
        a.question.localeCompare(b.question),
    );

  return {
    rules: ANSWER_RULES,
    standing,
    saved,
    needed: entries.filter((e) => e.status === "needed"),
    review: entries.filter((e) => e.status === "review"),
    learned,
  };
}

export type LookupResult =
  | { found: true; from: string; question: string; answer: string }
  | { found: false; suggestion?: string; note: string };

/** Best known answer for a question, for an agent filling a form. */
export function lookupAnswer(db: Database, dataRoot: string, question: string): LookupResult {
  const topic = topicOf(question);
  const entries = listAnswerEntries(db);
  const key = qKey(question);

  const exact = question.trim().toLowerCase();
  const pick = (status: "saved" | "review"): AnswerEntry | undefined =>
    entries
      .filter(
        (e) =>
          e.status === status &&
          ((topic !== null && e.topic === topic.id) ||
            (key === ""
              ? qKey(e.question) === "" && e.question.trim().toLowerCase() === exact
              : overlap(qKey(e.question), key) >= 0.6)),
      )
      .sort((a, b) => b.at.localeCompare(a.at))[0];

  const own = pick("saved");
  if (own) {
    return {
      found: true,
      from: "saved on dashboard",
      question: own.question,
      answer: own.answer,
    };
  }

  if (topic) {
    const standing = standingAnswers(readProfileConfig(dataRoot)).find((x) => x.topic === topic.id);
    if (standing) {
      return {
        found: true,
        from: topic.eeo ? "EEO rule: decline" : "config/profile.yml",
        question: standing.question,
        answer: standing.answer,
      };
    }
  }

  const suggestion = pick("review");
  if (suggestion) {
    return {
      found: false,
      suggestion: suggestion.answer,
      note: "Learned from a past form, not approved yet. Ask before using.",
    };
  }

  return {
    found: false,
    note: "No saved answer. Leave it blank and log it with `need`.",
  };
}

export interface ActionResult {
  ok: boolean;
  id?: string;
  status?: number;
  error?: string;
}

function normalizeText(value: unknown, maxLen: number): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, maxLen) : "";
}

function makeEntryId(): string {
  return `a${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
}

export function applyAnswerAction(
  db: Database,
  body: AnswerAction,
  options: { now?: () => Date } = {},
): ActionResult {
  const now = (options.now ? options.now() : new Date()).toISOString();

  switch (body.action) {
    case "save": {
      const answer = body.answer.trim().slice(0, MAX_ANSWER_LEN);
      if (!answer) {
        return { ok: false, status: 400, error: "Type an answer first." };
      }
      const question = normalizeText(body.question, MAX_SAVED_QUESTION_LEN);

      if (body.id) {
        const existing = db
          .prepare(
            `SELECT id, question, topic, answer, status, source, where_json, updated_at
               FROM main.answer_entries
              WHERE id = ?`,
          )
          .get(body.id) as AnswerRow | undefined;
        if (!existing) {
          return {
            ok: false,
            status: 404,
            error: "That question is gone. Refresh the page.",
          };
        }
        const nextQuestion = question || existing.question;
        const nextTopic = question ? (topicOf(question)?.id ?? null) : existing.topic;
        db.prepare(
          `UPDATE main.answer_entries
              SET question = ?, topic = ?, answer = ?, status = 'saved', updated_at = ?
            WHERE id = ?`,
        ).run(nextQuestion, nextTopic, answer, now, existing.id);
        return { ok: true, id: existing.id };
      }

      if (!question) {
        return { ok: false, status: 400, error: "Type the question first." };
      }
      const id = makeEntryId();
      const topic = topicOf(question)?.id ?? null;
      db.prepare(
        `INSERT INTO main.answer_entries
           (id, question, topic, answer, status, source, where_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'saved', 'user', '[]', ?, ?)`,
      ).run(id, question, topic, answer, now, now);
      return { ok: true, id };
    }

    case "delete": {
      const info = db.prepare(`DELETE FROM main.answer_entries WHERE id = ?`).run(body.id);
      if (info.changes === 0) {
        return { ok: false, status: 404, error: "Not found." };
      }
      return { ok: true };
    }

    case "hide": {
      const key = body.key.trim().slice(0, MAX_KEY_LEN);
      if (!key) {
        return { ok: false, status: 400, error: "key required" };
      }
      db.prepare(
        `INSERT OR IGNORE INTO main.answer_hidden_keys (key, hidden_at) VALUES (?, ?)`,
      ).run(key, now);
      return { ok: true };
    }

    case "need":
    case "learn": {
      const question = normalizeText(body.question, MAX_QUESTION_LEN);
      if (!question) {
        return { ok: false, status: 400, error: "question required" };
      }
      const answer = body.action === "learn" ? body.answer.trim().slice(0, MAX_ANSWER_LEN) : "";
      if (body.action === "learn" && !answer) {
        return { ok: false, status: 400, error: "answer required" };
      }

      const topic = topicOf(question)?.id ?? null;
      const key = qKey(question);
      const company = normalizeText(body.company, MAX_COMPANY_LEN);
      const rowNum =
        typeof body.row === "number" && Number.isInteger(body.row) && body.row > 0
          ? body.row
          : null;
      const whereAdd: AnswerWhere[] =
        rowNum !== null || company
          ? [{ row: rowNum, company: company || null, date: now.slice(0, 10) }]
          : [];

      const status = body.action === "learn" ? "review" : "needed";
      db.exec("BEGIN IMMEDIATE;");
      try {
        const openEntries = listAnswerEntries(db).filter((e) => e.status !== "saved");
        const normQ = question.toLowerCase();
        const existing = openEntries.find((e) => {
          if (topic !== null && e.topic === topic) return true;
          if (key !== "") return qKey(e.question) === key;
          return e.question.trim().toLowerCase() === normQ;
        });
        if (existing) {
          const mergedWhere = [...whereAdd, ...existing.where].slice(0, 10);
          const nextAnswer = answer || existing.answer;
          const nextStatus = answer ? status : existing.status;
          db.prepare(
            `UPDATE main.answer_entries
                SET answer = ?, status = ?, where_json = ?, updated_at = ?
              WHERE id = ?`,
          ).run(nextAnswer, nextStatus, JSON.stringify(mergedWhere), now, existing.id);
          db.exec("COMMIT;");
          return { ok: true, id: existing.id };
        }

        const id = makeEntryId();
        db.prepare(
          `INSERT INTO main.answer_entries
             (id, question, topic, answer, status, source, where_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'agent', ?, ?, ?)`,
        ).run(id, question, topic, answer, status, JSON.stringify(whereAdd), now, now);
        db.exec("COMMIT;");
        return { ok: true, id };
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK;");
        throw error;
      }
    }
  }
}
