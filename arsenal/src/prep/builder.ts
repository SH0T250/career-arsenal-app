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

/**
 * Hidden marker written after section 8 so later content a user adds below the
 * notes is never replaced by checklist or notes sync.
 */
export const PREP_NOTES_END_MARKER = "<!-- prep-notes-end -->";

/**
 * Hidden markers written before sections 7 and 8 so sync finds the generated sections even
 * when a source excerpt or the notes repeat a managed heading or the notes end marker.
 */
export const PREP_CHECKLIST_START_MARKER = "<!-- prep-checklist-start -->";
export const PREP_NOTES_START_MARKER = "<!-- prep-notes-start -->";

const PREP_MARKERS: ReadonlySet<string> = new Set([
  PREP_NOTES_END_MARKER,
  PREP_CHECKLIST_START_MARKER,
  PREP_NOTES_START_MARKER,
]);

function isPrepMarkerLine(line: string): boolean {
  return PREP_MARKERS.has(line.trim());
}

/** Removes prep marker lines from copied source text so excerpts cannot pose as managed sections. */
function stripPrepMarkerLines(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !isPrepMarkerLine(line))
    .join("\n");
}

const CHECKLIST_HEADING_RE = /^ {0,3}##\s+7\.\s+Prep [Cc]hecklist(?:\s+#+)?\s*$/;
const NOTES_HEADING_RE = /^ {0,3}##\s+8\.\s+Personal [Pp]rep [Nn]otes(?:\s+#+)?\s*$/;

interface FenceDelimiter {
  char: string;
  length: number;
  rest: string;
  indent: number;
}

function fenceDelimiter(line: string, allowListIndent = false): FenceDelimiter | null {
  const match = (allowListIndent ? /^ *(`{3,}|~{3,})(.*)$/ : /^ {0,3}(`{3,}|~{3,})(.*)$/).exec(
    line,
  );
  if (!match) return null;
  const run = match[1] ?? "";
  return {
    char: run[0] ?? "`",
    length: run.length,
    rest: match[2] ?? "",
    indent: line.length - line.trimStart().length,
  };
}

interface FenceTracker {
  inside: () => boolean;
  /** Returns true when the line opened or closed a fenced code block. */
  step: (line: string) => boolean;
  openFence: () => string | null;
}

/** Tracks CommonMark style fenced code blocks (backtick or tilde, any length of 3 or more). */
function makeFenceTracker(): FenceTracker {
  let open: FenceDelimiter | null = null;
  // Match the reader and the table of contents: a fence indented under a list item still counts.
  let listContext = false;
  return {
    inside: () => open !== null,
    openFence: () => (open ? open.char.repeat(open.length) : null),
    step: (line: string): boolean => {
      const fence = fenceDelimiter(line, listContext);
      let handled = false;
      if (fence) {
        if (open === null) {
          if (!(fence.char === "`" && fence.rest.includes("`"))) {
            open = fence;
            handled = true;
          }
        } else if (
          fence.char === open.char &&
          fence.length >= open.length &&
          fence.rest.trim() === "" &&
          // A closing fence may be indented up to 3 spaces, or up to 3 spaces more
          // than its opener when the opener is indented under a list item. A
          // delimiter indented 4 or more spaces after a top-level fence is code.
          fence.indent <= Math.max(3, open.indent + 3)
        ) {
          open = null;
          handled = true;
        }
      }
      // Comment lines are skipped by the reader and the table of contents before list context changes.
      if (open === null && !handled && !line.trim().startsWith("<!--")) {
        if (/^\s*([-*]|\d+[.)])\s+/.test(line)) listContext = true;
        else if (line.trim() !== "" && !/^\s/.test(line)) listContext = false;
      }
      return handled;
    },
  };
}

/**
 * Marks lines that sit inside an HTML comment, including comments that span
 * several lines. Headings and markers inside comments are not document structure.
 */
