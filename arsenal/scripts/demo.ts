import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  DEMO_TEMP_PREFIX,
  DEMO_WORKSPACE_MARKER,
  DemoSafetyError,
  assertDemoWorkspaceSafe,
  assertTempBaseSafe,
  demoServerEnv,
  findRealWorkspace,
  isDemoWorkspaceRoot,
  removeDemoWorkspace,
  seedDemoWorkspace,
} from "../src/demo-mode.ts";
import {
  buildBrowserLaunchCommand,
  findAppBrowser,
  launchBrowser,
} from "../src/desktop/browser.ts";
import { repoRootFromImport } from "../src/paths.ts";

/**
 * npm run demo: creates a fresh throwaway workspace in the OS temp folder,
 * fills it with fictional sample data, starts the server on 127.0.0.1, prints
 * the URL, and opens it in the browser. The throwaway folder is deleted when
 * the demo stops. The real workspace is never read for data or written.
 *
 * The server is started with an IPC channel. If this launcher is killed without
 * a chance to clean up, the channel closes, the server notices, stops, and
 * deletes the throwaway folder itself.
 */

const DEFAULT_DEMO_PORT = 7788;
const PORT_ATTEMPTS = 20;

const repoRoot = repoRootFromImport(import.meta.url);

const blankToUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const argsSchema = z
  .object({
    noOpen: z.boolean(),
    port: z.preprocess(blankToUndefined, z.coerce.number().int().min(1024).max(65535).optional()),
  })
  .strict();

function parseArgs(argv: string[]): z.infer<typeof argsSchema> {
  let noOpen = false;
  let port: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--no-open") noOpen = true;
    else if (arg === "--port") {
      port = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--port=")) port = arg.slice("--port=".length);
    else throw new Error("Unknown option: " + arg + ". Use --no-open or --port <number>.");
  }
  const envPort = process.env.PORT;
  return argsSchema.parse({ noOpen, port: port ?? envPort });
}

function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = createServer();
    probe.once("error", () => done(false));
    probe.listen(port, "127.0.0.1", () => {
      probe.close(() => done(true));
    });
  });
}

async function pickPort(preferred: number | undefined): Promise<number> {
  const start = preferred ?? DEFAULT_DEMO_PORT;
  for (let i = 0; i < PORT_ATTEMPTS; i += 1) {
    const port = start + i;
    if (port > 65535) continue;
    if (await portFree(port)) return port;
  }
  throw new Error(
    "No free port found from " + String(start) + ". Pass --port <number> to choose one.",
  );
}

