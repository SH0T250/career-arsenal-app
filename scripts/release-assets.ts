import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

export const CHECKSUM_FILE = "SHA256SUMS";

// Same version-tag format that the Career Arsenal installers accept.
const TAG_PATTERN = /^v?[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$/;

export interface ReleaseAssets {
  readonly tag: string;
  readonly commit: string;
  readonly tarGz: string;
  readonly zip: string;
  readonly checksums: string;
}

export function validateTag(tag: string): string {
  if (tag.length > 100 || !TAG_PATTERN.test(tag) || tag.includes("..")) {
    throw new Error("Invalid release tag. Use a version such as v0.2.0.");
  }
  return tag;
}

function git(repo: string, args: string[]): Buffer {
  return execFileSync(
    "git",
    [
      "--no-replace-objects",
      "-c",
      "core.autocrlf=false",
      "-c",
      "core.eol=lf",
      "-c",
      "tar.umask=0022",
      "-C",
      repo,
      ...args,
    ],
    {
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      // Git writes ZIP timestamps in the local time zone.
      env: { ...process.env, TZ: "UTC0" },
    },
  );
}

export function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function resolveTag(repo: string, tag: string): string {
  validateTag(tag);
  let commit: string;
  try {
    commit = git(repo, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`])
      .toString("utf8")
      .trim();
  } catch {
    throw new Error(`Release tag ${tag} was not found or does not point to a commit.`);
  }
  if (!/^[0-9a-f]{40,64}$/.test(commit)) {
    throw new Error(`Could not resolve release tag ${tag}.`);
  }
  return commit;
}

export function buildReleaseAssets(repo: string, tag: string, outDir: string): ReleaseAssets {
  const commit = resolveTag(repo, tag);
  const output = resolve(outDir);
  if (existsSync(output)) {
    const stat = lstatSync(output);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`Output path must be a directory: ${output}`);
    }
    if (readdirSync(output).length > 0) {
      throw new Error(`Output directory is not empty: ${output}`);
    }
  }

  const base = `career-arsenal-${tag}`;
  const prefix = `--prefix=${base}/`;
  const tar = git(repo, ["archive", "--format=tar", prefix, commit]);
  const zipData = git(repo, ["archive", "--format=zip", prefix, commit]);
  const tarGz = gzipSync(tar, { level: 9 });
  // gzip records an operating-system byte; set it to "unknown" on every platform.
  tarGz[9] = 255;

  const files: [string, Buffer][] = [
    [`${base}.tar.gz`, tarGz],
    [`${base}.zip`, zipData],
  ];
  const checksums = files.map(([name, data]) => `${sha256(data)}  ${name}\n`).join("");

  mkdirSync(output, { recursive: true });
  for (const [name, data] of files) {
    writeFileSync(join(output, name), data, { flag: "wx" });
  }
  writeFileSync(join(output, CHECKSUM_FILE), checksums, { flag: "wx" });
  return {
    tag,
    commit,
    tarGz: join(output, `${base}.tar.gz`),
    zip: join(output, `${base}.zip`),
    checksums: join(output, CHECKSUM_FILE),
  };
}

/** CI uses a temporary local tag name without creating a tag in the repository. */
export function buildCurrentCommitAssets(
  repo: string,
  outDir: string,
  nameTag = "v0.0.0-ci",
): ReleaseAssets {
  const temp = mkdtempSync(join(tmpdir(), "career-arsenal-release-"));
  try {
    validateTag(nameTag);
    const clone = join(temp, "repo");
    execFileSync(
      "git",
      ["clone", "--quiet", "--shared", "--no-checkout", "--", resolve(repo), clone],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const head = git(repo, ["rev-parse", "--verify", "HEAD^{commit}"]).toString("utf8").trim();
    const existing = git(clone, ["tag", "--list", nameTag]).toString("utf8").trim();
    if (existing) git(clone, ["tag", "--delete", nameTag]);
    git(clone, ["update-ref", `refs/tags/${nameTag}`, head]);
    return buildReleaseAssets(clone, nameTag, outDir);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function main(args: string[]): void {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      tag: { type: "string" },
      current: { type: "boolean" },
      out: { type: "string" },
      repo: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const usage =
    "Usage: node scripts/release-assets.ts (--tag <vX.Y.Z> | --current) --out <empty-directory> [--repo <directory>]";
  if (values.help) {
    console.log(usage);
    return;
  }
  if (!values.out || (values.tag !== undefined) === (values.current === true)) {
    throw new Error(usage);
  }
  const here = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
  const repo = resolve(values.repo ?? here);
  const result = values.current
    ? buildCurrentCommitAssets(repo, values.out)
    : buildReleaseAssets(repo, values.tag ?? "", values.out);
  console.log(`Built release assets for ${result.tag} from commit ${result.commit}.`);
  console.log(readFileSync(result.checksums, "utf8").trimEnd());
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