function htmlCommentLines(lines: readonly string[]): boolean[] {
  const hidden: boolean[] = [];
  const startedInside: boolean[] = [];
  let inComment = false;
  const fences = makeFenceTracker();
  for (const line of lines) {
    // Fence markers inside an HTML comment are hidden text, not code fences.
    if (inComment) {
      startedInside.push(true);
      if (line.includes("-->")) inComment = false;
      hidden.push(true);
      continue;
    }
    // Comment markers inside fenced code are literal text, not comments.
    if (fences.step(line) || fences.inside()) {
      hidden.push(false);
      startedInside.push(false);
      continue;
    }
    let i = 0;
    let lineHidden = inComment;
    startedInside.push(inComment);
    while (i < line.length) {
      if (inComment) {
        const end = line.indexOf("-->", i);
        if (end === -1) break;
        inComment = false;
        i = end + 3;
      } else {
        const start = line.indexOf("<!--", i);
        if (start === -1) break;
        // Only a comment that starts the line opens one, matching the reader and the table of contents.
        if (line.slice(0, start).trim() !== "") break;
        inComment = true;
        i = start + 4;
      }
    }
    // A line that opens a comment and has visible text before it still counts as visible.
    if (!lineHidden && line.trim().startsWith("<!--")) lineHidden = true;
    hidden.push(lineHidden);
  }
  htmlCommentStartedInside.set(hidden, startedInside);
  return hidden;
}

const htmlCommentStartedInside = new WeakMap<boolean[], boolean[]>();
const closedCommentCache = new WeakMap<boolean[], boolean[]>();

/**
 * Marks lines inside an HTML comment that is closed later in the document. A comment that is
 * never closed does not hide later sections from the boundary scans, so content below it is kept.
 */
function closedCommentLines(lines: readonly string[], hidden: boolean[]): boolean[] {
  const cached = closedCommentCache.get(hidden);
  if (cached) return cached;
  const closed = hidden.map(() => false);
  let openAt = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (hidden[i] !== true) {
      openAt = -1;
      continue;
    }
    if (openAt === -1) openAt = i;
    // A managed marker is itself a comment, but it is document structure, so it does not
    // close a comment that the user left open above it.
    if (i !== openAt && isPrepMarkerLine(lines[i] ?? "")) continue;
    if ((lines[i] ?? "").includes("-->")) {
      for (let k = openAt; k <= i; k += 1) closed[k] = hidden[k] === true;
      openAt = -1;
    }
  }
  closedCommentCache.set(hidden, closed);
  return closed;
}

/** True when the line was already inside an HTML comment before it began. */
function lineStartedInsideComment(hidden: boolean[], index: number): boolean {
  return htmlCommentStartedInside.get(hidden)?.[index] === true;
}

/**
 * Marks marker lines that sit inside a closed fenced code block, where they are an example
 * rather than a boundary. A fence left open to the end of the file does not count, so an
 * unclosed fence above the real marker can never hide the boundary.
 */
function markerLinesInClosedFences(lines: readonly string[]): boolean[] {
  const result = lines.map(() => false);
  const fences = makeFenceTracker();
  const comments = htmlCommentLines(lines);
  let openedAt = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (comments[i] === true) continue;
    const wasInside = fences.inside();
    const delimiter = fences.step(lines[i] ?? "");
    if (!wasInside && delimiter && fences.inside()) openedAt = i;
    if (wasInside && delimiter && !fences.inside()) {
      for (let k = openedAt + 1; k < i; k += 1) {
        if (isPrepMarkerLine(lines[k] ?? "")) result[k] = true;
      }
    }
  }
  return result;
}

/**
 * Marks lines inside a fenced code block that is closed later. A fence that is never
 * closed does not hide later headings from the section boundary scans, so an appendix
 * below a stray open fence, or below an indented delimiter that does not close a
 * top-level fence, is kept.
 */
function linesInsideClosedFences(lines: readonly string[]): boolean[] {
  const inside = lines.map(() => false);
  const fences = makeFenceTracker();
  const comments = htmlCommentLines(lines);
  let openedAt = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (comments[i] === true) continue;
    const wasInside = fences.inside();
    const delimiter = fences.step(lines[i] ?? "");
    if (!wasInside && delimiter && fences.inside()) openedAt = i;
    if (wasInside && delimiter && !fences.inside()) {
      for (let k = openedAt + 1; k < i; k += 1) inside[k] = comments[k] !== true;
      openedAt = -1;
    }
  }
  return inside;
}

