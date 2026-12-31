import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  DEMO_TEMP_PREFIX,
  DemoSafetyError,
  assertDemoWorkspaceSafe,
  demoServerEnv,
  findRealWorkspace,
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
 */

const DEFAULT_DEMO_PORT = 7788;
const PORT_ATTEMPTS = 20;
const STALE_MS = 24 * 60 * 60 * 1000;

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
    if (port > 65535 || port === 80) continue;
    if (await portFree(port)) return port;
  }
  throw new Error(
    "No free port found from " + String(start) + ". Pass --port <number> to choose one.",
  );
}

/** Removes demo folders left behind by a demo that was force-killed more than a day ago. */
function sweepStaleDemoDirs(real: ReturnType<typeof findRealWorkspace>): void {
  const base = tmpdir();
  const cutoff = Date.now() - STALE_MS;
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(DEMO_TEMP_PREFIX)) continue;
    const full = join(base, name);
    try {
      if (statSync(full).mtimeMs >= cutoff) continue;
      assertDemoWorkspaceSafe(full, real);
      rmSync(full, { recursive: true, force: true });
    } catch {
      // Busy, linked, or not ours: leave it alone.
    }
  }
}

async function waitForHealth(url: string, child: ChildProcess): Promise<boolean> {
  for (let i = 0; i < 120; i += 1) {
    if (child.exitCode !== null) return false;
    try {
      const res = await fetch(url + "/api/health");
      if (res.ok) return true;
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

  const real = findRealWorkspace(process.env, repoRoot);
  sweepStaleDemoDirs(real);

  const demoRoot = mkdtempSync(join(tmpdir(), DEMO_TEMP_PREFIX));
  const cleanup = (): void => {
    try {
      assertDemoWorkspaceSafe(demoRoot, real);
      rmSync(demoRoot, { recursive: true, force: true });
    } catch {
      // Never delete a folder the guard does not recognize as ours.
    }
  };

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

  const child = spawn(process.execPath, [resolve(repoRoot, "arsenal", "scripts", "serve.ts")], {
    stdio: "inherit",
    env: demoServerEnv(process.env, demoRoot, port),
  });

  let stopping = false;
  const stop = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    if (child.exitCode === null) child.kill(signal);
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  child.on("exit", (code) => {
    cleanup();
    console.log("Demo stopped. The throwaway demo workspace was deleted.");
    process.exit(stopping ? 0 : (code ?? 1));
  });
  child.on("error", () => {
    cleanup();
    console.error("Could not start the demo server.");
    process.exit(1);
  });

  const url = "http://127.0.0.1:" + String(port);
  const ready = await waitForHealth(url, child);
  if (!ready) return;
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
      const browserPath = findAppBrowser(process.platform, process.env);
      const spec = buildBrowserLaunchCommand({
        url: url + "/",
        profileDir: join(demoRoot, ".browser-profile"),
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