/** Waits until the demo server answers /api/demo with demo: true, so the port belongs to this demo. */
async function waitForDemo(url: string, child: ChildProcess): Promise<boolean> {
  for (let i = 0; i < 120; i += 1) {
    if (child.exitCode !== null) return false;
    try {
      const res = await fetch(url + "/api/demo");
      if (res.ok) {
        const body: unknown = await res.json();
        if (
          typeof body === "object" &&
          body !== null &&
          (body as Record<string, unknown>).ok === true &&
          (body as Record<string, unknown>).demo === true
        ) {
          return true;
        }
      }
    } catch {
      // Not listening yet.
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  return false;
}

async function main(): Promise<void> {
  let args: z.infer<typeof argsSchema>;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not read the demo options.");
    process.exit(2);
  }

  let real: ReturnType<typeof findRealWorkspace>;
  try {
    real = findRealWorkspace(process.env, repoRoot);
    assertTempBaseSafe(real);
  } catch (error) {
    console.error(
      error instanceof DemoSafetyError
        ? error.message
        : "Demo mode stopped because it could not confirm where your real workspace is. Nothing was changed.",
    );
    process.exit(1);
  }

  const demoRoot = mkdtempSync(join(tmpdir(), DEMO_TEMP_PREFIX));
  // The browser profile lives beside the workspace, not inside it, so an open
  // browser window cannot keep the workspace folder from being deleted.
  let profileDir: string | undefined;
  const removeProfile = (): void => {
    if (profileDir && isDemoWorkspaceRoot(profileDir)) removeDemoWorkspace(profileDir);
  };
  const profileNote = join(dirname(demoRoot), basename(demoRoot) + ".browser-profile");
  const cleanup = (): boolean => {
    let gone = false;
    try {
      assertDemoWorkspaceSafe(demoRoot, real);
      gone = removeDemoWorkspace(demoRoot);
    } catch {
      // Never delete a folder the guard does not recognize as ours.
    }
    removeProfile();
    rmSync(profileNote, { force: true });
    return gone;
  };

  const state: { child: ChildProcess | undefined } = { child: undefined };
  let stopping = false;
  const stop = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    if (state.child && state.child.exitCode === null) state.child.kill(signal);
    else if (!state.child) {
      cleanup();
      process.exit(0);
    }
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGHUP", () => stop("SIGTERM"));

  try {
    assertDemoWorkspaceSafe(demoRoot, real);
    await seedDemoWorkspace(demoRoot, { repoRoot });
    assertDemoWorkspaceSafe(demoRoot, real);
  } catch (error) {
    cleanup();
    if (error instanceof DemoSafetyError) console.error(error.message);
    else
      console.error(
        error instanceof Error ? "Demo setup failed: " + error.message : "Demo setup failed.",
      );
    process.exit(1);
  }

  let port: number;
  try {
    port = await pickPort(args.port);
  } catch (error) {
    cleanup();
    console.error(error instanceof Error ? error.message : "No free port.");
    process.exit(1);
  }

  const server = spawn(process.execPath, [resolve(repoRoot, "arsenal", "scripts", "serve.ts")], {
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    env: demoServerEnv(process.env, demoRoot, port),
  });
  state.child = server;
  // Windows ends the server together with a force-killed launcher, so neither
  // can clean up. A detached watchdog deletes the throwaway folder once both are gone.
  if (server.pid) {
    const watchdog = spawn(
      process.execPath,
      [
        resolve(repoRoot, "arsenal", "scripts", "demo-watchdog.ts"),
        demoRoot,
        String(process.pid),
        String(server.pid),
      ],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    watchdog.unref();
  }

  server.on("exit", (code) => {
    const gone = cleanup();
    console.log(
      gone
        ? "Demo stopped. The throwaway demo workspace was deleted."
        : "Demo stopped. The throwaway demo workspace could not be deleted yet: " + demoRoot,
    );
    process.exit(stopping ? 0 : (code ?? 1));
  });
  server.on("error", () => {
    cleanup();
    console.error("Could not start the demo server.");
    process.exit(1);
  });

  const url = "http://127.0.0.1:" + String(port);
  const ready = await waitForDemo(url, server);
  if (!ready) {
    console.error("The demo server did not start in time. Stopping.");
    stopping = true;
    if (server.exitCode === null) server.kill("SIGTERM");
    return;
  }
  console.log("");
  console.log("Demo mode is ready at " + url);
  console.log("Everything you see is fictional sample data. Your real workspace is not used.");
  console.log("Changes stay in the throwaway demo workspace and are deleted when you stop it.");
  console.log("Press Ctrl+C to stop.");

  const skipOpen =
    args.noOpen ||
    process.env.CI === "true" ||
    process.env.CAREER_ARSENAL_DEMO_NO_OPEN === "1" ||
    (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
  if (!skipOpen) {
    try {
      profileDir = mkdtempSync(join(tmpdir(), DEMO_TEMP_PREFIX + "browser-"));
      writeFileSync(join(profileDir, DEMO_WORKSPACE_MARKER), "demo browser profile\n");
      writeFileSync(profileNote, profileDir + "\n");
      const browserPath = findAppBrowser(process.platform, process.env);
      const spec = buildBrowserLaunchCommand({
        url: url + "/",
        profileDir,
        platform: process.platform,
        browserPath,
      });
      await launchBrowser(spec);
    } catch {
      console.log("Could not open a browser automatically. Open the URL above instead.");
    }
  }
}

await main();