/** Visible text after the last closing comment marker on a line, or null when there is none. */
function visibleTextAfterComment(line: string): string | null {
  const end = line.lastIndexOf("-->");
  if (end === -1) return null;
  const tail = line.slice(end + 3).trim();
  return tail === "" ? null : tail;
}

function findHeadingsOutsideFences(lines: readonly string[], headingRe: RegExp): number[] {
  const found: number[] = [];
  const fences = makeFenceTracker();
  const comments = htmlCommentLines(lines);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    // Fence markers inside an HTML comment are hidden text.
    if (comments[i] === true) continue;
    if (fences.step(line)) continue;
    // Headings inside any open fence, closed later or not, never start a managed section.
    if (!fences.inside() && headingRe.test(line)) found.push(i);
  }
  return found;
}

function trimBlankEdges(lines: readonly string[]): string[] {
  let a = 0;
  let b = lines.length;
  while (a < b && (lines[a] ?? "").trim() === "") a += 1;
  while (b > a && (lines[b - 1] ?? "").trim() === "") b -= 1;
  return lines.slice(a, b);
}

/** Joins document parts with exactly one blank line between them, leaving each part untouched. */
function joinParts(parts: ReadonlyArray<readonly string[]>): string {
  const kept = parts.filter((part) => part.length > 0).map((part) => part.join("\n"));
  return `${kept.join("\n\n")}\n`;
}

/** Returns the closing fence line when the excerpt ends inside an open code fence. */
function unclosedFenceCloser(text: string): string | null {
  const fences = makeFenceTracker();
  for (const line of text.split("\n")) fences.step(line);
  return fences.openFence();
}

/** True when the text ends inside an HTML comment that was never closed. */
function endsInsideHtmlComment(text: string): boolean {
  let inComment = false;
  const fences = makeFenceTracker();
  for (const rawLine of text.split("\n")) {
    let line = rawLine;
    if (inComment) {
      const end = line.indexOf("-->");
      if (end === -1) continue;
      inComment = false;
      // Text after the closing marker is read like a new line, and it can open another comment.
      line = line.slice(end + 3);
      if (line.trim() === "") continue;
    }
    // Comment markers inside fenced code are literal text.
    if (fences.step(line) || fences.inside()) continue;
    let i = 0;
    while (i < line.length) {
      if (inComment) {
        const end = line.indexOf("-->", i);
        if (end === -1) break;
        inComment = false;
        i = end + 3;
      } else {
        const start = line.indexOf("<!--", i);
        if (start === -1) break;
        // Only a comment that starts the line opens one, matching the reader.
        if (line.slice(i, start).trim() !== "") break;
        inComment = true;
        i = start + 4;
      }
    }
  }
  return inComment;
}

/**
 * Closes a code fence or HTML comment that the excerpt leaves open, so the
 * sections that follow the excerpt are not swallowed by it.
 */
function closeOpenExcerptBlocks(text: string): string {
  const fenceCloser = unclosedFenceCloser(text);
  const closed = fenceCloser === null ? text : `${text}\n${fenceCloser}`;
  return endsInsideHtmlComment(closed) ? `${closed}\n-->` : closed;
}

function truncateBlock(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) {
    return closeOpenExcerptBlocks(normalized);
  }
  const cut = normalized.slice(0, maxChars).trimEnd();
  return `${closeOpenExcerptBlocks(cut)}\n\n*(Excerpt truncated for quick reading.)*`;
}

function extractReportHighlights(reportText: string): string[] {
  const lines = reportText.replace(/\r\n/g, "\n").split("\n");
  const bullets: string[] = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || isPrepMarkerLine(trimmed)) continue;
    if (/^[-*]\s+/.test(trimmed) || /^#{2,3}\s+/.test(trimmed)) {
      bullets.push(trimmed);
      if (bullets.length >= 18) break;
    }
  }
  if (bullets.length > 0) return bullets;
  return [truncateBlock(stripPrepMarkerLines(redactContacts(reportText)), 1800)];
}

/**
 * Formats sections 7 (Prep checklist) and 8 (Personal prep notes) from committed state.
 */
