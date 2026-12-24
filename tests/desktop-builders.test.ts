import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBrowserLaunchCommand,
  candidateBrowserPaths,
  findAppBrowser,
  isLoopbackAppUrl,
} from "../arsenal/src/desktop/browser.ts";
import { parseLauncherArgs } from "../arsenal/src/desktop/cli.ts";
import { buildOpenCommand } from "../arsenal/src/desktop/opener.ts";
import {
  resolveBrowserProfileDir,
  resolveDefaultShortcutDir,
  resolveDesktopPaths,
} from "../arsenal/src/desktop/paths.ts";
import {
  buildLinuxDesktopContent,
  buildMacCommandContent,
  buildWindowsShortcutCommand,
  installShortcut,
  quoteDesktopExecArg,
  quotePosixArg,
} from "../arsenal/src/desktop/shortcut.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ca-desktop-builders-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("desktop browser command builders", () => {
  it("validates loopback app URLs strictly", () => {
    expect(isLoopbackAppUrl("http://127.0.0.1:7777/#overview")).toBe(true);
    expect(isLoopbackAppUrl("http://127.0.0.1:7777/")).toBe(true);
    expect(isLoopbackAppUrl("https://127.0.0.1:7777/")).toBe(false);
    expect(isLoopbackAppUrl("http://0.0.0.0:7777/")).toBe(false);
    expect(isLoopbackAppUrl("http://example.com:7777/")).toBe(false);
    expect(isLoopbackAppUrl("javascript:alert(1)")).toBe(false);
  });

  it("builds Chromium app-mode argv when a browser executable is found", () => {
    const spec = buildBrowserLaunchCommand({
      url: "http://127.0.0.1:7777/#overview",
      profileDir: "/tmp/Career Arsenal Profile",
      platform: "linux",
      browserPath: "/usr/bin/google-chrome",
    });
    expect(spec.appMode).toBe(true);
    expect(spec.command).toBe("/usr/bin/google-chrome");
    expect(spec.args).toEqual([
      "--app=http://127.0.0.1:7777/#overview",
      "--user-data-dir=/tmp/Career Arsenal Profile",
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1600,1000",
    ]);
  });

  it("falls back to OS default browser openers without shell interpolation", () => {
    const win = buildBrowserLaunchCommand({
      url: "http://127.0.0.1:7777/#overview",
      profileDir: "C:\\DemoHome\\AppData\\Local\\CareerArsenalApp",
      platform: "win32",
      browserPath: null,
    });
    expect(win.appMode).toBe(false);
    expect(win.command).toBe("powershell.exe");
    expect(win.env).toEqual({ CA_OPEN_URL: "http://127.0.0.1:7777/#overview" });

    const mac = buildBrowserLaunchCommand({
      url: "http://127.0.0.1:7777/#overview",
      profileDir: "/opt/demo-mac/Library/Application Support/CareerArsenalApp",
      platform: "darwin",
      browserPath: null,
    });
    expect(mac.appMode).toBe(false);
    expect(mac.command).toBe("open");
    expect(mac.args).toEqual(["http://127.0.0.1:7777/#overview"]);

    const linux = buildBrowserLaunchCommand({
      url: "http://127.0.0.1:7777/#overview",
      profileDir: "/opt/demo-linux/.config/career-arsenal-app",
      platform: "linux",
      browserPath: null,
    });
    expect(linux.appMode).toBe(false);
    expect(linux.command).toBe("xdg-open");
    expect(linux.args).toEqual(["http://127.0.0.1:7777/#overview"]);
  });

  it("refuses non-loopback URLs", () => {
    expect(() =>
      buildBrowserLaunchCommand({
        url: "https://example.com/",
        profileDir: "/tmp/p",
        platform: "linux",
        browserPath: "/usr/bin/chromium",
      }),
    ).toThrow(/non-loopback/i);
  });

  it("discovers fixed candidate browser paths per OS", () => {
    expect(
      candidateBrowserPaths("win32", { PROGRAMFILES: "C:\\Program Files" }).length,
    ).toBeGreaterThan(0);
    expect(candidateBrowserPaths("darwin").length).toBeGreaterThan(0);
    expect(candidateBrowserPaths("linux").length).toBeGreaterThan(0);
    const found = findAppBrowser("linux", {}, "/opt/demo-linux", (p) => p === "/usr/bin/chromium");
    expect(found).toBe("/usr/bin/chromium");
    expect(findAppBrowser("linux", {}, "/opt/demo-linux", () => false)).toBeNull();
  });
});

