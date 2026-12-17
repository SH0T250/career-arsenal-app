import { PortInUseError, startServer, systemCode } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { appRoutes } from "../src/server/routes.ts";
import { repoRootFromImport } from "../src/paths.ts";

const repoRoot = repoRootFromImport(import.meta.url);

let config;
try {
  config = loadConfig(process.env, repoRoot);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not read the settings.");
  process.exit(1);
}

const server = await startServer({
  port: config.port,
  staticDir: config.staticDir,
  routes: appRoutes(repoRoot),
}).catch((error: unknown) => {
  // Our port message is plain words. Any other error prints a system code only, never a path.
  const code = systemCode(error);
  console.error(
    error instanceof PortInUseError
      ? error.message
      : `Could not start the server${code ? ` (${code})` : ""}.`,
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
