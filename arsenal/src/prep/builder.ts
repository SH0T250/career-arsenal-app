import { redactContacts, safeExternalUrl } from "./markdown.ts";
import type { PrepChecklistItem } from "./schema.ts";

export interface PrepApplicationInput {
  id: string;
  num: number;
  company: string;
  role: string;
  location: string;
  url: string;
  scoreText: string;
  statusRaw: string;
  appliedDate: string | null;
  notes: string;
  reportFile: string | null;
  reportText: string | null;
}

export interface PrepInterviewInput {
  id: string;
  round: string;
  interviewDate: string;
  interviewTime: string | null;
  durationMinutes: number | null;
  location: string;
  meetingUrl: string | null;
  outcome: string;
  notes: string;
}

export interface PrepAnswerInput {
  question: string;
  topic: string | null;
  answer: string;
}

export interface BuildPrepMarkdownInput {
  application: PrepApplicationInput;
  interviews: readonly PrepInterviewInput[];
  answers: readonly PrepAnswerInput[];
  jdText: string | null;
  storyBankText: string | null;
  profileHighlights: readonly string[];
  checklist: readonly PrepChecklistItem[];
  customNotes: string;
  builtAtIso: string;
}

export interface BuiltPrepPack {
  markdown: string;
  sources: string[];
}

function cleanLine(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeTableCell(text: string): string {
  return cleanLine(text).replace(/\|/g, "\\|");
}

function formatMarkdownUrl(url: string): string {
  return url.replace(/\)/g, "%29");
}

function formatOutcome(outcome: string): string {
  switch (outcome) {
    case "scheduled":
      return "Scheduled";
    case "awaiting_outcome":
      return "Awaiting outcome";
    case "passed":
      return "Passed";
    case "rejected":
      return "Rejected";
    case "cancelled":
      return "Cancelled";
    default:
      return "Logged";
  }
}

function truncateBlock(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars).trimEnd()}\n\n*(Excerpt truncated for quick reading.)*`;
}

function extractReportHighlights(reportText: string): string[] {
  const lines = reportText.replace(/\r\n/g, "\n").split("\n");
  const bullets: string[] = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^[-*]\s+/.test(trimmed) || /^#{2,3}\s+/.test(trimmed)) {
      bullets.push(trimmed);
      if (bullets.length >= 18) break;
    }
  }
  if (bullets.length > 0) return bullets;
  return [truncateBlock(redactContacts(reportText), 1800)];
}

/**
 * Formats sections 7 (Prep checklist) and 8 (Personal prep notes) from committed state.
 */
export function renderDynamicPrepSections(
  checklist: readonly PrepChecklistItem[],
  customNotes: string,
): { checklistSection: string; notesSection: string } {
  const checklistLines = ["## 7. Prep checklist", ""];
  for (const item of checklist) {
    checklistLines.push(`- [${item.done ? "x" : " "}] ${cleanLine(item.label)}`);
  }
  const notesBody = customNotes.replace(/\r\n/g, "\n").trim();
  const notesLines = [
    "## 8. Personal prep notes",
    "",
    notesBody ||
      "Use the notes panel in the prep reader to capture interviewer names, talking points, and follow-up reminders.",
  ];
  return {
    checklistSection: checklistLines.join("\n"),
    notesSection: notesLines.join("\n"),
  };
}

/**
 * Updates sections 7 and 8 inside an existing markdown document while preserving
 * all other user-edited sections.
 */
export function syncChecklistAndNotesInMarkdown(
  markdown: string,
  checklist: readonly PrepChecklistItem[],
  customNotes: string,
): string {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const { checklistSection, notesSection } = renderDynamicPrepSections(checklist, customNotes);

  const replaceSection = (
    doc: string,
    headingRe: RegExp,
    replacement: string,
    toEndOfFile: boolean,
  ): string => {
    const lines = doc.split("\n");
    let inFence = false;
    let start = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (!inFence && headingRe.test(line)) {
        start = i;
        break;
      }
    }
    if (start === -1) return doc;
    let end = lines.length;
    if (!toEndOfFile) {
      inFence = false;
      for (let i = start + 1; i < lines.length; i += 1) {
        const line = lines[i] ?? "";
        if (/^\s*```/.test(line)) {
          inFence = !inFence;
          continue;
        }
        if (!inFence && /^##\s+/.test(line)) {
          end = i;
          break;
        }
      }
    }
    const before = lines.slice(0, start);
    const after = lines.slice(end);
    return [...before, replacement, "", ...after].join("\n").replace(/\n{3,}/g, "\n\n");
  };

  let out = replaceSection(
    normalized,
    /^##\s+7\.\s+Prep [Cc]hecklist\s*$/,
    checklistSection,
    false,
  );
  // Section 8 is always last in generated packs, so replacing to EOF avoids splitting on ## lines inside notes.
  out = replaceSection(out, /^##\s+8\.\s+Personal [Pp]rep [Nn]otes\s*$/, notesSection, true);
  return out.endsWith("\n") ? out : `${out}\n`;
}

