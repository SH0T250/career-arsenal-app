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
 * Pure command builder for opening a confined folder or allowlisted document file
 * on Windows, macOS, and Linux without shell interpolation.
 * On macOS, folders explicitly target Finder (-a Finder) so a directory ending
 * in .app is never launched as an application bundle.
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
      args: kind === "folder" ? ["-a", "Finder", targetPath] : [targetPath],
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
      let settled = false;
      const done = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        if (err) rejectLaunch(err);
        else {
          child.unref();
          resolveLaunch();
        }
      };
      const graceTimer = setTimeout(() => done(), 250);
      graceTimer.unref?.();
      child.once("error", (err) => done(err));
      child.once("exit", (code) => {
        if (code === 0 || (spec.acceptExitCodeOne && code === 1)) {
          done();
        } else {
          done(new Error(`${spec.command} exited with code ${String(code)}.`));
        }
      });
    });
    return;
  }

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
