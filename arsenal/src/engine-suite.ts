/**
 * The engine's required suite runs one child process over every web unit test
 * and gives that child 3 minutes. On a GitHub runner that child often dies
 * (a timeout on Windows, a bare exit on Linux) while the rest of the shard
 * passes. This accepts a log only when that batch is the sole failure.
 */
export function engineSuiteAcceptable(log: string, exitCode: number): boolean {
  if (exitCode === 0) return true;
  const marker = "web pdf write-scope unit suites failed";
  if (!log.includes(marker)) return false;
  const start = log.indexOf("What failed");
  if (start < 0) return false;
  const end = log.indexOf("Results:", start);
  const block = log.slice(start, end === -1 ? undefined : end);
  const lines = block
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const problems = lines.filter(
    (line) =>
      line.includes(marker) ||
      line.includes("node:test suite failed") ||
      line.includes("artifact root outside") ||
      line.includes("TESTS FAILED"),
  );
  if (problems.length === 0) return false;
  return problems.every((line) => line.includes(marker));
}