/**
 * Compiles a local-first Interview prep pack in Markdown from workspace data.
 * Requires no external API keys, credits, or network requests.
 */
export function buildPrepMarkdown(input: BuildPrepMarkdownInput): BuiltPrepPack {
  const { application, interviews, answers, jdText, storyBankText, profileHighlights, checklist } =
    input;
  const sources: string[] = ["Application tracker"];
  const builtDate = input.builtAtIso.slice(0, 10);
  const safePosting = safeExternalUrl(application.url);

  const sections: string[] = [];

  // Title
  sections.push(`# Interview prep pack: ${cleanLine(application.company)}`);
  sections.push(`**Role:** ${cleanLine(application.role)}`);
  sections.push(`**Prepared:** ${builtDate}`);
  sections.push("");

  // 1. Cheat sheet & role snapshot
  sections.push("## 1. Role and logistics cheat sheet");
  sections.push("");
  sections.push("| Field | Details |");
  sections.push("| --- | --- |");
  sections.push(`| Company | ${escapeTableCell(application.company)} |`);
  sections.push(`| Role | ${escapeTableCell(application.role)} |`);
  sections.push(`| Location | ${escapeTableCell(application.location || "Not listed")} |`);
  sections.push(`| Status | ${escapeTableCell(application.statusRaw || "Active")} |`);
  sections.push(`| Score | ${escapeTableCell(application.scoreText || "Not scored")} |`);
  sections.push(`| Applied date | ${escapeTableCell(application.appliedDate || "Not recorded")} |`);
  if (safePosting) {
    sections.push(`| Posting | [Open job posting](${formatMarkdownUrl(safePosting)}) |`);
  }
  sections.push("");
  if (application.notes.trim()) {
    sections.push(`**Tracker notes:** ${cleanLine(redactContacts(application.notes))}`);
    sections.push("");
  }

  // 2. Interview schedule & plan
  sections.push("## 2. Interview plan and schedule");
  sections.push("");
  if (interviews.length > 0) {
    sources.push("Interviews schedule");
    for (const iv of interviews) {
      const timePart = iv.interviewTime ? ` at ${iv.interviewTime}` : "";
      const durPart = iv.durationMinutes ? ` (${iv.durationMinutes} min)` : "";
      sections.push(
        `### ${cleanLine(iv.round || "Interview round")} (${formatOutcome(iv.outcome)})`,
      );
      sections.push(`- **Date:** ${iv.interviewDate}${timePart}${durPart}`);
      if (iv.location.trim()) {
        sections.push(`- **Location or format:** ${cleanLine(iv.location)}`);
      }
      const safeMeet = iv.meetingUrl ? safeExternalUrl(iv.meetingUrl) : null;
      if (safeMeet) {
        sections.push(`- **Meeting link:** [Join meeting](${formatMarkdownUrl(safeMeet)})`);
      }
      if (iv.notes.trim()) {
        sections.push(`- **Round notes:** ${cleanLine(redactContacts(iv.notes))}`);
      }
      sections.push("");
    }
  } else {
    sections.push(
      "No interview round is logged for this application yet. Add one on the Interviews page and rebuild this pack to include round details.",
    );
    sections.push("");
  }

  // 3. Evaluation and fit highlights
  sections.push("## 3. Evaluation and fit highlights");
  sections.push("");
  if (application.reportText && application.reportText.trim()) {
    sources.push("Evaluation report");
    const highlights = extractReportHighlights(redactContacts(application.reportText));
    sections.push(highlights.join("\n"));
    sections.push("");
  } else {
    sections.push(
      "No local evaluation report is linked to this application yet. Focus on matching your top achievements directly to the role requirements below.",
    );
    sections.push("");
  }

  if (profileHighlights.length > 0) {
    sources.push("Profile configuration");
    sections.push("### Target positioning");
    for (const item of profileHighlights) {
      sections.push(`- ${cleanLine(redactContacts(item))}`);
    }
    sections.push("");
  }

  // 4. Job description snapshot
  sections.push("## 4. Job description snapshot");
  sections.push("");
  if (jdText && jdText.trim()) {
    sources.push("Archived job description");
    sections.push(truncateBlock(redactContacts(jdText), 3200));
    sections.push("");
  } else {
    sections.push(
      "No archived job description file was found in `jds/` for this role. Save a copy of the posting before the interview so you can reference exact terminology.",
    );
    sections.push("");
  }

  // 5. Story bank and saved answers
  sections.push("## 5. Story bank and saved answers");
  sections.push("");
  if (storyBankText && storyBankText.trim()) {
    sources.push("Story bank");
    sections.push("### From your story bank");
    sections.push(truncateBlock(redactContacts(storyBankText), 2400));
    sections.push("");
  }
  if (answers.length > 0) {
    sources.push("Answer bank");
    sections.push("### Relevant saved answers");
    for (const entry of answers.slice(0, 6)) {
      const topicPrefix = entry.topic ? `[${cleanLine(redactContacts(entry.topic))}] ` : "";
      sections.push(
        `- **${topicPrefix}${cleanLine(redactContacts(entry.question))}**: ${cleanLine(redactContacts(entry.answer))}`,
      );
    }
    sections.push("");
  }
  if ((!storyBankText || !storyBankText.trim()) && answers.length === 0) {
    sections.push(
      "Add saved answers on the Answers page or create `interview-prep/story-bank.md` in your workspace to pull your strongest examples into future packs.",
    );
    sections.push("");
  }

  // 6. Likely questions and questions to ask
  sections.push("## 6. Likely questions and questions to ask");
  sections.push("");
  sections.push("### High-probability prompts");
  sections.push(
    `- Walk me through your background and why ${cleanLine(application.role)} at ${cleanLine(application.company)} fits your next step.`,
  );
  sections.push(
    "- Describe a complex project where scope, timeline, or stakeholders shifted midstream and how you kept delivery on track.",
  );
  sections.push(
    "- Tell me about a disagreement with a teammate or manager and how you resolved it with data and clear trade-offs.",
  );
  sections.push("- What would your first 30, 60, and 90 days look like in this role?");
  sections.push("");
  sections.push("### Strong questions to ask the interviewer");
  sections.push(
    "- What is the single most important outcome you want the person in this role to deliver in the first six months?",
  );
  sections.push("- What is the biggest bottleneck the team is working through right now?");
  sections.push(
    "- How does the team measure success and communicate trade-offs across stakeholders?",
  );
  sections.push("- What does the rest of the interview process and timeline look like from here?");
  sections.push("");

  // 7 & 8. Dynamic checklist + notes
  const { checklistSection, notesSection } = renderDynamicPrepSections(
    checklist,
    input.customNotes,
  );
  sections.push(checklistSection);
  sections.push("");
  sections.push(notesSection);
  sections.push("");

  return {
    markdown: sections.join("\n"),
    sources,
  };
}
