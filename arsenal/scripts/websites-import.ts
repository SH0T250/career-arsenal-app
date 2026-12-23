#!/usr/bin/env node
/**
 * Build data/websites-directory.{json,csv,xlsx} for a Career Arsenal workspace.
 *
 * Usage:
 *   npm run websites:import -- --sample --out ./demo
 *   npm run websites:import -- --input ./rows.json --out /path/to/workspace
 *   npm run websites:import -- --values ./values.json --links ./links.json --out /path/to/workspace
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  SAMPLE_WEBSITE_ROWS,
  buildDirectoryFromRows,
  buildDirectoryFromSheetsExport,
  writeWebsitesDirectory,
  type RawWebsiteInput,
} from "../src/websites/builder.ts";

function argValue(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx < 0 || idx + 1 >= args.length) return null;
  return args[idx + 1] ?? null;
}

function main(): void {
  const args = process.argv.slice(2);
  const outRoot = argValue(args, "--out");
  if (!outRoot) {
    console.error("Missing required --out <data-root> argument.");
    process.exit(1);
  }

  const useSample = args.includes("--sample");
  const inputPath = argValue(args, "--input");
  const valuesPath = argValue(args, "--values");
  const linksPath = argValue(args, "--links");
  const generated = argValue(args, "--generated");
  const buildOpts = generated ? { generated } : {};

  let result;
  if (useSample) {
    result = buildDirectoryFromRows(SAMPLE_WEBSITE_ROWS, buildOpts);
  } else if (inputPath) {
    const raw = JSON.parse(readFileSync(resolve(inputPath), "utf8")) as RawWebsiteInput[];
    if (!Array.isArray(raw)) {
      console.error("--input file must contain a JSON array of website rows.");
      process.exit(1);
    }
    result = buildDirectoryFromRows(raw, buildOpts);
  } else if (valuesPath && linksPath) {
    const values = JSON.parse(readFileSync(resolve(valuesPath), "utf8")) as { values?: string[][] };
    const links = JSON.parse(readFileSync(resolve(linksPath), "utf8")) as Record<string, unknown>;
    result = buildDirectoryFromSheetsExport(values, links, buildOpts);
  } else {
    console.error("Pass --sample, --input <rows.json>, or both --values and --links.");
    process.exit(1);
  }

  writeWebsitesDirectory(resolve(outRoot), result.directory);
  console.log(
    JSON.stringify({
      rows: result.directory.rows.length,
      categories: result.directory.categories.length,
      dropped: result.dropped,
    }),
  );
}

main();