export function renderDynamicPrepSections(
  checklist: readonly PrepChecklistItem[],
  customNotes: string,
): { checklistSection: string; notesSection: string } {
  const checklistLines = [PREP_CHECKLIST_START_MARKER, "## 7. Prep checklist", ""];
  for (const item of checklist) {
    checklistLines.push(`- [${item.done ? "x" : " "}] ${cleanLine(item.label)}`);
  }
  const notesBody = customNotes
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !isPrepMarkerLine(line))
    .join("\n")
    .trim();
  const notesText =
    notesBody ||
    "Use the notes panel in the prep reader to capture interviewer names, talking points, and follow-up reminders.";
  const notesCloser = unclosedFenceCloser(notesText);
  const notesLines = [
    PREP_NOTES_START_MARKER,
    "## 8. Personal prep notes",
    "",
    notesText,
    ...(notesCloser === null ? [] : [notesCloser]),
    "",
    PREP_NOTES_END_MARKER,
  ];
  return {
    checklistSection: checklistLines.join("\n"),
    notesSection: notesLines.join("\n"),
  };
}

interface ManagedSpan {
  start: number;
  end: number;
  replacement: string[];
}

/**
 * Updates sections 7 and 8 inside an existing markdown document while preserving
 * all other user-edited sections. Headings inside fenced code blocks are ignored,
 * section 8 ends at its end marker (or the end of the file for older packs without
 * one), notes that contain "## " lines are replaced whole, and missing managed
 * sections are restored. Content outside the managed sections is never rewritten.
 */
