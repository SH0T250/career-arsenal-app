import { PortInUseError, sendJson, startServer } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { repoRootFromImport } from "../src/paths.ts";

let config;
try {
  config = loadConfig(process.env, repoRootFromImport(import.meta.url));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not read the settings.");
  process.exit(1);
}

const server = await startServer({
  port: config.port,
  staticDir: config.staticDir,
  routes: [
    {
      method: "GET",
      path: "/api/health",
      handler: (_req, res) => sendJson(res, 200, { ok: true }),
    },
  ],
}).catch((error: unknown) => {
  // Our port message is plain words. Any other error prints its code only, never a path.
  const code = (error as { code?: unknown } | null)?.code;
  console.error(
    error instanceof PortInUseError
      ? error.message
      : `Could not start the server${typeof code === "string" ? ` (${code})` : ""}.`,
  );
  process.exit(1);
});

console.log(`Career Arsenal is running at ${server.url}  (Ctrl+C to stop)`);

let stopping = false;
function stop(signal: string): void {
  // The handlers stay on, so a second signal during the drain is ignored instead of killing the process.
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, finishing open requests...`);
  server.close().then(
    () => {
      console.log("Stopped.");
      process.exit(0);
    },
    () => {
      console.error("Stopped with an error.");
      process.exit(1);
    },
  );
}

process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
