import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tag = "v3.0.0";
const windows = process.platform === "win32";
const archiveName = "career-arsenal-" + tag + (windows ? ".zip" : ".tar.gz");
const marker = "tagged release content\n";

let temp = "";
let assetsDir = "";
let server: Server | undefined;
let base = "";
let tampered = false;
let psScript = "";
const requests: string[] = [];

function git(repo: string, ...args: string[]): void {
  execFileSync(
    "git",
    [
      "-C",
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      ...args,
    ],
    { stdio: "pipe" },
  );
}

function put(repo: string, path: string, content: string): void {
  const file = join(repo, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function archiveData(): Buffer {
  const data = readFileSync(join(assetsDir, archiveName));
  return tampered ? Buffer.from("tampered archive") : data;
}

function metadata(urlBase: string): string {
  return JSON.stringify({
    tag_name: tag,
    draft: false,
    prerelease: false,
    tarball_url: urlBase + "/unexpected-fallback",
    zipball_url: urlBase + "/unexpected-fallback",
    assets: [
      "career-arsenal-" + tag + ".tar.gz",
      "career-arsenal-" + tag + ".zip",
      "SHA256SUMS",
    ].map((name) => ({
      name,
      state: "uploaded",
      browser_download_url: urlBase + "/assets/" + name,
    })),
  });
}

function served(path: string): Buffer | undefined {
  const apiPath = "/repos/SH0T250/career-arsenal-app/releases/tags/" + tag;
  if (path === apiPath) {
    return Buffer.from(metadata(windows ? base : "https://fixtures.example.test"));
  }
  if (path === "/assets/" + archiveName) return archiveData();
  if (path === "/assets/SHA256SUMS") return readFileSync(join(assetsDir, "SHA256SUMS"));
  return undefined;
}

beforeAll(async () => {
  temp = mkdtempSync(join(tmpdir(), "ca-release-compat-"));
  const repo = join(temp, "repo");
  mkdirSync(repo);
  git(repo, "init", "--quiet");
  put(repo, "package.json", JSON.stringify({ name: "career-arsenal", version: "3.0.0" }));
  put(
    repo,
    "package-lock.json",
    JSON.stringify({
      name: "career-arsenal",
      version: "3.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "career-arsenal", version: "3.0.0" } },
    }),
  );
  for (const name of ["serve", "launch", "demo"]) {
    put(repo, "arsenal/scripts/" + name + ".ts", "export {};\n");
  }
  put(repo, "engine/placeholder.txt", "engine\n");
  put(repo, "arsenal/release-marker.txt", marker);
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "tagged release");
  git(repo, "tag", "-a", tag, "-m", "release");
  put(repo, "arsenal/release-marker.txt", "later unreleased content\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "later change");

  assetsDir = join(temp, "assets");
  execFileSync(
    process.execPath,
    [
      join(repoRoot, "scripts", "release-assets.ts"),
      "--tag",
      tag,
      "--out",
      assetsDir,
      "--repo",
      repo,
    ],
    { stdio: "pipe" },
  );

  server = createServer((req, res) => {
    const path = req.url ?? "";
    requests.push(path);
    const body = served(path);
    if (!body) {
      res.statusCode = 404;
      res.end("missing");
      return;
    }
    res.end(body);
  });
  const listening = server;
  await new Promise<void>((done) => listening.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture server has no port.");
  base = "http://127.0.0.1:" + String(address.port);

  if (windows) {
    const original = readFileSync(join(repoRoot, "install.ps1"), "utf8");
    const apiLine = '$script:ApiBase = "https://api.github.com/repos/$($script:RepoSlug)"';
    expect(original).toContain(apiLine);
    psScript = join(temp, "install.ps1");
    // The fixture server uses HTTP, so this copy rewrites HTTPS URLs and checks.
    // This compatibility test does not check rejection of non-HTTPS download URLs.
    writeFileSync(
      psScript,
      original
        .replace(apiLine, '$script:ApiBase = "' + base + '/repos/$($script:RepoSlug)"')
        .replaceAll("https://", "http://"),
    );
  } else {
    const bin = join(temp, "shim");
    mkdirSync(bin);
    const shim = join(bin, "curl");
    writeFileSync(
      shim,
      [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "const args = process.argv.slice(2);",
        "const out = args[args.indexOf('-o') + 1];",
        "const url = new URL(args[args.length - 1]);",
        "const path = url.pathname;",
        "(async () => {",
        "  const response = await fetch(" + JSON.stringify(base) + " + path);",
        "  const data = Buffer.from(await response.arrayBuffer());",
        "  if (response.ok) fs.writeFileSync(out, data);",
        "  process.stdout.write(String(response.status));",
        "})().catch((error) => { console.error(error); process.exit(1); });",
        "",
      ].join("\n"),
    );
    chmodSync(shim, 0o755);
  }
}, 60_000);

afterAll(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((done) => server?.close(() => done()));
  }
  if (temp) rmSync(temp, { recursive: true, force: true });
});

async function install(name: string) {
  const root = join(temp, name);
  mkdirSync(root);
  const installDir = join(root, "inst");
  const dataDir = join(root, "data");
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "" };
  delete env["CAREER_OPS_ROOT"];
  delete env["CAREER_OPS_DATA_DIR"];
  let command = "bash";
  let args: string[];
  if (windows) {
    command = "powershell.exe";
    args = [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      psScript,
      "-Version",
      tag,
      "-InstallDir",
      installDir,
      "-DataDir",
      dataDir,
      "-NoPath",
      "-NoShortcut",
    ];
  } else {
    env["PATH"] = join(temp, "shim") + delimiter + (process.env["PATH"] ?? "");
    args = [
      join(repoRoot, "install.sh"),
      "--version",
      tag,
      "--install-dir",
      installDir,
      "--data-dir",
      dataDir,
      "--bin-dir",
      join(root, "bin"),
    ];
  }
  requests.length = 0;
  const result = await new Promise<{ status: number | null; output: string }>((done, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      output += chunk;
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Installer timed out.\n" + output));
    }, 120_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      done({ status, output });
    });
  });
  return { ...result, installDir };
}

describe("installers and archives built by scripts/release-assets.ts", () => {
  it("verifies and extracts the tagged release archive with the generated SHA256SUMS", async () => {
    tampered = false;
    const data = readFileSync(join(assetsDir, archiveName));
    const hash = createHash("sha256").update(data).digest("hex");
    const sums = readFileSync(join(assetsDir, "SHA256SUMS"), "utf8");
    expect(sums.split("\n")).toContain(hash + "  " + archiveName);

    const result = await install("valid");
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("Verified SHA-256 checksum");
    expect(
      readFileSync(join(result.installDir, "app", "arsenal", "release-marker.txt"), "utf8"),
    ).toBe(marker);
    expect(existsSync(join(result.installDir, "app", "career-arsenal-" + tag))).toBe(false);
    expect(requests).toContain("/assets/" + archiveName);
    expect(requests).toContain("/assets/SHA256SUMS");
    expect(requests).not.toContain("/unexpected-fallback");
  }, 150_000);

  it("rejects a tampered release archive before extracting it", async () => {
    tampered = true;
    const result = await install("tampered");
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toContain("SHA-256 checksum mismatch");
    expect(existsSync(join(result.installDir, "app"))).toBe(false);
    expect(requests).toContain("/assets/" + archiveName);
    expect(requests).toContain("/assets/SHA256SUMS");
    expect(requests).not.toContain("/unexpected-fallback");
  }, 150_000);
});