export function syncChecklistAndNotesInMarkdown(
  markdown: string,
  checklist: readonly PrepChecklistItem[],
  customNotes: string,
): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const { checklistSection, notesSection } = renderDynamicPrepSections(checklist, customNotes);
  const checklistLines = checklistSection.split("\n");
  const notesLines = notesSection.split("\n");

  const commentLines = htmlCommentLines(lines);
  const closedComments = closedCommentLines(lines, commentLines);
  const closedFenceMarkers = markerLinesInClosedFences(lines);
  const closedFences = linesInsideClosedFences(lines);
  const markerLines = (markerText: string): number[] => {
    const exact: number[] = [];
    const visible: number[] = [];
    for (let k = 0; k < lines.length; k += 1) {
      if ((lines[k] ?? "").trim() !== markerText) continue;
      if (closedFenceMarkers[k] === true) continue;
      exact.push(k);
      // Marker lines are HTML comments themselves, so only treat a marker as hidden
      // when an earlier line already opened a comment around it.
      if (!lineStartedInsideComment(commentLines, k)) visible.push(k);
    }
    // Notes such as "<!-- draft" can leave the real end marker inside an unclosed
    // comment. If every marker of this kind is hidden, keep the exact marker lines
    // so the boundary is not lost and content after it is not deleted.
    return visible.length > 0 ? visible : exact;
  };
  const checklistStarts = markerLines(PREP_CHECKLIST_START_MARKER);
  const notesStarts = markerLines(PREP_NOTES_START_MARKER);
  const notesEnds = markerLines(PREP_NOTES_END_MARKER);

  let start7 = -1;
  let end7 = lines.length;
  let start8 = -1;
  let end8: number;

  if (notesStarts.length > 0 && notesEnds.some((k) => k > (notesStarts[0] ?? 0))) {
    // Marked pack: the managed sections are delimited by their own markers, so headings or
    // marker text repeated in excerpts or notes can never move a boundary.
    start8 = notesStarts[notesStarts.length - 1] ?? -1;
    end8 = notesEnds.find((k) => k > start8) ?? lines.length;
    if (end8 !== lines.length) end8 += 1;
    const before = checklistStarts.filter((k) => k < start8);
    if (before.length > 0) {
      start7 = before[before.length - 1] ?? -1;
      // Stop at the notes start marker, unless an earlier heading (for example a section a
      // user placed between the checklist and the notes) ends the checklist first.
      end7 = start8;
      const fences = makeFenceTracker();
      let passedChecklistHeading = false;
      for (let k = start7 + 1; k < start8; k += 1) {
        const line = lines[k] ?? "";
        if (isPrepMarkerLine(line)) {
          end7 = k;
          break;
        }
        // Lines inside an HTML comment are hidden text, not fences or section boundaries.
        // Visible text after a closing comment marker on the same line still counts.
        if (closedComments[k] === true) {
          const tail = visibleTextAfterComment(line);
          if (tail !== null && /^#{1,6}\s+/.test(tail)) {
            if (!passedChecklistHeading && CHECKLIST_HEADING_RE.test(tail)) {
              passedChecklistHeading = true;
            } else {
              end7 = k;
              break;
            }
          }
          continue;
        }
        if (fences.step(line)) continue;
        if ((!fences.inside() || closedFences[k] !== true) && /^ {0,3}#{1,6}\s+/.test(line)) {
          // The checklist's own heading directly follows its start marker.
          if (!passedChecklistHeading && CHECKLIST_HEADING_RE.test(line)) {
            passedChecklistHeading = true;
            continue;
          }
          end7 = k;
          break;
        }
      }
    } else {
      const after = checklistStarts.filter((k) => k > start8);
      if (after.length > 0) {
        start7 = after[0] ?? -1;
        // Older layout with the checklist below the notes: keep sections that follow it.
        const fences = makeFenceTracker();
        let passedChecklistHeading = false;
        for (let k = start7 + 1; k < lines.length; k += 1) {
          const line = lines[k] ?? "";
          if (isPrepMarkerLine(line)) {
            end7 = k;
            break;
          }
          // Lines inside an HTML comment are hidden text, not fences or section boundaries.
          // Visible text after a closing comment marker on the same line still counts.
          if (closedComments[k] === true) {
            const tail = visibleTextAfterComment(line);
            if (tail !== null && /^#{1,6}\s+/.test(tail)) {
              if (!passedChecklistHeading && CHECKLIST_HEADING_RE.test(tail)) {
                passedChecklistHeading = true;
              } else {
                end7 = k;
                break;
              }
            }
            continue;
          }
          if (fences.step(line)) continue;
          if ((!fences.inside() || closedFences[k] !== true) && /^ {0,3}#{1,6}\s+/.test(line)) {
            if (!passedChecklistHeading && CHECKLIST_HEADING_RE.test(line)) {
              passedChecklistHeading = true;
              continue;
            }
            end7 = k;
            break;
          }
        }
      }
    }
  } else {
    const notesHeadings = findHeadingsOutsideFences(lines, NOTES_HEADING_RE);
    const checklistHeadings = findHeadingsOutsideFences(lines, CHECKLIST_HEADING_RE);

    // The generated notes section is the one closed by the notes end marker. Source excerpts
    // copied into earlier sections (for example a linked report) can repeat the notes heading,
    // so when a marker exists the managed notes start at the last notes heading above it.
    // Packs built before the start markers existed. The real notes end marker is the last one,
    // because copied source excerpts can repeat the marker line earlier in the pack.
    let marker = -1;
    for (let i = lines.length - 1; i > (notesHeadings[0] ?? -1); i -= 1) {
      if (closedFenceMarkers[i] === true) continue;
      if (
        (lines[i] ?? "").trim() === PREP_NOTES_END_MARKER &&
        !lineStartedInsideComment(commentLines, i)
      ) {
        marker = i;
        break;
      }
    }
    if (marker === -1) {
      // Every end marker sits inside an unclosed comment opened in the notes.
      // The first exact marker after the notes heading is the generated boundary.
      for (let i = (notesHeadings[0] ?? -1) + 1; i < lines.length; i += 1) {
        if (closedFenceMarkers[i] === true) continue;
        if ((lines[i] ?? "").trim() === PREP_NOTES_END_MARKER) {
          marker = i;
          break;
        }
      }
    }
    const heads = [
      ...notesHeadings.map((i) => ({ i, notes: true })),
      ...checklistHeadings.map((i) => ({ i, notes: false })),
    ]
      .filter((h) => marker === -1 || h.i < marker)
      .sort((a, b) => a.i - b.i);
    start8 = -1;
    let lastChecklist = -1;
    let firstNotes = -1;
    let checklistBeforeNotes = -1;
    for (const h of heads) {
      if (h.notes) {
        if (firstNotes === -1) firstNotes = h.i;
        if (start8 === -1 && lastChecklist !== -1) {
          // Generated order is checklist then notes: the managed notes are the first notes
          // heading after a checklist heading, so notes text repeating the heading is ignored.
          start8 = h.i;
          checklistBeforeNotes = lastChecklist;
        }
      } else {
        lastChecklist = h.i;
      }
    }
    if (start8 !== -1) {
      start7 = checklistBeforeNotes;
    } else if (firstNotes !== -1) {
      // Older layout with the notes above the checklist, or a pack without a checklist heading.
      start8 = firstNotes;
      // The checklist can sit below the notes end marker when the notes come first.
      // A checklist heading after that marker is managed only when no other section
      // heading sits between the marker and it, so an appendix heading is left alone.
      start7 =
        checklistHeadings.find((i) => {
          if (i <= firstNotes) return false;
          if (marker === -1 || i < marker) return true;
          const fences = makeFenceTracker();
          for (let k = marker + 1; k < i; k += 1) {
            const line = lines[k] ?? "";
            // Lines inside an HTML comment are hidden text, not fences or section boundaries.
            if (closedComments[k] === true) continue;
            if (fences.step(line)) continue;
            if (
              (!fences.inside() || closedFences[k] !== true) &&
              commentLines[k] !== true &&
              /^ {0,3}#{1,6}\s+/.test(line)
            )
              return false;
          }
          return true;
        }) ?? -1;
    } else {
      start7 = lastChecklist;
    }

    end8 = lines.length;
    if (start8 !== -1) {
      // The marker is matched even inside a fence, so a fence left open above it can never
      // hide the boundary and cause content below the notes to be replaced.
      if (marker !== -1) {
        end8 = marker + 1;
      } else if (start7 > start8) {
        // Older pack whose notes heading sits above the checklist: stop at section 7.
        end8 = start7;
      }
    }

    end7 = lines.length;
    if (start7 !== -1) {
      if (start8 > start7) end7 = start8;
      const fences = makeFenceTracker();
      for (let i = start7 + 1; i < end7; i += 1) {
        const line = lines[i] ?? "";
        // The notes end marker always closes section 7, even when an open fence hides later headings.
        if (
          line.trim() === PREP_NOTES_END_MARKER &&
          (i === marker || !lineStartedInsideComment(commentLines, i))
        ) {
          end7 = i + 1;
          break;
        }
        // Lines inside an HTML comment are hidden text, not fences or section boundaries.
        if (closedComments[i] === true) continue;
        if (fences.step(line)) continue;
        if ((!fences.inside() || closedFences[i] !== true) && /^ {0,3}#{1,2}\s+/.test(line)) {
          end7 = i;
          break;
        }
      }
    }
  }

  const spans: ManagedSpan[] = [];
  if (start7 !== -1) spans.push({ start: start7, end: end7, replacement: checklistLines });
  if (start8 !== -1) spans.push({ start: start8, end: end8, replacement: notesLines });
  spans.sort((a, b) => a.start - b.start);

  const parts: string[][] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    parts.push(trimBlankEdges(lines.slice(cursor, span.start)));
    parts.push(span.replacement);
    cursor = span.end;
  }
  parts.push(trimBlankEdges(lines.slice(cursor)));

  if (start7 === -1 || start8 === -1) {
    // Close a fence the user left open so restored sections are not swallowed by it.
    const tailFences = makeFenceTracker();
    const tailLines = parts.flat();
    const tailComments = htmlCommentLines(tailLines);
    for (let i = 0; i < tailLines.length; i += 1) {
      if (tailComments[i] === true) continue;
      tailFences.step(tailLines[i] ?? "");
    }
    const closer = tailFences.openFence();
    if (closer !== null) parts.push([closer]);
  }
  if (start7 === -1) {
    const idx8 = start8 === -1 ? -1 : parts.indexOf(notesLines);
    if (idx8 !== -1) parts.splice(idx8, 0, checklistLines);
    else parts.push(checklistLines);
  }
  if (start8 === -1) parts.push(notesLines);
  return joinParts(parts);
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
    sections.push(truncateBlock(stripPrepMarkerLines(redactContacts(jdText)), 3200));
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
    sections.push(truncateBlock(stripPrepMarkerLines(redactContacts(storyBankText)), 2400));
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
