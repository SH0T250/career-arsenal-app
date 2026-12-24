import { execFile, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, extname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const TEXT_EXTENSIONS = new Set([".md", ".json", ".txt"]);

export type OpenTargetKind = "file" | "folder";

export interface OpenCommandSpec {
  readonly supported: true;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly detached: boolean;
  readonly acceptExitCodeOne: boolean;
  readonly raiseWindowsWindow?: {
    readonly targetPath: string;
    readonly kind: OpenTargetKind;
  };
}

export interface UnsupportedOpenSpec {
  readonly supported: false;
  readonly reason: string;
}

export type BuildOpenCommandResult = OpenCommandSpec | UnsupportedOpenSpec;

export interface BuildOpenCommandOptions {
  /** Override PATH executable lookup in unit tests. */
  readonly hasCommand?: ((name: string) => boolean) | undefined;
}

/**
 * Checks whether an executable exists on PATH without invoking a shell.
 */
export function hasExecutableOnPath(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const pathValue = env.PATH ?? "";
  if (!pathValue) return false;
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      // Continue scanning PATH.
    }
  }
  return false;
}

/**
 * Fixed PowerShell snippet that brings an existing Explorer or Notepad window
 * matching $env:CA_OPEN_TARGET to the foreground on Windows. Never interpolates
 * any path into the script body.
 */
export const WINDOWS_RAISE_SCRIPT = [
  "$target = $env:CA_OPEN_TARGET",
  "if (-not $target) { exit 0 }",
  "$leaf = Split-Path -Leaf $target",
  `Add-Type -Namespace CA -Name Win32 -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);'`,
  "$procs = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -and $_.MainWindowTitle.IndexOf($leaf, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }",
  "foreach ($p in $procs) { [CA.Win32]::ShowWindowAsync($p.MainWindowHandle, 9) | Out-Null; [CA.Win32]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; break }",
].join("; ");

/**
 * Pure command builder for opening a confined folder or allowlisted document file
 * on Windows, macOS, and Linux without shell interpolation.
 */
export function buildOpenCommand(
  targetPath: string,
  kind: OpenTargetKind,
  platform: NodeJS.Platform,
  options: BuildOpenCommandOptions = {},
): BuildOpenCommandResult {
  if (platform === "win32") {
    if (kind === "folder") {
      return {
        supported: true,
        command: "explorer.exe",
        args: [targetPath],
        detached: false,
        acceptExitCodeOne: true,
        raiseWindowsWindow: { targetPath, kind },
      };
    }

    const ext = extname(targetPath).toLowerCase();
    if (TEXT_EXTENSIONS.has(ext)) {
      return {
        supported: true,
        command: "notepad.exe",
        args: [targetPath],
        detached: true,
        acceptExitCodeOne: false,
        raiseWindowsWindow: { targetPath, kind },
      };
    }

    return {
      supported: true,
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Start-Process -FilePath $env:CA_OPEN_TARGET",
      ],
      env: { CA_OPEN_TARGET: targetPath },
      detached: false,
      acceptExitCodeOne: false,
    };
  }

  if (platform === "darwin") {
    return {
      supported: true,
      command: "open",
      args: [targetPath],
      detached: false,
      acceptExitCodeOne: false,
    };
  }

  if (platform === "linux") {
    const check = options.hasCommand ?? hasExecutableOnPath;
    if (!check("xdg-open")) {
      return {
        supported: false,
        reason: "Opening files and folders requires xdg-open on Linux.",
      };
    }
    return {
      supported: true,
      command: "xdg-open",
      args: [targetPath],
      detached: true,
      acceptExitCodeOne: false,
    };
  }

  return {
    supported: false,
    reason: `Opening folders and files is not supported on platform "${platform}".`,
  };
}

/** Best-effort foreground raise on Windows; never fails the primary open call. */
async function tryRaiseWindowsWindow(targetPath: string): Promise<void> {
  try {
    await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_RAISE_SCRIPT],
      {
        windowsHide: true,
        timeout: 4_000,
        env: { ...process.env, CA_OPEN_TARGET: targetPath },
      },
    );
  } catch {
    // Raising an existing window is best-effort only.
  }
}

export async function executeOpenCommand(spec: OpenCommandSpec): Promise<void> {
  if (spec.detached) {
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
  } else {
    try {
      await execFileAsync(spec.command, [...spec.args], {
        windowsHide: true,
        timeout: 15_000,
        ...(spec.env ? { env: { ...process.env, ...spec.env } } : {}),
      });
    } catch (error: unknown) {
      const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : null;
      if (!(spec.acceptExitCodeOne && code === 1)) {
        throw error;
      }
    }
  }

  if (spec.raiseWindowsWindow) {
    await tryRaiseWindowsWindow(spec.raiseWindowsWindow.targetPath);
  }
}
