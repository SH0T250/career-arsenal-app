import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const installShPath = join(repoRoot, "install.sh");
const installPs1Path = join(repoRoot, "install.ps1");

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

// Runs a command in a new session with no controlling terminal, so an
// interactive prompt cannot read from /dev/tty, and fails after timeoutMs.
function runDetached(command: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], detached: true });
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
      child.kill("SIGKILL");
      reject(new Error(command + " timed out after " + String(timeoutMs) + " ms"));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

describe.skipIf(process.platform === "win32")("install.sh behavior on POSIX", () => {
  it("prints help and exits 0", () => {
    const out = execFileSync("bash", [installShPath, "--help"], { encoding: "utf8" });
    expect(out).toContain("Career Arsenal Installer");
    expect(out).toContain("--uninstall");
    expect(out).toContain("--demo");
    expect(out).toContain("--version");
  });

  it("rejects invalid flag combinations, nested directories, and unowned directories", () => {
    const tmp = makeTempDir("ca-inst-flags-");
    const run = (args: string[]) =>
      spawnSync("bash", [installShPath, ...args], { encoding: "utf8" });

    expect(run(["--purge"]).status).not.toBe(0);
    expect(run(["--uninstall", "--demo"]).status).not.toBe(0);
    expect(run(["--version", "v0.2.0", "--ref", "main"]).status).not.toBe(0);
    expect(run(["--install-dir", tmp, "--data-dir", join(tmp, "data")]).status).not.toBe(0);
    expect(run(["--install-dir", join(tmp, "app"), "--data-dir", tmp]).status).not.toBe(0);

    // Refuse overwriting or deleting a pre-existing non-empty directory without install-meta.json
    const unowned = join(tmp, "unowned");
    mkdirSync(unowned, { recursive: true });
    writeFileSync(join(unowned, "important.txt"), "do not delete\n");

    const overwriteRes = run([
      "--from-dir",
      repoRoot,
      "--install-dir",
      unowned,
      "--data-dir",
      join(tmp, "data"),
      "--bin-dir",
      join(tmp, "bin"),
    ]);
    expect(overwriteRes.status).not.toBe(0);
    expect(existsSync(join(unowned, "important.txt"))).toBe(true);

    const uninstallRes = run([
      "--uninstall",
      "--install-dir",
      unowned,
      "--data-dir",
      join(tmp, "data"),
      "--bin-dir",
      join(tmp, "bin"),
    ]);
    expect(uninstallRes.status).not.toBe(0);
    expect(existsSync(join(unowned, "important.txt"))).toBe(true);
  });

  it("fails cleanly with next steps when Node.js is unsupported (Node 23)", () => {
    const tmp = makeTempDir("ca-inst-node23-");
    const fakeBin = join(tmp, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "node"), "#!/usr/bin/env bash\necho v23.1.0\n");
    writeFileSync(join(fakeBin, "npm"), "#!/usr/bin/env bash\necho 10.9.0\n");
    chmodSync(join(fakeBin, "node"), 0o755);
    chmodSync(join(fakeBin, "npm"), 0o755);

    const res = spawnSync(
      "bash",
      [
        installShPath,
        "--from-dir",
        repoRoot,
        "--install-dir",
        join(tmp, "app"),
        "--data-dir",
        join(tmp, "data"),
        "--bin-dir",
        join(tmp, "bin"),
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
      },
    );

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("Node.js v23.1.0 is not supported");
    expect(res.stderr).toContain("https://nodejs.org/");
    expect(existsSync(join(tmp, "app"))).toBe(false);
  });

  it("fails cleanly when Node.js is missing from PATH", () => {
    const hasSysNode =
      spawnSync("/bin/sh", ["-c", "PATH=/usr/bin:/bin command -v node"]).status === 0;
    if (hasSysNode) return;

    const tmp = makeTempDir("ca-inst-nonode-");
    const res = spawnSync(
      "/bin/bash",
      [
        installShPath,
        "--from-dir",
        repoRoot,
        "--install-dir",
        join(tmp, "app"),
        "--data-dir",
        join(tmp, "data"),
        "--bin-dir",
        join(tmp, "bin"),
      ],
      {
        encoding: "utf8",
        env: { HOME: process.env.HOME ?? tmp, PATH: "/usr/bin:/bin" },
      },
    );
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("node/npm was not found on PATH");
    expect(res.stderr).toContain("https://nodejs.org/");
    expect(existsSync(join(tmp, "app"))).toBe(false);
  });

  it("installs with spaces and apostrophes in paths, upgrades keeping data, uninstalls, and purges", async () => {
    const tmp = makeTempDir("ca-o'brien-");
    const installDir = join(tmp, "app home");
    const dataDir = join(tmp, "o'brien data");
    const binDir = join(tmp, "bin");

    const installArgs = [
      installShPath,
      "--from-dir",
      repoRoot,
      "--install-dir",
      installDir,
      "--data-dir",
      dataDir,
      "--bin-dir",
      binDir,
    ];

    // 1. Fresh install
    const r1 = spawnSync("bash", installArgs, { encoding: "utf8" });
    expect(r1.status).toBe(0);
    expect(existsSync(join(installDir, "app", "package.json"))).toBe(true);
    expect(existsSync(join(installDir, "install-meta.json"))).toBe(true);
    expect(existsSync(join(binDir, "career-arsenal"))).toBe(true);
    expect(readFileSync(join(installDir, "app", "engine", ".career-ops-data"), "utf8").trim()).toBe(
      dataDir,
    );

    const versionOut = execFileSync(join(binDir, "career-arsenal"), ["version"], {
      encoding: "utf8",
    });
    expect(versionOut).toContain("Career Arsenal");

    // Seed user data file to verify upgrade + uninstall preserve it.
    const userFile = join(dataDir, "cv.md");
    writeFileSync(userFile, "# My Resume\n");

    // 2. Idempotent re-run upgrades in place and preserves user data.
    const r2 = spawnSync("bash", installArgs, { encoding: "utf8" });
    expect(r2.status).toBe(0);
    expect(r2.stdout).toContain("Upgraded Career Arsenal");
    expect(readFileSync(userFile, "utf8")).toBe("# My Resume\n");

    // 3. Uninstall removes app code and shim while keeping user data.
    const r3 = spawnSync("bash", [installShPath, "--uninstall", "--install-dir", installDir], {
      encoding: "utf8",
    });
    expect(r3.status).toBe(0);
    expect(existsSync(installDir)).toBe(false);
    expect(existsSync(join(binDir, "career-arsenal"))).toBe(false);
    expect(readFileSync(userFile, "utf8")).toBe("# My Resume\n");

    // 4. --purge without --yes fails safely in non-interactive mode.
    // detached starts a new session with no controlling terminal, so the
    // installer cannot prompt on /dev/tty even when the test runs in a terminal.
    const r4 = await runDetached(
      "bash",
      [
        installShPath,
        "--uninstall",
        "--purge",
        "--install-dir",
        installDir,
        "--data-dir",
        dataDir,
        "--bin-dir",
        binDir,
      ],
      30_000,
    );
    expect(r4.status).not.toBe(0);
    expect(r4.stderr).toContain("non-interactive mode without --yes");
    expect(existsSync(userFile)).toBe(true);

    // 5. --purge --yes removes user data.
    const r5 = spawnSync(
      "bash",
      [
        installShPath,
        "--uninstall",
        "--purge",
        "--yes",
        "--install-dir",
        installDir,
        "--data-dir",
        dataDir,
        "--bin-dir",
        binDir,
      ],
      { encoding: "utf8" },
    );
    expect(r5.status).toBe(0);
    expect(existsSync(dataDir)).toBe(false);
  }, 60_000);
});