describe("desktop opener command builders", () => {
  it("builds Windows folder, text, and binary openers with env indirection", () => {
    const folder = buildOpenCommand("C:\\Data\\My Packet", "folder", "win32");
    expect(folder.supported).toBe(true);
    if (folder.supported) {
      expect(folder.command).toBe("explorer.exe");
      expect(folder.args).toEqual(["C:\\Data\\My Packet"]);
      expect(folder.acceptExitCodeOne).toBe(true);
      expect(folder.raiseWindowsWindow).toEqual({
        targetPath: "C:\\Data\\My Packet",
        kind: "folder",
      });
    }

    const txt = buildOpenCommand("C:\\Data\\notes.md", "file", "win32");
    expect(txt.supported).toBe(true);
    if (txt.supported) {
      expect(txt.command).toBe("notepad.exe");
      expect(txt.detached).toBe(true);
      expect(txt.raiseWindowsWindow?.kind).toBe("file");
    }

    const pdf = buildOpenCommand("C:\\Data\\cv $(calc).pdf", "file", "win32");
    expect(pdf.supported).toBe(true);
    if (pdf.supported) {
      expect(pdf.command).toBe("powershell.exe");
      expect(pdf.args.join(" ")).not.toContain("calc");
      expect(pdf.env).toEqual({ CA_OPEN_TARGET: "C:\\Data\\cv $(calc).pdf" });
    }
  });

  it("builds macOS and Linux openers and returns unsupported when xdg-open is absent or OS is unknown", () => {
    const mac = buildOpenCommand("/tmp/packet.pdf", "file", "darwin");
    expect(mac.supported).toBe(true);
    if (mac.supported) {
      expect(mac.command).toBe("open");
      expect(mac.args).toEqual(["/tmp/packet.pdf"]);
    }

    const linuxOk = buildOpenCommand("/tmp/packet", "folder", "linux", {
      hasCommand: (name) => name === "xdg-open",
    });
    expect(linuxOk.supported).toBe(true);
    if (linuxOk.supported) {
      expect(linuxOk.command).toBe("xdg-open");
      expect(linuxOk.args).toEqual(["/tmp/packet"]);
    }

    const linuxMissing = buildOpenCommand("/tmp/packet", "folder", "linux", {
      hasCommand: () => false,
    });
    expect(linuxMissing.supported).toBe(false);

    const bsd = buildOpenCommand("/tmp/packet", "folder", "freebsd");
    expect(bsd.supported).toBe(false);
  });
});

