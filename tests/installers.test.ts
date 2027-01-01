import { execFileSync, spawnSync } from "node:child_process";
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

describe("installer script contracts", () => {
  it("install.sh enforces strict mode, wraps execution in main, and avoids sudo", () => {
    const content = readFileSync(installShPath, "utf8");
    const nonEmptyLines = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    expect(content).toContain("#!/usr/bin/env bash");
    expect(content).toContain("set -euo pipefail");
    expect(content).toContain("main() {");
    expect(nonEmptyLines[nonEmptyLines.length - 1]).toBe('main "$@"');
    const codeLines = nonEmptyLines.filter((l) => !l.startsWith("#")).join("\n");
    expect(codeLines).not.toMatch(/\bsudo\b/);
    expect(content).toContain("--version");
    expect(content).toContain("--ref");
    expect(content).toContain("--from-dir");
    expect(content).toContain("--demo");
    expect(content).toContain("--uninstall");
    expect(content).toContain("--purge");
    expect(content).toContain("--yes");
  });

  it("install.ps1 enforces strict mode, wraps execution in a function, and supports all flags", () => {
    const content = readFileSync(installPs1Path, "utf8");

    expect(content).toContain("Set-StrictMode -Version Latest");
    expect(content).toContain('$ErrorActionPreference = "Stop"');
    expect(content).toContain("function Invoke-CareerArsenalInstaller");
    expect(content).toContain("Invoke-CareerArsenalInstaller");
    expect(content).toContain("[string]$Version");
    expect(content).toContain("[string]$Ref");
    expect(content).toContain("[string]$FromDir");
    expect(content).toContain("[switch]$Demo");
    expect(content).toContain("[switch]$Uninstall");
    expect(content).toContain("[switch]$Purge");
    expect(content).toContain("[switch]$Yes");
    expect(content).toContain("[switch]$NoPath");
    expect(content).toContain("[switch]$NoShortcut");
  });
});

describe.skipIf(process.platform === "win32")("install.sh behavior on POSIX", () => {
  it("prints help and exits 0", () => {
    const out = execFileSync("bash", [installShPath, "--help"], { encoding: "utf8" });
    expect(out).toContain("Career Arsenal Installer");
    expect(out).toContain("--uninstall");
    expect(out).toContain("--demo");
  });

  it("rejects invalid flag combinations and nested install/data directories", () => {
    const tmp = makeTempDir("ca-inst-flags-");
    const run = (args: string[]) =>
      spawnSync("bash", [installShPath, ...args], { encoding: "utf8" });

    expect(run(["--purge"]).status).not.toBe(0);
    expect(run(["--uninstall", "--demo"]).status).not.toBe(0);
    expect(run(["--version", "v0.2.0", "--ref", "main"]).status).not.toBe(0);
    expect(run(["--install-dir", tmp, "--data-dir", join(tmp, "data")]).status).not.toBe(0);
    expect(run(["--install-dir", join(tmp, "app"), "--data-dir", tmp]).status).not.toBe(0);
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

  it("installs from local dir, upgrades idempotently keeping user data, uninstalls, and purges", () => {
    const tmp = makeTempDir("ca-inst-e2e-");
    const installDir = join(tmp, "install");
    const dataDir = join(tmp, "data");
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
    expect(r1.stdout).toContain('export PATH="');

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

    // 3. Uninstall removes app code and shim but keeps user data.
    const r3 = spawnSync(
      "bash",
      [
        installShPath,
        "--uninstall",
        "--install-dir",
        installDir,
        "--data-dir",
        dataDir,
        "--bin-dir",
        binDir,
      ],
      { encoding: "utf8" },
    );
    expect(r3.status).toBe(0);
    expect(existsSync(installDir)).toBe(false);
    expect(existsSync(join(binDir, "career-arsenal"))).toBe(false);
    expect(readFileSync(userFile, "utf8")).toBe("# My Resume\n");

    // 4. --purge without --yes fails safely in non-interactive mode.
    const r4 = spawnSync(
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
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(r4.status).not.toBe(0);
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

  it("fails cleanly with next steps when Node.js is missing from PATH", () => {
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
    // Only assert missing-node message if /usr/bin:/bin truly lacks node
    const hasSysNode =
      spawnSync("/bin/sh", ["-c", "PATH=/usr/bin:/bin command -v node"]).status === 0;
    if (!hasSysNode) {
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("node/npm was not found on PATH");
      expect(res.stderr).toContain("https://nodejs.org/");
      expect(existsSync(join(tmp, "app"))).toBe(false);
    }
  });
});

describe.runIf(process.platform === "win32")("install.ps1 behavior on Windows", () => {
  it("prints help and rejects invalid flag combinations", () => {
    const shellExe = spawnSync("pwsh", ["-v"]).status === 0 ? "pwsh" : "powershell.exe";
    const help = spawnSync(
      shellExe,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installPs1Path, "-Help"],
      { encoding: "utf8" },
    );
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Career Arsenal Installer");
    expect(help.stdout).toContain("-Uninstall");

    const badPurge = spawnSync(
      shellExe,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installPs1Path, "-Purge"],
      { encoding: "utf8" },
    );
    expect(badPurge.status).not.toBe(0);

    const tmp = makeTempDir("ca-win-flags-");
    const nested = spawnSync(
      shellExe,
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        installPs1Path,
        "-InstallDir",
        tmp,
        "-DataDir",
        join(tmp, "data"),
      ],
      { encoding: "utf8" },
    );
    expect(nested.status).not.toBe(0);
  });
});
