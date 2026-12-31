import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDemoWorkspaceRoot, removeDemoWorkspace } from "../src/demo-mode.ts";

/**
 * Backup cleanup for npm run demo. On Windows, ending the launcher from Task
 * Manager or with taskkill also ends the demo server, so neither process gets
 * to delete the throwaway folder. This small detached process waits until both
 * the launcher and the server are gone, then deletes the demo workspace and the
 * demo browser profile if they are still there. It only deletes folders that
 * pass the demo workspace check.
 */

const [rootArg, launcherArg, serverArg] = process.argv.slice(2);
const launcherPid = Number(launcherArg);
const serverPid = Number(serverArg);
if (!rootArg || !Number.isInteger(launcherPid) || !Number.isInteger(serverPid)) process.exit(2);
const demoRoot = resolve(rootArg);
const profileNote = join(dirname(demoRoot), basename(demoRoot) + ".browser-profile");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function cleanProfile(): void {
  try {
    const profile = readFileSync(profileNote, "utf8").trim();
    if (profile && isDemoWorkspaceRoot(profile)) removeDemoWorkspace(profile);
  } catch {
    // No browser profile was opened.
  }
  rmSync(profileNote, { force: true });
}

const timer = setInterval(() => {
  if (!existsSync(demoRoot)) {
    cleanProfile();
    clearInterval(timer);
    process.exit(0);
  }
  if (alive(launcherPid) || alive(serverPid)) return;
  cleanProfile();
  removeDemoWorkspace(demoRoot);
  clearInterval(timer);
  process.exit(0);
}, 1000);
