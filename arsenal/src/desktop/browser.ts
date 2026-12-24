import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { LOOPBACK_HOST } from "../server/security.ts";
import { formatNoBrowserFound } from "./messages.ts";
import { hasExecutableOnPath } from "./opener.ts";

export class NoBrowserError extends Error {
  readonly url: string;
  constructor(url: string) {
    super(formatNoBrowserFound(url));
    this.name = "NoBrowserError";
    this.url = url;
  }
}

export interface BrowserLaunchCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly appMode: boolean;
}

export function isLoopbackAppUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  return parsed.protocol === "http:" && parsed.hostname === LOOPBACK_HOST && parsed.port !== "";
}

/**
 * Fixed, trusted installation paths for Chromium-based browsers that support --app=.
 */
export function candidateBrowserPaths(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = "",
): readonly string[] {
  if (platform === "win32") {
    const pf = env.PROGRAMFILES?.trim() || "C:\\Program Files";
    const pf86 = env["PROGRAMFILES(X86)"]?.trim() || "C:\\Program Files (x86)";
    const local = env.LOCALAPPDATA?.trim() || (homeDir ? join(homeDir, "AppData", "Local") : "");
    const bases = [pf, pf86, ...(local ? [local] : [])];
    const rels = [
      join("Google", "Chrome", "Application", "chrome.exe"),
      join("Microsoft", "Edge", "Application", "msedge.exe"),
      join("BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      join("Chromium", "Application", "chrome.exe"),
    ];
    const out: string[] = [];
    for (const rel of rels) {
      for (const base of bases) {
        out.push(join(base, rel));
      }
    }
    return out;
  }

  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }

  if (platform === "linux") {
    return [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/brave-browser",
      "/snap/bin/chromium",
    ];
  }

  return [];
}

export function findAppBrowser(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = "",
  existsFn: (path: string) => boolean = existsSync,
): string | null {
  for (const candidate of candidateBrowserPaths(platform, env, homeDir)) {
    if (existsFn(candidate)) return candidate;
  }
  return null;
}

export interface BuildBrowserCommandOptions {
  readonly url: string;
  readonly profileDir: string;
  readonly platform: NodeJS.Platform;
  readonly browserPath: string | null;
  readonly hasCommand?: ((name: string) => boolean) | undefined;
}

/**
 * Pure command builder for opening Career Arsenal in Chromium app mode,
 * falling back to the OS default browser opener with explicit argv arrays.
 */
export function buildBrowserLaunchCommand(
  options: BuildBrowserCommandOptions,
): BrowserLaunchCommand {
  if (!isLoopbackAppUrl(options.url)) {
    throw new Error("Refused to open a non-loopback URL.");
  }

  if (options.browserPath) {
    return {
      command: options.browserPath,
      args: [
        `--app=${options.url}`,
        `--user-data-dir=${options.profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--window-size=1600,1000",
      ],
      appMode: true,
    };
  }

  if (options.platform === "win32") {
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Start-Process -FilePath $env:CA_OPEN_URL",
      ],
      env: { CA_OPEN_URL: options.url },
      appMode: false,
    };
  }

  if (options.platform === "darwin") {
    return {
      command: "open",
      args: [options.url],
      appMode: false,
    };
  }

  if (options.platform === "linux") {
    const check = options.hasCommand ?? hasExecutableOnPath;
    if (!check("xdg-open")) {
      throw new NoBrowserError(options.url);
    }
    return {
      command: "xdg-open",
      args: [options.url],
      appMode: false,
    };
  }

  throw new Error(`Browser launch is not supported on platform "${options.platform}".`);
}

export async function launchBrowser(spec: BrowserLaunchCommand): Promise<void> {
  await new Promise<void>((resolveLaunch, rejectLaunch) => {
    const child = spawn(spec.command, [...spec.args], {
      detached: true,
      stdio: "ignore",
      shell: false,
      windowsHide: false,
      ...(spec.env ? { env: { ...process.env, ...spec.env } } : {}),
    });
    child.once("error", rejectLaunch);
    child.once("spawn", () => {
      child.unref();
      resolveLaunch();
    });
  });
}
