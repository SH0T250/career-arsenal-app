import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const installShPath = join(repoRoot, "install.sh");
const tag = "v9.9.9";
const archiveName = "career-arsenal-" + tag + ".tar.gz";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function releaseArchive(): Buffer {
  const tar = execFileSync(
    "git",
    ["-C", repoRoot, "archive", "--format=tar", "--prefix=career-arsenal-" + tag + "/", "HEAD"],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  const gz = gzipSync(tar, { level: 9 });
  gz[9] = 255;
  return gz;
}

function githubStyleArchive(): Buffer {
  const tar = execFileSync(
    "git",
    [
      "-C",
      repoRoot,
      "archive",
      "--format=tar",
      "--prefix=SH0T250-career-arsenal-app-deadbee/",
      "HEAD",
    ],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  return gzipSync(tar, { level: 9 });
}

interface Fixture {
  readonly root: string;
  readonly bin: string;
}

function writeCurlShim(bin: string, files: Record<string, string>): void {
  mkdirSync(bin, { recursive: true });
  const map = join(bin, "map.json");
  writeFileSync(map, JSON.stringify(files));
  const shim = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "out=",
    "url=",
    "while [[ $# -gt 0 ]]; do",
    '  case "$1" in',
    '    -o) out="$2"; shift 2 ;;',
    "    -w) shift 2 ;;",
    "    -H|-K) shift 2 ;;",
    '    --proto|--proto-redir|--tlsv1.2) if [[ "$1" == --tlsv1.2 ]]; then shift; else shift 2; fi ;;',
    "    -*) shift ;;",
    '    *) url="$1"; shift ;;',
    "  esac",
    "done",
    'src="$(node -e \'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(m[process.argv[2]]||"")\' "' +
      map +
      '" "$url")"',
    'if [[ -z "$src" || ! -f "$src" ]]; then printf \'404\'; exit 0; fi',
    'cp "$src" "$out"',
    "printf '200'",
    "",
  ].join("\n");
  writeFileSync(join(bin, "curl"), shim);
  chmodSync(join(bin, "curl"), 0o755);
}

function makeFixture(options: {
  uploaded?: Buffer;
  fallback?: Buffer;
  sums?: string | null;
  uploadedState?: string;
}): Fixture {
  const root = makeTempDir("ca-release-fixture-");
  const files: Record<string, string> = {};
  const assets: { name: string; state: string; browser_download_url: string }[] = [];
  if (options.uploaded) {
    const path = join(root, archiveName);
    writeFileSync(path, options.uploaded);
    const url = "https://example.test/assets/" + archiveName;
    files[url] = path;
    assets.push({
      name: archiveName,
      state: options.uploadedState ?? "uploaded",
      browser_download_url: url,
    });
  }
  if (options.sums !== null && options.sums !== undefined) {
    const path = join(root, "SHA256SUMS");
    writeFileSync(path, options.sums);
    const url = "https://example.test/assets/SHA256SUMS";
    files[url] = path;
    assets.push({ name: "SHA256SUMS", state: "uploaded", browser_download_url: url });
  }
  const fallback = options.fallback ?? githubStyleArchive();
  const fallbackPath = join(root, "github-source.tar.gz");
  writeFileSync(fallbackPath, fallback);
  const tarball = "https://example.test/tarball/" + tag;
  files[tarball] = fallbackPath;
  const meta = {
    tag_name: tag,
    draft: false,
    prerelease: false,
    tarball_url: tarball,
    assets,
  };
  const metaPath = join(root, "release.json");
  writeFileSync(metaPath, JSON.stringify(meta));
  files["https://api.github.com/repos/SH0T250/career-arsenal-app/releases/tags/" + tag] = metaPath;
  const bin = join(root, "bin");
  writeCurlShim(bin, files);
  return { root, bin };
}

function runInstall(fixture: Fixture, extra: string[] = []) {
  const installDir = join(fixture.root, "inst");
  const dataDir = join(fixture.root, "data");
  const binDir = join(fixture.root, "cmd");
  const result = spawnSync(
    "bash",
    [
      installShPath,
      "--version",
      tag,
      "--install-dir",
      installDir,
      "--data-dir",
      dataDir,
      "--bin-dir",
      binDir,
      ...extra,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: fixture.bin + ":" + (process.env.PATH ?? ""), GITHUB_TOKEN: "" },
      timeout: 180_000,
    },
  );
  return { result, installDir };
}

describe.skipIf(process.platform === "win32")("install.sh release archive selection", () => {
  it("installs the uploaded release archive when SHA256SUMS matches", () => {
    const uploaded = releaseArchive();
    const sums =
      sha256(uploaded) +
      "  " +
      archiveName +
      "\n" +
      "0".repeat(64) +
      "  career-arsenal-" +
      tag +
      ".zip\n";
    const fixture = makeFixture({ uploaded, sums });
    const { result, installDir } = runInstall(fixture);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout + result.stderr).toContain("Downloading " + tag + " release archive");
    expect(result.stdout + result.stderr).toContain("Verified SHA-256 checksum");
    expect(existsSync(join(installDir, "app", "package.json"))).toBe(true);
  }, 180_000);

  it("rejects a tampered uploaded release archive", () => {
    const uploaded = releaseArchive();
    const sums = sha256(uploaded) + "  " + archiveName + "\n";
    const tampered = Buffer.concat([uploaded, Buffer.from("tamper")]);
    const fixture = makeFixture({ uploaded: tampered, sums });
    const { result, installDir } = runInstall(fixture);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain("SHA-256 checksum mismatch");
    expect(existsSync(join(installDir, "app"))).toBe(false);
  }, 180_000);

  it("falls back to GitHub's source archive when the release has no uploaded assets", () => {
    const fixture = makeFixture({ sums: null });
    const { result, installDir } = runInstall(fixture);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout + result.stderr).toContain("does not publish a SHA-256 checksum asset");
    expect(existsSync(join(installDir, "app", "package.json"))).toBe(true);
  }, 180_000);

  it("refuses an uploaded release archive when no checksum asset is published", () => {
    const fixture = makeFixture({ uploaded: releaseArchive(), sums: null });
    const { result } = runInstall(fixture);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain("no SHA256SUMS checksum asset");
  }, 60_000);
});
