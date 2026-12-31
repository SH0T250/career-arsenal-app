import { readFileSync, statSync } from "node:fs";
import { openWorkspaceDatabase } from "../src/db/workspace.ts";
import { learnPostActionSchema } from "../src/learn/schema.ts";
import { applyLearnAction, buildLearn } from "../src/learn/store.ts";
import { repoRootFromImport } from "../src/paths.ts";
import { loadConfig } from "../src/server/config.ts";

const MAX_CLI_STEPS_BYTES = 512 * 1024;
const USAGE =
  "usage: node arsenal/scripts/learn.ts set-path --topic <id> --file <steps.json> | list";

function readFlag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return args[index + 1];
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd !== "set-path" && cmd !== "list") {
  console.error(USAGE);
  process.exit(2);
}

const repoRoot = repoRootFromImport(import.meta.url);
let config;
let workspaceDb;
try {
  config = loadConfig(process.env, repoRoot);
  workspaceDb = openWorkspaceDatabase(
    {
      dataRoot: config.dataRoot,
      engineDir: config.engineDir,
    },
    process.env,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not open workspace database.");
  process.exit(1);
}

try {
  if (cmd === "set-path") {
    const topic = readFlag(rest, "topic") ?? "";
    const filePath = readFlag(rest, "file");
    if (!filePath) {
      console.error(USAGE);
      process.exitCode = 2;
    } else {
      let steps: unknown;
      let readOk = false;
      try {
        const st = statSync(filePath);
        if (!st.isFile() || st.size > MAX_CLI_STEPS_BYTES) {
          throw new Error("steps file must be a regular file under 512 KB");
        }
        steps = JSON.parse(readFileSync(filePath, "utf8"));
        readOk = true;
      } catch (error) {
        const msg = error instanceof Error ? error.message : "unreadable file";
        console.error(`can't read --file: ${msg}`);
        process.exitCode = 2;
      }
      if (readOk) {
        const parsed = learnPostActionSchema.safeParse({
          action: "setPath",
          topic,
          steps,
        });
        if (!parsed.success) {
          console.log(
            JSON.stringify({
              ok: false,
              error: parsed.error.issues[0]?.message ?? "Invalid steps payload.",
            }),
          );
          process.exitCode = 1;
        } else {
          const out = applyLearnAction(workspaceDb.db, parsed.data, { dataRoot: config.dataRoot });
          console.log(JSON.stringify(out));
          if (!out.ok) process.exitCode = 1;
        }
      }
    }
  } else {
    const learn = buildLearn(workspaceDb.db, config.dataRoot);
    for (const t of learn.topics) {
      console.log(
        `${t.id}\t${t.doneCount}/${t.steps.length}\t${t.name}${t.steps.length ? "" : "  (waiting for a path)"}`,
      );
    }
  }
} finally {
  workspaceDb.close();
}
