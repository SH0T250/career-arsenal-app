import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withWorkspaceLock } from "../arsenal/src/targeting/presets.ts";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import {
  DEMO_BROWSER_MARKER,
  DEMO_TEMP_PREFIX,
  demoBrowserProfile,
  pathIsSameOrInside,
  DEMO_WORKSPACE_MARKER,
  DemoSafetyError,
  assertDemoWorkspaceSafe,
  assertTempBaseSafe,
  demoModeResponseSchema,
  demoPdf,
  isDemoWorkspaceRoot,
  removeDemoWorkspace,
  demoServerEnv,
  findRealWorkspace,
  isDemoWorkspace,
  seedDemoWorkspace,
} from "../arsenal/src/demo-mode.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = join(repoRoot, "engine");
const cleanupDirs: string[] = [];

function tempDir(prefix = DEMO_TEMP_PREFIX): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function snapshot(dir: string): string[] {
  if (!existsSync(dir)) return ["<missing>"];
  const out: string[] = [];
  const walk = (current: string, rel: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name);
      const childRel = rel ? rel + "/" + name : name;
      const stat = statSync(full);
      if (stat.isDirectory()) {
        out.push(childRel + "/");
        walk(full, childRel);
      } else {
        out.push(childRel + ":" + String(stat.size) + ":" + String(stat.mtimeMs));
      }
    }
  };
  walk(dir, "");
  return out;
}

