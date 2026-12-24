import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  buildBrowserLaunchCommand,
  findAppBrowser,
  launchBrowser,
  NoBrowserError,
} from "../src/desktop/browser.ts";
import { parseLauncherArgs } from "../src/desktop/cli.ts";
import {
  formatBrowserOpened,
  formatForeignPort,
  formatInvalidCliArgument,
  formatNotRunning,
  formatShortcutCreated,
  formatShortcutDryRun,
  formatStatusManaged,
  formatStatusStale,
  formatStatusUnmanaged,
  formatUnmanagedServerRunning,
  formatUnsupportedShortcutPlatform,
  LAUNCHER_USAGE,
} from "../src/desktop/messages.ts";
import { resolveDesktopPaths, type DesktopPaths } from "../src/desktop/paths.ts";
import { desktopPlatformSchema } from "../src/desktop/schema.ts";
import {
  ForeignPortError,
  getDesktopStatus,
  startManagedServer,
  StartupTimeoutError,
  stopManagedServer,
  WorkspaceMismatchError,
} from "../src/desktop/server-control.ts";
import { installShortcut } from "../src/desktop/shortcut.ts";
import { repoRootFromImport } from "../src/paths.ts";

const parsed = parseLauncherArgs(process.argv.slice(2));

if (parsed.kind === "help") {
  console.log(LAUNCHER_USAGE);
  process.exit(0);
}

if (parsed.kind === "error") {
  console.error(formatInvalidCliArgument(parsed.reason));
  process.exit(2);
}

const opts = parsed.options;
const repoRoot = repoRootFromImport(import.meta.url);
const platform = process.platform;
const homeDir = homedir();

let paths: DesktopPaths;
try {
  paths = resolveDesktopPaths(repoRoot, process.env, platform, homeDir, opts.port);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not read desktop settings.");
  process.exit(1);
}

async function openBrowserWindow(): Promise<void> {
  if (opts.headless) return;
  const browserPath = findAppBrowser(platform, process.env, homeDir);
  const spec = buildBrowserLaunchCommand({
    url: paths.appUrl,
    profileDir: paths.browserProfileDir,
    platform,
    browserPath,
  });
  await launchBrowser(spec);
  console.log(formatBrowserOpened(paths.appUrl, spec.appMode));
}

try {
  if (opts.command === "start") {
    const result = await startManagedServer(paths);
    console.log(result.message);
    process.exit(0);
  }

  if (opts.command === "open") {
    const result = await startManagedServer(paths);
    console.log(result.message);
    await openBrowserWindow();
    process.exit(0);
  }

  if (opts.command === "stop") {
    const result = await stopManagedServer(paths);
    if (
      result.status === "refused_unmanaged" ||
      result.status === "refused_mismatch" ||
      result.status === "refused_foreign" ||
      result.status === "stop_failed"
    ) {
      console.error(result.message);
      process.exit(1);
    }
    console.log(result.message);
    process.exit(0);
  }

  if (opts.command === "toggle") {
    const status = await getDesktopStatus(paths);
    if (status.state === "running_managed") {
      const stopResult = await stopManagedServer(paths);
      if (stopResult.status === "stopped") {
        console.log(stopResult.message);
        process.exit(0);
      }
      console.error(stopResult.message);
      process.exit(1);
    }
    if (status.state === "running_unmanaged") {
      console.error(formatUnmanagedServerRunning(paths.port));
      process.exit(1);
    }
    if (status.state === "foreign_port") {
      console.error(formatForeignPort(paths.port, status.reason));
      process.exit(1);
    }
    const startResult = await startManagedServer(paths);
    console.log(startResult.message);
    await openBrowserWindow();
    process.exit(0);
  }

  if (opts.command === "status") {
    const status = await getDesktopStatus(paths);
    if (status.state === "running_managed") {
      console.log(formatStatusManaged(status.url, status.pid, status.version));
      process.exit(0);
    }
    if (status.state === "running_unmanaged") {
      console.log(formatStatusUnmanaged(status.url, status.version));
      process.exit(0);
    }
    if (status.state === "foreign_port") {
      console.error(formatForeignPort(status.port, status.reason));
      process.exit(1);
    }
    if (status.state === "stale_state") {
      console.log(formatStatusStale(status.port, status.pid));
      process.exit(0);
    }
    console.log(formatNotRunning(status.port));
    process.exit(0);
  }

  if (opts.command === "shortcut") {
    const supportedPlatform = desktopPlatformSchema.safeParse(platform);
    if (!supportedPlatform.success) {
      console.error(formatUnsupportedShortcutPlatform(platform));
      process.exit(1);
    }
    const explicitTargetDir = opts.targetDir ? resolve(opts.targetDir) : undefined;
    const targetDir =
      supportedPlatform.data === "win32"
        ? explicitTargetDir
        : (explicitTargetDir ?? paths.defaultShortcutDir);
    const defaultIcon = supportedPlatform.data === "win32" ? paths.iconIcoPath : paths.iconPngPath;
    const iconPath = opts.iconPath ? resolve(opts.iconPath) : defaultIcon;
    const result = await installShortcut({
      platform: supportedPlatform.data,
      repoRoot: paths.repoRoot,
      ...(targetDir ? { targetDir } : {}),
      iconPath,
      nodePath: process.execPath,
      dryRun: opts.dryRun,
    });
    if (result.dryRun) {
      console.log(formatShortcutDryRun(result.shortcutPath));
      console.log(result.preview);
    } else {
      console.log(formatShortcutCreated(result.shortcutPath));
    }
    process.exit(0);
  }
} catch (error) {
  if (
    error instanceof ForeignPortError ||
    error instanceof WorkspaceMismatchError ||
    error instanceof StartupTimeoutError ||
    error instanceof NoBrowserError
  ) {
    console.error(error.message);
    process.exit(1);
  }
  console.error(error instanceof Error ? error.message : "Desktop launcher failed.");
  process.exit(1);
}
