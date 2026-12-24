/** Centralized user-facing launcher copy. Audited for clarity and capitalization. */

export const LAUNCHER_USAGE = [
  "Career Arsenal Desktop Launcher",
  "",
  "Usage:",
  "  node arsenal/scripts/launch.ts [command] [options]",
  "",
  "Commands:",
  "  open      Start the server if needed and open Career Arsenal in app mode (default).",
  "  start     Start the server in the background without opening a browser.",
  "  stop      Stop the launcher-managed Career Arsenal server.",
  "  toggle    Stop the managed server if running, otherwise start and open it.",
  "  status    Show whether Career Arsenal is running on the configured port.",
  "  shortcut  Create a per-user desktop or application shortcut.",
  "",
  "Options:",
  "  --port <port>        Override the loopback port (1 to 65535, excluding 80).",
  "  --headless           Do not open a browser window (for open or toggle).",
  "  --dry-run            Print the shortcut output without writing files.",
  "  --target-dir <dir>   Write the shortcut into a specific folder.",
  "  --icon <path>        Override the icon file path for shortcut creation.",
  "  --help, -h           Show this help message.",
].join("\n");

export function formatServerStarted(url: string, pid: number): string {
  return `Career Arsenal started at ${url} (PID ${pid}).`;
}

export function formatServerReused(url: string): string {
  return `Career Arsenal is already running at ${url}.`;
}

export function formatBrowserOpened(url: string, appMode: boolean): string {
  return appMode
    ? `Opened Career Arsenal app window at ${url}.`
    : `Opened Career Arsenal in your default browser at ${url}.`;
}

export function formatNoBrowserFound(url: string): string {
  return `No supported browser or xdg-open was found. Open ${url} manually in your browser.`;
}

export function formatServerStopped(port: number): string {
  return `Career Arsenal on port ${port} has stopped.`;
}

export function formatStopFailed(port: number, pid: number): string {
  return `Career Arsenal on port ${port} (PID ${pid}) did not stop within the grace period. Launcher state was kept; stop the process manually or retry.`;
}

export function formatNotRunning(port: number): string {
  return `Career Arsenal is not running on port ${port}.`;
}

export function formatStaleStateCleared(port: number): string {
  return `Career Arsenal is not running on port ${port}. Cleared stale launcher state.`;
}

export function formatUnmanagedServerRunning(port: number): string {
  return `Career Arsenal is running on port ${port}, but it was not started by the desktop launcher. Stop it from the terminal where it was started.`;
}

export function formatInstanceMismatchRefused(port: number): string {
  return `Refused to stop the server on port ${port} because its instance ID does not match the launcher state file.`;
}

export function formatWorkspaceMismatch(port: number): string {
  return `Another Career Arsenal instance is already running on port ${port} for a different workspace. Stop it or set PORT to a free port.`;
}

export function formatForeignPort(port: number, reason?: string): string {
  const detail = reason ? ` (${reason})` : "";
  return `Port ${port} on 127.0.0.1 is already in use by another program${detail}. Stop the other program or set PORT to a free port.`;
}

export function formatStartupTimeout(port: number, logTail: string): string {
  const lines = [
    `Career Arsenal did not respond on 127.0.0.1:${port} within 30 seconds.`,
    "Check the launcher log below and confirm no other process is blocking the port.",
  ];
  if (logTail.trim()) {
    lines.push("", "Recent launcher log:", logTail.trim());
  }
  return lines.join("\n");
}

export function formatEarlyExit(port: number, logTail: string): string {
  const lines = [
    `Career Arsenal exited before responding on 127.0.0.1:${port}.`,
    "Check the launcher log below for startup errors.",
  ];
  if (logTail.trim()) {
    lines.push("", "Recent launcher log:", logTail.trim());
  }
  return lines.join("\n");
}

export function formatStatusManaged(url: string, pid: number, version: string): string {
  return `Career Arsenal is running at ${url} (managed by launcher, PID ${pid}, version ${version}).`;
}

export function formatStatusUnmanaged(url: string, version: string): string {
  return `Career Arsenal is running at ${url} (started outside the desktop launcher, version ${version}).`;
}

export function formatStatusStale(port: number, pid: number): string {
  return `Career Arsenal is not running on port ${port} (stale launcher state for PID ${pid}).`;
}

export function formatShortcutCreated(shortcutPath: string): string {
  return `Created Career Arsenal shortcut at ${shortcutPath}.`;
}

export function formatShortcutDryRun(shortcutPath: string): string {
  return `Dry run: would create Career Arsenal shortcut at ${shortcutPath}.`;
}

export function formatUnsupportedShortcutPlatform(platform: string): string {
  return `Shortcut creation is not supported on platform "${platform}".`;
}

export function formatInvalidCliArgument(reason: string): string {
  return `Invalid argument: ${reason}\n\n${LAUNCHER_USAGE}`;
}
