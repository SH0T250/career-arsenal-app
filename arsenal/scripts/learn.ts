import { readFileSync } from "node:fs";
import { openWorkspaceDatabase } from "../src/db/workspace.ts";
import { learnPostActionSchema } from "../src/learn/schema.ts";
import { applyLearnAction, buildLearn } from "../src/learn/store.ts";
import { repoRootFromImport } from "../src/paths.ts";
import { loadConfig } from "../src/server/config.ts";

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
const config = loadConfig(process.env, repoRoot);
const workspaceDb = openWorkspaceDatabase(
  {
    dataRoot: config.dataRoot,
    engineDir: config.engineDir,
  },
  process.env,
);

try {
  if (cmd === "set-path") {
    const topic = readFlag(rest, "topic") ?? "";
    const filePath = readFlag(rest, "file");
    if (!filePath) {
      console.error(USAGE);
      process.exitCode = 2;
    } else {
      let steps: unknown;
      try {
        steps = JSON.parse(readFileSync(filePath, "utf8"));
      } catch (error) {
        const msg = error instanceof Error ? error.message : "unreadable file";
        console.error(`can't read --file: ${msg}`);
        process.exitCode = 2;
        steps = null;
      }
      if (steps !== null) {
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
          const out = applyLearnAction(workspaceDb.db, parsed.data);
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
