import type { KnownEngineFailure } from "./known-engine-failures.ts";

/**
 * The engine runs every web unit test in one child and stops that child after
 * 3 minutes. That timeout is accepted only when the recap names that batch
 * alone. A listed environment failure is accepted only when the same file's
 * error text contains that entry's signature on that operating system.
 * Any other failure fails the job.
 */
const WEB_BATCH = "web pdf write-scope unit suites failed";
const TIMEOUT_SIGNAL = /\(killed:[^)]*\)|signal SIGTERM|ETIMEDOUT/;

export interface EngineSuiteOptions {
  platform: NodeJS.Platform;
  known: readonly KnownEngineFailure[];
}

interface RecapItem {
  file: string;
  details: string[];
}

function normalizePath(value: string): string {
  return value.replaceAll("\\", "/");
}

function recapItems(block: string): RecapItem[] {
  const items: RecapItem[] = [];
  for (const raw of block.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("•")) {
      items.push({ file: line.slice(1).trim(), details: [] });
      continue;
    }
    if (
      !line ||
      line.startsWith("rerun:") ||
      line.startsWith("──") ||
      line.startsWith("--") ||
      line.startsWith("…") ||
      /^what failed/i.test(line) ||
      /^=+$/.test(line)
    ) {
      continue;
    }
    const current = items[items.length - 1];
    if (current) current.details.push(line);
  }
  return items;
}

function webBatchTimeout(item: RecapItem): boolean {
  if (item.details.length === 0) return false;
  const text = item.details.join("\n");
  return item.details.every((line) => line.includes(WEB_BATCH)) && TIMEOUT_SIGNAL.test(text);
}

function knownEnvironmentFailure(
  log: string,
  file: string,
  known: readonly KnownEngineFailure[],
  platform: NodeJS.Platform,
): boolean {
  const slash = normalizePath(file);
  const lines = log.split(/\r?\n/);
  const windows: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = normalizePath(lines[index] ?? "");
    if (!line.includes(slash)) continue;
    if (!line.includes("suite failed") && !line.includes("❌")) continue;
    windows.push(lines.slice(index, index + 12).join("\n"));
  }
  return known.some(
    (entry) =>
      entry.os === platform &&
      normalizePath(entry.file) === slash &&
      windows.some((window) => window.includes(entry.signature)),
  );
}

export function engineSuiteAcceptable(
  log: string,
  exitCode: number,
  options: EngineSuiteOptions = { platform: process.platform, known: [] },
): boolean {
  if (exitCode === 0) return true;
  const start = log.lastIndexOf("What failed");
  if (start < 0) return false;
  // The suite summary is the last "N passed, N failed" line. A failure detail
  // can mention the word Results earlier, and the summary line itself starts
  // with a marker character before that word.
  const summary = /Results:\s*[0-9]+ passed,\s*([0-9]+) failed/g;
  let found: RegExpExecArray | null = null;
  for (const next of log.matchAll(summary)) {
    if (next.index >= start) found = next;
  }
  if (!found) return false;
  const lineStart = log.lastIndexOf("\n", found.index) + 1;
  const items = recapItems(log.slice(start, lineStart));
  if (items.length === 0 || found[1] !== String(items.length)) return false;
  return items.every(
    (item) =>
      webBatchTimeout(item) ||
      knownEnvironmentFailure(log, item.file, options.known, options.platform),
  );
}