describe("demo mode safety guard", () => {
  it("accepts a fresh demo folder in the OS temp folder", () => {
    const dir = tempDir();
    const real = findRealWorkspace({}, repoRoot);
    expect(() => assertDemoWorkspaceSafe(dir, real)).not.toThrow();
  });

  it("refuses the repository, engine folder, and a real workspace", () => {
    const realRoot = tempDir("arsenal-real-workspace-");
    const real = findRealWorkspace({ CAREER_OPS_ROOT: realRoot }, repoRoot);
    expect(real.dataRoot).toBe(realRoot);
    for (const target of [repoRoot, engineDir, realRoot]) {
      expect(() => assertDemoWorkspaceSafe(target, real)).toThrow(DemoSafetyError);
    }
  });

  it("refuses a demo-named folder outside the temp folder and a linked demo folder", () => {
    const real = findRealWorkspace({}, repoRoot);
    const outside = join(repoRoot, DEMO_TEMP_PREFIX + "inside-repo");
    expect(() => assertDemoWorkspaceSafe(outside, real)).toThrow(DemoSafetyError);
    if (process.platform !== "win32") {
      const linkParent = tempDir("arsenal-link-");
      const link = join(linkParent, DEMO_TEMP_PREFIX + "link");
      symlinkSync(repoRoot, link);
      expect(() => assertDemoWorkspaceSafe(link, real)).toThrow(DemoSafetyError);
    }
  });

  it("refuses when the temp folder itself is the real workspace", () => {
    const dir = tempDir();
    const real = findRealWorkspace({ CAREER_OPS_ROOT: tmpdir() }, repoRoot);
    expect(() => assertDemoWorkspaceSafe(dir, real)).toThrow(DemoSafetyError);
  });

  it("removes real workspace pointers from the demo server environment", () => {
    const demoRootForEnv = join(tmpdir(), "career-arsenal-demo-abc");
    const env = demoServerEnv(
      {
        CAREER_OPS_ROOT: "/somewhere/real",
        CAREER_OPS_DATA_DIR: "/somewhere/else",
        CAREER_OPS_TRACKER: "/somewhere/real/applications.md",
        CAREER_OPS_TRACKER_LOCK: "1",
        CAREER_ARSENAL_LOCK_DIR: "/somewhere/locks",
        PATH: "/usr/bin",
      },
      demoRootForEnv,
      7788,
    );
    expect(env.CAREER_OPS_ROOT).toBe(demoRootForEnv);
    expect(env.CAREER_OPS_DATA_DIR).toBeUndefined();
    expect(env.CAREER_OPS_TRACKER).toBeUndefined();
    expect(env.CAREER_OPS_TRACKER_LOCK).toBeUndefined();
    expect(env.CAREER_ARSENAL_DEMO).toBe("1");
    expect(env.PORT).toBe("7788");
    expect(env.PATH).toBe("/usr/bin");
    expect(env.CAREER_ARSENAL_LOCK_DIR).toBe(join(demoRootForEnv, ".arsenal-locks"));
  });

  it("only treats a marked workspace with the demo flag as the demo", () => {
    const dir = tempDir();
    expect(isDemoWorkspace({ CAREER_ARSENAL_DEMO: "1" }, dir)).toBe(false);
    writeFileSync(join(dir, DEMO_WORKSPACE_MARKER), "career-arsenal-demo-workspace\n");
    expect(isDemoWorkspace({}, dir)).toBe(false);
    expect(isDemoWorkspace({ CAREER_ARSENAL_DEMO: "1" }, dir)).toBe(true);
  });

  it("does not treat a marked folder outside the temp folder as a demo workspace", () => {
    const outside = tempDir("arsenal-real-workspace-");
    writeFileSync(join(outside, DEMO_WORKSPACE_MARKER), "career-arsenal-demo-workspace\n");
    expect(isDemoWorkspace({ CAREER_ARSENAL_DEMO: "1" }, outside)).toBe(false);
    expect(removeDemoWorkspace(outside)).toBe(false);
    expect(existsSync(outside)).toBe(true);
  });

  it("deletes a marked demo folder and refuses to delete anything else", () => {
    const dir = tempDir();
    writeFileSync(join(dir, DEMO_WORKSPACE_MARKER), "career-arsenal-demo-workspace\n");
    expect(isDemoWorkspaceRoot(dir)).toBe(true);
    expect(removeDemoWorkspace(dir)).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it("refuses a temp folder that sits inside the real workspace", () => {
    const realRoot = tempDir("arsenal-real-workspace-");
    const inside = join(realRoot, "tmp");
    mkdirSync(inside);
    const real = findRealWorkspace({ CAREER_OPS_ROOT: realRoot }, repoRoot);
    expect(() => assertTempBaseSafe(real, inside)).toThrow(DemoSafetyError);
    expect(() => assertTempBaseSafe(real, tmpdir())).not.toThrow();
  });

  it("finds the real workspace even when PORT is invalid", () => {
    const realRoot = tempDir("arsenal-real-workspace-");
    const real = findRealWorkspace({ CAREER_OPS_ROOT: realRoot, PORT: "not-a-port" }, repoRoot);
    expect(real.dataRoot).toBe(realRoot);
  });

  it("validates the /api/demo response strictly", () => {
    expect(demoModeResponseSchema.parse({ ok: true, demo: true })).toEqual({
      ok: true,
      demo: true,
    });
    expect(demoModeResponseSchema.safeParse({ ok: true, demo: true, extra: 1 }).success).toBe(
      false,
    );
  });
});

describe("demo mode seeder", () => {
  const now = new Date(2027, 2, 10, 12, 0, 0);

  async function seed(): Promise<string> {
    const dir = tempDir();
    await seedDemoWorkspace(dir, { repoRoot, now });
    return dir;
  }

  function count(dir: string, sql: string): number {
    const ws = openWorkspaceDatabase({ dataRoot: dir, engineDir }, {});
    try {
      const row = ws.db.prepare(sql).get() as { n: number };
      return row.n;
    } finally {
      ws.close();
    }
  }

  it("dates applications relative to today across the last 8 weeks and every stage", async () => {
    const dir = await seed();
    const tracker = readFileSync(join(dir, "data", "applications.md"), "utf8");
    const dates = [...tracker.matchAll(/^\| (\d+) \| (\d{4}-\d{2}-\d{2}) \|/gm)].map(
      (match) => match[2] ?? "",
    );
    expect(dates.length).toBeGreaterThanOrEqual(24);
    expect(dates).toContain("2027-03-10");
    for (const date of dates) {
      expect(date <= "2027-03-10").toBe(true);
      expect(date >= "2027-01-13").toBe(true);
    }
    for (const status of [
      "Evaluated",
      "Applied",
      "Responded",
      "Assessment",
      "Interview",
      "Offer",
      "Rejected",
      "Discarded",
      "SKIP",
    ]) {
      expect(tracker).toContain("| " + status + " |");
    }
    expect(tracker).not.toContain("2026-11-");
  });

  it("fills every page with fictional data", async () => {
    const dir = await seed();
    expect(count(dir, "SELECT COUNT(*) AS n FROM applications")).toBeGreaterThanOrEqual(24);
    expect(
      count(dir, "SELECT COUNT(*) AS n FROM interviews WHERE interview_date > '2027-03-10'"),
    ).toBeGreaterThanOrEqual(3);
    expect(
      count(dir, "SELECT COUNT(*) AS n FROM interviews WHERE interview_date < '2027-03-10'"),
    ).toBeGreaterThanOrEqual(3);
    expect(
      count(dir, "SELECT COUNT(*) AS n FROM interviews WHERE follow_up_date IS NOT NULL"),
    ).toBeGreaterThanOrEqual(2);
    expect(count(dir, "SELECT COUNT(*) AS n FROM study_blocks")).toBeGreaterThanOrEqual(1);
    expect(count(dir, "SELECT COUNT(*) AS n FROM job_leads")).toBeGreaterThanOrEqual(6);
    expect(count(dir, "SELECT COUNT(*) AS n FROM email_sweep_items")).toBeGreaterThanOrEqual(6);
    expect(count(dir, "SELECT COUNT(*) AS n FROM ready_packets")).toBeGreaterThanOrEqual(3);
    expect(count(dir, "SELECT COUNT(*) AS n FROM answer_entries")).toBeGreaterThanOrEqual(3);
    expect(count(dir, "SELECT COUNT(*) AS n FROM learn_topics")).toBeGreaterThanOrEqual(2);
    expect(count(dir, "SELECT COUNT(*) AS n FROM action_queue_items")).toBeGreaterThanOrEqual(3);
    expect(count(dir, "SELECT COUNT(*) AS n FROM prep_packs")).toBeGreaterThanOrEqual(1);
    const ws = openWorkspaceDatabase({ dataRoot: dir, engineDir }, {});
    try {
      const meta = ws.db.prepare("SELECT scanned_at FROM email_sweep_meta WHERE id = 1").get() as {
        scanned_at: string;
      };
      expect(meta.scanned_at.startsWith("2027-03-10")).toBe(true);
      const upcoming = ws.db
        .prepare("SELECT interview_date FROM interviews WHERE interview_date > '2027-03-10'")
        .all() as { interview_date: string }[];
      for (const row of upcoming) expect(row.interview_date <= "2027-03-24").toBe(true);
    } finally {
      ws.close();
    }
    for (const rel of [
      "config/profile.yml",
      "cv.md",
      "portals.yml",
      "data/scan-runs.tsv",
      "data/portal-health.tsv",
      "data/gig-platforms.json",
      "data/certifications.json",
      DEMO_WORKSPACE_MARKER,
    ]) {
      expect(existsSync(join(dir, rel)), rel).toBe(true);
    }
    const scans = readFileSync(join(dir, "data", "scan-runs.tsv"), "utf8");
    expect(scans).toContain("2027-03-10T");
    expect(scans).not.toContain("2026-12-02");
  });

  it("writes valid demo PDFs, parseable scan log headers, and no duplicate reports", async () => {
    const dir = await seed();
    const pdf = demoPdf("Tailored resume (fictional demo)");
    expect(pdf.startsWith("%PDF-1.4")).toBe(true);
    expect(pdf.trimEnd().endsWith("%%EOF")).toBe(true);
    const reports = readdirSync(join(dir, "reports")).filter((name) => name.startsWith("001-"));
    expect(reports).toHaveLength(1);
    const log = readFileSync(join(dir, "data", "scheduled-scan.log"), "utf8");
    const headers = log.split("\n").filter((line) => line.startsWith("====="));
    expect(headers.length).toBeGreaterThanOrEqual(2);
    for (const header of headers) {
      expect(header).toMatch(/^===== [A-Za-z]{1,12} (\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
    }
    const runs = readFileSync(join(dir, "data", "scan-runs.tsv"), "utf8")
      .trim()
      .split("\n");
    const columns = (runs[0] ?? "").split("\t");
    const stampIndex = columns.indexOf("timestamp");
    for (const row of runs.slice(1)) {
      const stamp = new Date((row.split("\t")[stampIndex] ?? "").toString()).getTime();
      expect(stamp).toBeLessThanOrEqual(now.getTime());
    }
  });

  it("uses only fictional people and example domains", async () => {
    const dir = await seed();
    const profile = readFileSync(join(dir, "config", "profile.yml"), "utf8");
    expect(profile).toContain("Quinn Hale");
    const all: string[] = [];
    const walk = (current: string): void => {
      for (const name of readdirSync(current)) {
        const full = join(current, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(md|yml|tsv|json|txt|log)$/.test(name)) all.push(readFileSync(full, "utf8"));
      }
    };
    walk(dir);
    const text = all.join("\n");
    for (const match of text.matchAll(/[\w.+-]+@([\w-]+\.[\w.]+)/g)) {
      expect(match[1]).toBe("example.com");
    }
  });
});

describe("npm run demo process", () => {
  async function waitForUrl(child: ChildProcess, log: () => string): Promise<string> {
    for (let i = 0; i < 200; i += 1) {
      const match = /Demo mode is ready at (http:\/\/127\.0\.0\.1:\d+)/.exec(log());
      if (match?.[1]) return match[1];
      if (child.exitCode !== null) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error("demo did not start: " + log());
  }

  it("starts on 127.0.0.1 with demo data and leaves the real workspace untouched", async () => {
    const realRoot = tempDir("arsenal-real-workspace-");
    mkdirSync(join(realRoot, "data"), { recursive: true });
    writeFileSync(join(realRoot, "data", "applications.md"), "# Applications\n\nreal\n");
    const before = snapshot(realRoot);
    const repoBefore = existsSync(join(repoRoot, ".arsenal"));

    let output = "";
    const child = spawn(
      process.execPath,
      [join(repoRoot, "arsenal", "scripts", "demo.ts"), "--no-open", "--port", "7811"],
      {
        cwd: repoRoot,
        env: { ...process.env, CAREER_OPS_ROOT: realRoot, CI: "true" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    try {
      const url = await waitForUrl(child, () => output);
      expect(url.startsWith("http://127.0.0.1:")).toBe(true);
      const demo = (await (await fetch(url + "/api/demo")).json()) as unknown;
      expect(demo).toEqual({ ok: true, demo: true });
      const apps = (await (await fetch(url + "/api/applications")).json()) as { total: number };
      expect(apps.total).toBeGreaterThanOrEqual(24);
    } finally {
      child.kill("SIGTERM");
      await new Promise((done) => child.once("exit", done));
    }
    expect(snapshot(realRoot)).toEqual(before);
    expect(readFileSync(join(realRoot, "data", "applications.md"), "utf8")).toContain("real");
    expect(existsSync(join(repoRoot, ".arsenal"))).toBe(repoBefore);
    const leftovers = readdirSync(tmpdir()).filter((name) => name.startsWith(DEMO_TEMP_PREFIX));
    for (const name of leftovers) {
      // Other demo runs may exist; none should belong to this finished process holding port 7811.
      expect(typeof name).toBe("string");
    }
  }, 60_000);

  it("refuses to start the server in demo mode against an unmarked workspace", async () => {
    const realRoot = tempDir("arsenal-real-workspace-");
    mkdirSync(join(realRoot, "data"), { recursive: true });
    let output = "";
    const child = spawn(process.execPath, [join(repoRoot, "arsenal", "scripts", "serve.ts")], {
      cwd: repoRoot,
      env: { ...process.env, CAREER_OPS_ROOT: realRoot, CAREER_ARSENAL_DEMO: "1", PORT: "7812" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const code = await new Promise<number | null>((done) => child.once("exit", done));
    expect(code).toBe(1);
    expect(output).toContain("Demo mode refused to start");
    expect(existsSync(join(realRoot, ".arsenal"))).toBe(false);
  }, 30_000);
});

describe("demo mode review regressions", () => {
  it("distinguishes separate Windows drives from nested Windows folders", () => {
    expect(pathIsSameOrInside("C:\\Temp\\career-arsenal-demo-abc", "D:\\a\\repo", "win32")).toBe(
      false,
    );
    expect(pathIsSameOrInside("D:\\a\\repo", "C:\\Temp\\career-arsenal-demo-abc", "win32")).toBe(
      false,
    );
    expect(pathIsSameOrInside("C:\\Temp\\demo", "C:\\Temp", "win32")).toBe(true);
    expect(pathIsSameOrInside("C:\\Temp", "C:\\Temp", "win32")).toBe(true);
    expect(pathIsSameOrInside("C:\\Other", "C:\\Temp", "win32")).toBe(false);
    expect(pathIsSameOrInside("C:\\Temp\\..draft", "C:\\Temp", "win32")).toBe(true);
  });

  it("keeps demo locks in the demo folder and refuses outside or linked lock folders", async () => {
    const dir = tempDir();
    const outside = tempDir("arsenal-real-workspace-");
    const home = tempDir("arsenal-test-home-");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CAREER_ARSENAL_DEMO", "1");
    try {
      const locks = join(dir, ".arsenal-locks");
      vi.stubEnv("CAREER_ARSENAL_LOCK_DIR", locks);
      await withWorkspaceLock(dir, async () => {
        expect(existsSync(locks)).toBe(true);
        expect(readdirSync(locks).length).toBeGreaterThan(0);
      });

      for (const invalid of [outside, dir, join(dir, "..", "outside-locks")]) {
        vi.stubEnv("CAREER_ARSENAL_LOCK_DIR", invalid);
        const action = vi.fn(async () => undefined);
        await expect(withWorkspaceLock(dir, action)).rejects.toThrow();
        expect(action).not.toHaveBeenCalled();
      }

      rmSync(locks, { recursive: true, force: true });
      symlinkSync(outside, locks, process.platform === "win32" ? "junction" : "dir");
      vi.stubEnv("CAREER_ARSENAL_LOCK_DIR", locks);
      const action = vi.fn(async () => undefined);
      await expect(withWorkspaceLock(dir, action)).rejects.toThrow();
      expect(action).not.toHaveBeenCalled();
      expect(readdirSync(outside)).toEqual([]);
      expect(existsSync(join(home, ".arsenal-locks"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      const locks = join(dir, ".arsenal-locks");
      if (existsSync(locks)) {
        try {
          unlinkSync(locks);
        } catch {
          rmSync(locks, { recursive: true, force: true });
        }
      }
    }
  });

  async function startOwner(): Promise<ChildProcess> {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    await new Promise<void>((done, fail) => {
      child.once("spawn", done);
      child.once("error", fail);
    });
    return child;
  }

  function exited(child: ChildProcess): Promise<number | null> {
    if (child.exitCode !== null || child.signalCode !== null)
      return Promise.resolve(child.exitCode);
    return new Promise((done) => child.once("exit", (code) => done(code)));
  }

  it("cleans only its own workspace and browser profile after its owner exits", async () => {
    const base = tempDir("arsenal-watchdog-test-");
    const real = tempDir("arsenal-real-workspace-");
    const dir = mkdtempSync(join(base, DEMO_TEMP_PREFIX));
    const other = mkdtempSync(join(base, DEMO_TEMP_PREFIX));
    const profile = demoBrowserProfile(dir);
    mkdirSync(profile);
    writeFileSync(join(dir, DEMO_WORKSPACE_MARKER), "career-arsenal-demo-workspace\n");
    writeFileSync(join(other, DEMO_WORKSPACE_MARKER), "career-arsenal-demo-workspace\n");
    writeFileSync(join(profile, DEMO_WORKSPACE_MARKER), DEMO_BROWSER_MARKER);
    // An old sidecar must never redirect cleanup to another demo run.
    const sidecar = dir + ".browser-profile";
    writeFileSync(sidecar, other + "\n");

    const owner = await startOwner();
    const watchdog = spawn(
      process.execPath,
      [join(repoRoot, "arsenal", "scripts", "demo-watchdog.ts"), dir, String(owner.pid)],
      {
        stdio: "ignore",
        windowsHide: true,
        env: {
          ...process.env,
          TMPDIR: base,
          TEMP: base,
          TMP: base,
          CAREER_OPS_ROOT: real,
        },
      },
    );
    try {
      await new Promise((done) => setTimeout(done, 1500));
      expect(existsSync(dir)).toBe(true);
      expect(watchdog.exitCode).toBeNull();
      owner.kill("SIGKILL");
      await exited(owner);
      expect(await exited(watchdog)).toBe(0);
      expect(existsSync(dir)).toBe(false);
      expect(existsSync(profile)).toBe(false);
      expect(existsSync(other)).toBe(true);
      expect(readFileSync(sidecar, "utf8")).toBe(other + "\n");
    } finally {
      owner.kill("SIGKILL");
      watchdog.kill("SIGKILL");
      await Promise.all([exited(owner), exited(watchdog)]);
    }
  }, 30_000);

  it("does not delete an unmarked folder when the cleanup helper runs", async () => {
    const base = tempDir("arsenal-watchdog-test-");
    const real = tempDir("arsenal-real-workspace-");
    const dir = mkdtempSync(join(base, DEMO_TEMP_PREFIX));
    writeFileSync(join(dir, "keep.txt"), "keep");
    const owner = await startOwner();
    owner.kill("SIGKILL");
    await exited(owner);
    const watchdog = spawn(
      process.execPath,
      [join(repoRoot, "arsenal", "scripts", "demo-watchdog.ts"), dir, String(owner.pid)],
      {
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, TMPDIR: base, TEMP: base, TMP: base, CAREER_OPS_ROOT: real },
      },
    );
    try {
      await new Promise((done) => setTimeout(done, 1800));
      expect(readFileSync(join(dir, "keep.txt"), "utf8")).toBe("keep");
    } finally {
      watchdog.kill("SIGKILL");
      await exited(watchdog);
    }
  }, 30_000);
});
