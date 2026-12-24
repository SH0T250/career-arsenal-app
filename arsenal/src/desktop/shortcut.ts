import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { shortcutOptionsSchema, type ShortcutOptions } from "./schema.ts";

const execFileAsync = promisify(execFile);

/** POSIX single-quote escaping safe for any path including spaces or quotes. */
export function quotePosixArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Freedesktop .desktop Exec argument quoting per Desktop Entry Specification. */
export function quoteDesktopExecArg(value: string): string {
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("$", "\\$")
    .replaceAll("`", "\\`")
    .replaceAll("%", "%%");
  return `"${escaped}"`;
}

export interface WindowsShortcutCommand {
  readonly command: "powershell.exe";
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly shortcutPath: string;
}

export function buildWindowsShortcutCommand(options: ShortcutOptions): WindowsShortcutCommand {
  const parsed = shortcutOptionsSchema.parse(options);
  const scriptPath = resolve(
    parsed.repoRoot,
    "arsenal",
    "desktop",
    "windows",
    "install-shortcut.ps1",
  );
  const shortcutPath = join(parsed.targetDir, "Career Arsenal.lnk");
  return {
    command: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
    env: {
      CA_SHORTCUT_DIR: parsed.targetDir,
      CA_REPO_ROOT: parsed.repoRoot,
      CA_ICON_PATH: parsed.iconPath,
    },
    shortcutPath,
  };
}

export function buildMacCommandContent(options: ShortcutOptions): string {
  const parsed = shortcutOptionsSchema.parse(options);
  const launchScript = resolve(parsed.repoRoot, "arsenal", "scripts", "launch.ts");
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `cd ${quotePosixArg(parsed.repoRoot)}`,
    `exec ${quotePosixArg(parsed.nodePath)} ${quotePosixArg(launchScript)} open`,
    "",
  ].join("\n");
}

export function buildLinuxDesktopContent(options: ShortcutOptions): string {
  const parsed = shortcutOptionsSchema.parse(options);
  const launchScript = resolve(parsed.repoRoot, "arsenal", "scripts", "launch.ts");
  const execLine = `${quoteDesktopExecArg(parsed.nodePath)} ${quoteDesktopExecArg(launchScript)} open`;
  return [
    "[Desktop Entry]",
    "Version=1.0",
    "Type=Application",
    "Name=Career Arsenal",
    "Comment=Local-first job search command center",
    `Path=${parsed.repoRoot}`,
    `Exec=${execLine}`,
    `Icon=${parsed.iconPath}`,
    "Terminal=false",
    "Categories=Office;Utility;",
    "StartupNotify=true",
    "",
  ].join("\n");
}

export interface ShortcutResult {
  readonly shortcutPath: string;
  readonly dryRun: boolean;
  readonly preview: string;
}

export async function installShortcut(options: ShortcutOptions): Promise<ShortcutResult> {
  const parsed = shortcutOptionsSchema.parse(options);

  if (parsed.platform === "win32") {
    const cmd = buildWindowsShortcutCommand(parsed);
    const preview = `${cmd.command} ${cmd.args.join(" ")}`;
    if (parsed.dryRun) {
      return { shortcutPath: cmd.shortcutPath, dryRun: true, preview };
    }
    mkdirSync(parsed.targetDir, { recursive: true });
    await execFileAsync(cmd.command, [...cmd.args], {
      windowsHide: true,
      timeout: 15_000,
      env: { ...process.env, ...cmd.env },
    });
    return { shortcutPath: cmd.shortcutPath, dryRun: false, preview };
  }

  if (parsed.platform === "darwin") {
    const shortcutPath = join(parsed.targetDir, "Career Arsenal.command");
    const content = buildMacCommandContent(parsed);
    if (parsed.dryRun) {
      return { shortcutPath, dryRun: true, preview: content };
    }
    mkdirSync(parsed.targetDir, { recursive: true });
    writeFileSync(shortcutPath, content, { encoding: "utf8", mode: 0o755 });
    chmodSync(shortcutPath, 0o755);
    return { shortcutPath, dryRun: false, preview: content };
  }

  const shortcutPath = join(parsed.targetDir, "career-arsenal.desktop");
  const content = buildLinuxDesktopContent(parsed);
  if (parsed.dryRun) {
    return { shortcutPath, dryRun: true, preview: content };
  }
  mkdirSync(parsed.targetDir, { recursive: true });
  writeFileSync(shortcutPath, content, { encoding: "utf8", mode: 0o644 });
  return { shortcutPath, dryRun: false, preview: content };
}
