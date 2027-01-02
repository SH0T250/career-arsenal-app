import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const installPs1Path = join(repoRoot, "install.ps1");
const tag = "v9.9.9";
const archiveName = "career-arsenal-" + tag + ".zip";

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

function zipArchive(prefix: string): Buffer {
  const dir = makeTempDir("ca-zip-");
  const out = join(dir, "archive.zip");
  execFileSync("git", [
    "-C",
    repoRoot,
    "archive",
    "--format=zip",
    "--prefix=" + prefix + "/",
    "-o",
    out,
    "HEAD",
  ]);
  return readFileSync(out);
}

describe.runIf(process.platform === "win32")("install.ps1 release archive selection", () => {
  it("accepts the uploaded zip and rejects a tampered zip, and falls back when assets are absent", async () => {
    const shellExe = spawnSync("pwsh", ["-v"]).status === 0 ? "pwsh" : "powershell.exe";
    const uploaded = zipArchive("career-arsenal-" + tag);
    const fallback = zipArchive("SH0T250-career-arsenal-app-deadbee");
    const sums = sha256(uploaded) + "  " + archiveName + "\n";

    const files = new Map<string, Buffer>();
    const server = createServer((req, res) => {
      const body = files.get(req.url ?? "");
      if (!body) {
        res.statusCode = 404;
        res.end("missing");
        return;
      }
      res.statusCode = 200;
      res.end(body);
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const base = "http://127.0.0.1:" + String(address.port);

    const script = readFileSync(installPs1Path, "utf8")
      .replace(
        '$script:ApiBase = "https://api.github.com/repos/$($script:RepoSlug)"',
        '$script:ApiBase = "' + base + '/repos/$($script:RepoSlug)"',
      )
      .replaceAll("https://", "http://");
    const scriptPath = join(makeTempDir("ca-ps-script-"), "install.ps1");
    writeFileSync(scriptPath, script);

    const runCase = async (name: string, assets: unknown[], archive: Buffer) => {
      const root = makeTempDir("ca-ps-" + name + "-");
      files.clear();
      files.set("/assets/" + archiveName, archive);
      files.set("/assets/SHA256SUMS", Buffer.from(sums));
      files.set("/zipball/" + tag, fallback);
      const meta = {
        tag_name: tag,
        draft: false,
        prerelease: false,
        zipball_url: base + "/zipball/" + tag,
        assets,
      };
      files.set(
        "/repos/SH0T250/career-arsenal-app/releases/tags/" + tag,
        Buffer.from(JSON.stringify(meta)),
      );
      const installDir = join(root, "inst");
      const dataDir = join(root, "data");
      const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
        (resolveRun, rejectRun) => {
          const child = spawn(
            shellExe,
            [
              "-NoProfile",
              "-ExecutionPolicy",
              "Bypass",
              "-File",
              scriptPath,
              "-Version",
              tag,
              "-InstallDir",
              installDir,
              "-DataDir",
              dataDir,
              "-NoPath",
              "-NoShortcut",
            ],
            {
              stdio: ["ignore", "pipe", "pipe"],
              env: { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "" },
            },
          );
          let stdout = "";
          let stderr = "";
          child.stdout.setEncoding("utf8");
          child.stderr.setEncoding("utf8");
          child.stdout.on("data", (chunk: string) => {
            stdout += chunk;
          });
          child.stderr.on("data", (chunk: string) => {
            stderr += chunk;
          });
          const timer = setTimeout(() => {
            child.kill();
            rejectRun(new Error("install.ps1 timed out"));
          }, 180_000);
          child.on("error", (err) => {
            clearTimeout(timer);
            rejectRun(err);
          });
          child.on("close", (status) => {
            clearTimeout(timer);
            resolveRun({ status, stdout, stderr });
          });
        },
      );
      return { result, installDir };
    };

    try {
      const asset = (name: string, path: string) => ({
        name,
        state: "uploaded",
        browser_download_url: base + path,
      });
      const ok = await runCase(
        "ok",
        [asset(archiveName, "/assets/" + archiveName), asset("SHA256SUMS", "/assets/SHA256SUMS")],
        uploaded,
      );
      expect(ok.result.status, ok.result.stdout + ok.result.stderr).toBe(0);
      expect(ok.result.stdout + ok.result.stderr).toContain(
        "Downloading " + tag + " release archive",
      );
      expect(ok.result.stdout + ok.result.stderr).toContain("Verified SHA-256 checksum");
      expect(existsSync(join(ok.installDir, "app", "package.json"))).toBe(true);

      const bad = await runCase(
        "bad",
        [asset(archiveName, "/assets/" + archiveName), asset("SHA256SUMS", "/assets/SHA256SUMS")],
        Buffer.concat([uploaded, Buffer.from("tamper")]),
      );
      expect(bad.result.status).not.toBe(0);
      expect(bad.result.stdout + bad.result.stderr).toContain("SHA-256 checksum mismatch");

      const fallbackRun = await runCase("fallback", [], fallback);
      expect(fallbackRun.result.status, fallbackRun.result.stdout + fallbackRun.result.stderr).toBe(
        0,
      );
      expect(fallbackRun.result.stdout + fallbackRun.result.stderr).toContain(
        "does not publish a SHA-256 checksum asset",
      );
      expect(existsSync(join(fallbackRun.installDir, "app", "package.json"))).toBe(true);
    } finally {
      server.close();
    }
  }, 240_000);
});