describe.runIf(process.platform === "win32")("install.ps1 behavior on Windows", () => {
  it("prints help and rejects invalid flags, nested paths, and unowned directories", () => {
    const shellExe = spawnSync("pwsh", ["-v"]).status === 0 ? "pwsh" : "powershell.exe";
    const run = (args: string[]) =>
      spawnSync(
        shellExe,
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installPs1Path, ...args],
        { encoding: "utf8" },
      );

    const help = run(["-Help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Career Arsenal Installer");
    expect(help.stdout).toContain("-Uninstall");

    expect(run(["-Purge"]).status).not.toBe(0);
    expect(run(["-Uninstall", "-Demo"]).status).not.toBe(0);

    const tmp = makeTempDir("ca-win-flags-");
    expect(run(["-InstallDir", tmp, "-DataDir", join(tmp, "data")]).status).not.toBe(0);

    const unowned = join(tmp, "unowned");
    mkdirSync(unowned, { recursive: true });
    writeFileSync(join(unowned, "keep.txt"), "keep\n");
    expect(run(["-Uninstall", "-InstallDir", unowned, "-NoPath", "-NoShortcut"]).status).not.toBe(
      0,
    );
    expect(existsSync(join(unowned, "keep.txt"))).toBe(true);
    // Starts six separate PowerShell processes, which can exceed the default 5 seconds on CI.
  }, 60_000);
});