describe("desktop shortcut builders", () => {
  it("quotes POSIX and .desktop arguments safely with spaces and special chars", () => {
    expect(quotePosixArg("/tmp/My App's Folder")).toBe("'/tmp/My App'\\''s Folder'");
    expect(quoteDesktopExecArg('/opt/My "App" $HOME %u')).toBe('"/opt/My \\"App\\" \\$HOME %%u"');
  });

  it("builds Windows, macOS, and Linux shortcuts cleanly", async () => {
    const winCmd = buildWindowsShortcutCommand({
      platform: "win32",
      repoRoot: "C:\\Apps\\Career Arsenal",
      targetDir: "C:\\DemoHome\\Desktop",
      iconPath: "C:\\Apps\\Career Arsenal\\arsenal\\assets\\icons\\career-arsenal.ico",
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      dryRun: true,
    });
    expect(winCmd.command).toBe("powershell.exe");
    expect(winCmd.env.CA_REPO_ROOT).toBe("C:\\Apps\\Career Arsenal");
    expect(winCmd.shortcutPath).toContain("Career Arsenal.lnk");

    const macText = buildMacCommandContent({
      platform: "darwin",
      repoRoot: "/opt/demo-mac/Career Arsenal",
      targetDir: "/opt/demo-mac/Desktop",
      iconPath: "/opt/demo-mac/Career Arsenal/arsenal/assets/icons/career-arsenal-256.png",
      nodePath: "/usr/local/bin/node",
      dryRun: true,
    });
    expect(macText).toContain("#!/usr/bin/env bash");
    expect(macText).toContain("'/opt/demo-mac/Career Arsenal'");
    expect(macText).toContain("launch.ts' open");

    const linuxText = buildLinuxDesktopContent({
      platform: "linux",
      repoRoot: "/opt/demo-linux/Career Arsenal",
      targetDir: "/opt/demo-linux/.local/share/applications",
      iconPath: "/opt/demo-linux/Career Arsenal/arsenal/assets/icons/career-arsenal-256.png",
      nodePath: "/usr/bin/node",
      dryRun: true,
    });
    expect(linuxText).toContain("[Desktop Entry]");
    expect(linuxText).toContain("Name=Career Arsenal");
    expect(linuxText).toContain("Terminal=false");

    const dir = makeTempDir();
    const dryRes = await installShortcut({
      platform: "linux",
      repoRoot: "/opt/demo-linux/repo",
      targetDir: dir,
      iconPath: "/opt/demo-linux/repo/icon.png",
      nodePath: "/usr/bin/node",
      dryRun: true,
    });
    expect(dryRes.dryRun).toBe(true);
    expect(existsSync(dryRes.shortcutPath)).toBe(false);

    const writeRes = await installShortcut({
      platform: "linux",
      repoRoot: "/opt/demo-linux/repo",
      targetDir: dir,
      iconPath: "/opt/demo-linux/repo/icon.png",
      nodePath: "/usr/bin/node",
      dryRun: false,
    });
    expect(existsSync(writeRes.shortcutPath)).toBe(true);
    expect(readFileSync(writeRes.shortcutPath, "utf8")).toContain("[Desktop Entry]");

    const macWrite = await installShortcut({
      platform: "darwin",
      repoRoot: "/opt/demo-linux/repo",
      targetDir: dir,
      iconPath: "/opt/demo-linux/repo/icon.png",
      nodePath: "/usr/bin/node",
      dryRun: false,
    });
    expect(existsSync(macWrite.shortcutPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(macWrite.shortcutPath).mode & 0o111).toBeGreaterThan(0);
    }
  });
});

describe("desktop CLI parser and paths", () => {
  it("parses valid commands and flags and rejects unknown ones", () => {
    expect(parseLauncherArgs([])).toEqual({
      kind: "ok",
      options: { command: "open", headless: false, dryRun: false },
    });
    expect(parseLauncherArgs(["start", "--port", "7788", "--headless"])).toEqual({
      kind: "ok",
      options: { command: "start", port: 7788, headless: true, dryRun: false },
    });
    expect(parseLauncherArgs(["shortcut", "--dry-run", "--target-dir=/tmp/out"])).toEqual({
      kind: "ok",
      options: { command: "shortcut", headless: false, dryRun: true, targetDir: "/tmp/out" },
    });
    expect(parseLauncherArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseLauncherArgs(["bogus"]).kind).toBe("error");
    expect(parseLauncherArgs(["--unknown"]).kind).toBe("error");
    expect(parseLauncherArgs(["start", "--port", "80"]).kind).toBe("error");
  });

  it("resolves per-OS profile/shortcut dirs and keeps state outside engine/", () => {
    expect(resolveBrowserProfileDir("win32", { LOCALAPPDATA: "C:\\Local" }, "C:\\Home")).toContain(
      "CareerArsenalApp",
    );
    expect(resolveBrowserProfileDir("darwin", {}, "/opt/demo-mac")).toContain(
      "Application Support",
    );
    expect(
      resolveBrowserProfileDir("linux", { XDG_CONFIG_HOME: "/tmp/cfg" }, "/opt/demo-linux"),
    ).toBe(join("/tmp/cfg", "career-arsenal-app"));
    expect(
      resolveDefaultShortcutDir("linux", { XDG_DATA_HOME: "/tmp/share" }, "/opt/demo-linux"),
    ).toBe(join("/tmp/share", "applications"));

    const repoRoot = makeTempDir();
    const paths = resolveDesktopPaths(repoRoot, {}, "linux", "/opt/demo-linux", 7799);
    expect(paths.port).toBe(7799);
    expect(paths.url).toBe("http://127.0.0.1:7799");
    expect(paths.stateDir).not.toContain(join(repoRoot, "engine"));
    expect(paths.stateDir).toBe(join(repoRoot, ".arsenal"));
  });
});
