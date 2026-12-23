import { applyAnswerAction, buildAnswerBank, lookupAnswer } from "../src/answers/bank.ts";
import { answerActionSchema } from "../src/answers/schema.ts";
import { openWorkspaceDatabase } from "../src/db/workspace.ts";
import { repoRootFromImport } from "../src/paths.ts";
import { loadConfig } from "../src/server/config.ts";

const USAGE =
  'usage: node arsenal/scripts/answers.ts lookup "<question>" | need --question Q [--row N] [--company C] | learn --question Q --answer A [--row N] [--company C] | list';

function readFlag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return args[index + 1];
}

function parseRow(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

const [cmd, ...rest] = process.argv.slice(2);
if (
  !cmd ||
  (cmd !== "lookup" && cmd !== "need" && cmd !== "learn" && cmd !== "list") ||
  (cmd === "lookup" && rest.length === 0)
) {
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
  if (cmd === "lookup") {
    const out = lookupAnswer(workspaceDb.db, config.dataRoot, rest.join(" "));
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === "need" || cmd === "learn") {
    const rawRow = readFlag(rest, "row");
    const row = parseRow(rawRow);
    if (rawRow !== undefined && row === undefined) {
      console.log(JSON.stringify({ ok: false, error: "row must be a positive safe integer" }));
      process.exitCode = 1;
    } else {
      const company = readFlag(rest, "company");
      const rawAction =
        cmd === "need"
          ? {
              action: "need" as const,
              question: readFlag(rest, "question") ?? "",
              ...(row !== undefined ? { row } : {}),
              ...(company !== undefined ? { company } : {}),
            }
          : {
              action: "learn" as const,
              question: readFlag(rest, "question") ?? "",
              answer: readFlag(rest, "answer") ?? "",
              ...(row !== undefined ? { row } : {}),
              ...(company !== undefined ? { company } : {}),
            };
      const parsed = answerActionSchema.safeParse(rawAction);
      if (!parsed.success) {
        console.log(
          JSON.stringify({
            ok: false,
            error: parsed.error.issues[0]?.message ?? "Invalid arguments",
          }),
        );
        process.exitCode = 1;
      } else {
        const out = applyAnswerAction(workspaceDb.db, parsed.data);
        console.log(JSON.stringify(out));
        if (!out.ok) process.exitCode = 1;
      }
    }
  } else {
    const bank = buildAnswerBank(workspaceDb.db, config.dataRoot);
    console.log(
      JSON.stringify(
        {
          standing: bank.standing.length,
          saved: bank.saved.length,
          needed: bank.needed.length,
          review: bank.review.length,
          learned: bank.learned.length,
        },
        null,
        2,
      ),
    );
  }
} finally {
  workspaceDb.close();
}
