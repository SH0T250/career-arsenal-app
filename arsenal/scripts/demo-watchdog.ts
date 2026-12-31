import { spawn } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  DEMO_SERVER_FILE,
  assertDemoWorkspaceSafe,
  demoBrowserProfile,
  findRealWorkspace,
  removeDemoBrowserProfile,
  removeDemoWorkspace,
} from "../src/demo-mode.ts";
import { repoRootFromImport } from "../src/paths.ts";

/**
 * Backup cleanup for npm run demo. On Windows, ending the launcher from Task
 * Manager or with taskkill also ends the server, so neither process gets to
 * delete the throwaway folder. This detached process starts before seeding and
 * waits until both the launcher and the server are gone. It deletes only this
 * run's workspace and the browser profile derived from that workspace.
 */

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

const pidSchema = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.number().int().positive());

if (process.argv[2] === "--launch-detached") {
  // A short-lived parent keeps the cleanup helper outside the launcher's
  // Windows process tree, so ending that tree does not also end the helper.
  const helper = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), ...process.argv.slice(3)],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      cwd: tmpdir(),
    },
  );
  helper.on("error", () => {
    process.exitCode = 1;
  });
  helper.unref();
} else {
  const args = z.tuple([z.string().min(1), pidSchema]).safeParse(process.argv.slice(2));
  if (!args.success) process.exit(2);
  const demoRoot = resolve(args.data[0]);
  const launcherPid = args.data[1];
  const profile = demoBrowserProfile(demoRoot);
  const real = findRealWorkspace(process.env, repoRootFromImport(import.meta.url));

  const ended = new Set<number>();
  function alive(pid: number): boolean {
    if (ended.has(pid)) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
      ended.add(pid);
      return false;
    }
  }

  let launcherEndedAt: number | undefined;
  let firstFailureAt: number | undefined;
  let nextAttempt = 0;

  let lastServerPid: number | undefined;
  function serverStillRunning(): boolean {
    try {
      const value = readFileSync(join(demoRoot, DEMO_SERVER_FILE), "utf8").trim();
      const pid = pidSchema.safeParse(value);
      if (pid.success) lastServerPid = pid.data;
      else if (lastServerPid === undefined && !alive(launcherPid)) {
        // The launcher stopped while it was starting the server. Give that server
        // time to notice the closed connection and stop on its own.
        return Date.now() - (launcherEndedAt ?? Date.now()) < 6000;
      }
    } catch {
      // The workspace may already be deleted. Remember the last server process.
    }
    return lastServerPid !== undefined && alive(lastServerPid);
  }

  const timer = setInterval(() => {
    if (alive(launcherPid)) {
      serverStillRunning();
      return;
    }
    launcherEndedAt ??= Date.now();
    if (Date.now() < nextAttempt) return;
    if (serverStillRunning()) return;

    const remove = (path: string, action: () => boolean): boolean => {
      if (!present(path)) return true;
      try {
        assertDemoWorkspaceSafe(path, real);
        return action();
      } catch {
        return false;
      }
    };
    // Each folder is independent: one failure must not leave the other behind.
    const profileGone = remove(profile, () => removeDemoBrowserProfile(demoRoot));
    const rootGone = remove(demoRoot, () => removeDemoWorkspace(demoRoot));
    if (profileGone && rootGone) {
      clearInterval(timer);
      process.exit(0);
    }
    firstFailureAt ??= performance.now();
    // Retry for up to 30 minutes, for example while a browser window still
    // holds files in the demo profile open on Windows.
    if (performance.now() - firstFailureAt >= 30 * 60_000) {
      clearInterval(timer);
      process.exit(1);
    }
    nextAttempt = Date.now() + 5000;
  }, 1000);
}
