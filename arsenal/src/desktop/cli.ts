import {
  launcherCliOptionsSchema,
  launcherCommandSchema,
  portSchema,
  type LauncherCliOptions,
  type LauncherCommand,
} from "./schema.ts";

export type ParseCliResult =
  | { readonly kind: "ok"; readonly options: LauncherCliOptions }
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly reason: string };

/**
 * Pure CLI argument parser for arsenal/scripts/launch.ts.
 * Unknown commands or flags return kind: "error" so the CLI exits 2 with usage.
 */
export function parseLauncherArgs(argv: readonly string[]): ParseCliResult {
  let command: LauncherCommand | undefined;
  let port: number | undefined;
  let headless = false;
  let dryRun = false;
  let targetDir: string | undefined;
  let iconPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      return { kind: "help" };
    }
    if (arg === "--headless") {
      headless = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--port") {
      const next = argv[i + 1];
      if (next === undefined || !/^\d+$/.test(next)) {
        return { kind: "error", reason: "Expected a numeric port after --port." };
      }
      const parsedPort = portSchema.safeParse(Number(next));
      if (!parsedPort.success) {
        return {
          kind: "error",
          reason: "Port must be an integer between 1 and 65535 (excluding 80).",
        };
      }
      port = parsedPort.data;
      i += 1;
      continue;
    }
    if (arg.startsWith("--port=")) {
      const raw = arg.slice("--port=".length);
      if (!/^\d+$/.test(raw)) {
        return { kind: "error", reason: "Expected a numeric port after --port=." };
      }
      const parsedPort = portSchema.safeParse(Number(raw));
      if (!parsedPort.success) {
        return {
          kind: "error",
          reason: "Port must be an integer between 1 and 65535 (excluding 80).",
        };
      }
      port = parsedPort.data;
      continue;
    }
    if (arg === "--target-dir") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return { kind: "error", reason: "Expected a directory path after --target-dir." };
      }
      targetDir = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--target-dir=")) {
      const raw = arg.slice("--target-dir=".length);
      if (!raw) {
        return { kind: "error", reason: "Expected a directory path after --target-dir=." };
      }
      targetDir = raw;
      continue;
    }
    if (arg === "--icon") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return { kind: "error", reason: "Expected an icon file path after --icon." };
      }
      iconPath = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--icon=")) {
      const raw = arg.slice("--icon=".length);
      if (!raw) {
        return { kind: "error", reason: "Expected an icon file path after --icon=." };
      }
      iconPath = raw;
      continue;
    }
    if (arg.startsWith("-")) {
      return { kind: "error", reason: `Unknown option "${arg}".` };
    }
    if (command !== undefined) {
      return { kind: "error", reason: `Unexpected extra argument "${arg}".` };
    }
    const parsedCommand = launcherCommandSchema.safeParse(arg);
    if (!parsedCommand.success) {
      return { kind: "error", reason: `Unknown command "${arg}".` };
    }
    command = parsedCommand.data;
  }

  const options = launcherCliOptionsSchema.parse({
    command: command ?? "open",
    headless,
    dryRun,
    ...(port !== undefined ? { port } : {}),
    ...(targetDir !== undefined ? { targetDir } : {}),
    ...(iconPath !== undefined ? { iconPath } : {}),
  });

  return { kind: "ok", options };
}
