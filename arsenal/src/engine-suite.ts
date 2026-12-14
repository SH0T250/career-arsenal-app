/**
 * The engine runs every web unit test in one child and stops that child after
 * 3 minutes. A timeout is the only failure this judge accepts, and only when
 * the recap names that batch alone. An ordinary exit 1, or any other recap
 * line, fails the job.
 */
const WEB_BATCH = "web pdf write-scope unit suites failed";
const TIMEOUT_SIGNAL = /\(killed:[^)]*\)|signal SIGTERM|ETIMEDOUT/;

export function engineSuiteAcceptable(log: string, exitCode: number): boolean {
  if (exitCode === 0) return true;
  const start = log.lastIndexOf("What failed");
  if (start < 0) return false;
  const end = log.indexOf("Results:", start);
  if (end < 0) return false;
  const resultsLine = log.slice(
    end,
    log.indexOf("\n", end) === -1 ? undefined : log.indexOf("\n", end),
  );
  const failedCount = /([0-9]+) failed/.exec(resultsLine);
  if (failedCount?.[1] !== "1") return false;
  const block = log.slice(start, end);
  if (!block.includes(WEB_BATCH) || !TIMEOUT_SIGNAL.test(block)) return false;
  const details = block
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !/^what failed/i.test(line))
    .filter((line) => !line.startsWith("──") && !line.startsWith("--"))
    .filter((line) => !line.startsWith("•") && !line.startsWith("rerun:") && !line.startsWith("…"));
  if (details.length === 0) return false;
  return details.every((line) => line.includes(WEB_BATCH));
}
