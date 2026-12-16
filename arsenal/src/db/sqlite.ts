import { createRequire } from "node:module";

/**
 * Loads Node's built-in SQLite module.
 *
 * Node 22 prints "SQLite is an experimental feature" the first time the module
 * loads. The module needs no flag from 22.13 on, and package.json requires
 * 22.18, so that line is noise for our users. This loader drops exactly that
 * one warning while the module loads and puts process.emitWarning back right
 * after. Every other warning, including other experimental ones, still prints.
 * Newer Node releases may print nothing here (Node 24.22.3 did not when checked,
 * Node 22.18.0 did), and then the filter has nothing to do.
 */

export type Sqlite = typeof import("node:sqlite");

const SQLITE_WARNING = /^SQLite is an experimental feature/;

function isSqliteWarning(warning: unknown, rest: readonly unknown[]): boolean {
  const message = warning instanceof Error ? warning.message : warning;
  if (typeof message !== "string" || !SQLITE_WARNING.test(message)) return false;
  // emitWarning(message, type) or emitWarning(message, { type }).
  const option = rest[0];
  const type =
    warning instanceof Error
      ? warning.name
      : typeof option === "object" && option !== null && "type" in option
        ? option.type
        : option;
  return type === "ExperimentalWarning";
}

let loaded: Sqlite | undefined;

export function loadSqlite(): Sqlite {
  if (loaded) return loaded;
  const original = process.emitWarning;
  const filtered = function (this: NodeJS.Process, warning: unknown, ...rest: unknown[]): void {
    if (isSqliteWarning(warning, rest)) return;
    Reflect.apply(original, this, [warning, ...rest]);
  };
  process.emitWarning = filtered as typeof process.emitWarning;
  try {
    // createRequire loads the built-in the same way under plain Node and under Vitest.
    loaded = createRequire(import.meta.url)("node:sqlite") as Sqlite;
  } finally {
    process.emitWarning = original;
  }
  return loaded;
}
