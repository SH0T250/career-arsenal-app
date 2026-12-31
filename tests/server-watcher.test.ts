import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  createWorkspaceWatcher,
  hasHiddenSegment,
  STARTUP_REPLAY_WINDOW_MS,
} from "../arsenal/src/server/watcher.ts";

const tracking = vi.hoisted(() => ({
  listener: null as null | ((dir: string, filename: string | null) => void),
}));

// Record native events without changing how the application receives them.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  type Listener = (event: string, filename: string | Buffer | null) => void;
  const watch = (dir: string, options: import("node:fs").WatchOptions, listener: Listener) =>
    actual.watch(dir, options, (event, filename) => {
      listener(event, filename);
      tracking.listener?.(dir, typeof filename === "string" ? filename : null);
    });
  return { ...actual, watch };
});

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-watch-"));
  made.push(dir);
  return dir;
}

function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error("Timed out waiting for watcher callback."));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

describe("hasHiddenSegment", () => {
  it("flags hidden files and folders at any depth across path separators", () => {
    expect(hasHiddenSegment(".arsenal")).toBe(true);
    expect(hasHiddenSegment(".arsenal/arsenal.db-wal")).toBe(true);
    expect(hasHiddenSegment("nested\\.hidden\\file.md")).toBe(true);
    expect(hasHiddenSegment("output/acme/.DS_Store")).toBe(true);
    expect(hasHiddenSegment("output/acme/resume.pdf")).toBe(false);
    expect(hasHiddenSegment("cv.md")).toBe(false);
  });
});

describe("createWorkspaceWatcher", () => {
  it("skips missing workspace folders safely without throwing", () => {
    const missing = join(tempDir(), "does-not-exist");
    const watcher = createWorkspaceWatcher({
      dataRoot: missing,
      debounceMs: 50,
      onChange: () => undefined,
    });
    expect(watcher.watchedCount).toBe(0);
    watcher.close();
    watcher.close();
  });

  it("triggers on tracked root files (cv.md, CLAUDE.md) and ignores untracked root files", async () => {
    const root = tempDir();
    let calls = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 50,
      onChange: () => {
        calls += 1;
      },
    });
    try {
      writeFileSync(join(root, "untracked.txt"), "ignore me");
      await new Promise((r) => setTimeout(r, 150));
      expect(calls).toBe(0);

      writeFileSync(join(root, "cv.md"), "# Resume\n");
      await waitFor(() => calls >= 1);
      expect(calls).toBe(1);
    } finally {
      watcher.close();
    }
  });

  it("watches nested subdirectories recursively and ignores hidden segments inside them", async () => {
    const root = tempDir();
    const nested = join(root, "output", "acme");
    const hidden = join(root, "output", ".tmp");
    mkdirSync(nested, { recursive: true });
    mkdirSync(hidden, { recursive: true });
    // Let setup events settle so a late delivery cannot land after startup.
    await new Promise((r) => setTimeout(r, 250));

    let calls = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 60,
      onChange: () => {
        calls += 1;
      },
    });
    try {
      writeFileSync(join(hidden, "scratch.tmp"), "hidden");
      await new Promise((r) => setTimeout(r, 180));
      expect(calls).toBe(0);

      writeFileSync(join(nested, "resume.pdf"), "pdf-bytes");
      await waitFor(() => calls >= 1);
      expect(calls).toBe(1);
    } finally {
      watcher.close();
    }
  });

  it("does not refresh at startup when nested folders already hold files, but still sees later changes", async () => {
    const root = tempDir();
    const nested = join(root, "output", "acme");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "existing.pdf"), "pdf-bytes");
    writeFileSync(join(root, "output", "top.txt"), "top");
    // Let setup events settle so a late delivery cannot land after startup.
    await new Promise((r) => setTimeout(r, 250));

    let calls = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 60,
      onChange: () => {
        calls += 1;
      },
    });
    try {
      // Listing non-empty folders during startup can make parent watchers on
      // Windows report a change for those folders. That must not refresh.
      await new Promise((r) => setTimeout(r, 300));
      expect(calls).toBe(0);
      expect(watcher.watchedCount).toBe(3); // root, output, output/acme

      writeFileSync(join(nested, "existing.pdf"), "updated");
      await waitFor(() => calls >= 1);
      const afterEdit = calls;

      const deeper = join(nested, "v2");
      mkdirSync(deeper);
      await waitFor(() => watcher.watchedCount === 4 && calls > afterEdit);
      // Let the folder-creation refresh finish, then snapshot the count so the
      // next assertion can only be satisfied by the file write itself.
      await new Promise((r) => setTimeout(r, 250));
      const afterCreate = calls;

      writeFileSync(join(deeper, "new.pdf"), "pdf-bytes");
      await waitFor(() => calls > afterCreate);

      const beforeRemove = calls;
      rmSync(deeper, { recursive: true, force: true });
      await waitFor(() => watcher.watchedCount === 3 && calls > beforeRemove);
    } finally {
      watcher.close();
    }
  });

  it.runIf(process.platform === "win32")(
    "refreshes when a watched subfolder is renamed with different letter casing",
    async () => {
      const root = tempDir();
      const nested = join(root, "output", "acme");
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(nested, "existing.pdf"), "pdf-bytes");
      // Let setup events settle so a late delivery cannot land after startup.
      await new Promise((r) => setTimeout(r, 250));

      let calls = 0;
      const watcher = createWorkspaceWatcher({
        dataRoot: root,
        debounceMs: 60,
        onChange: () => {
          calls += 1;
        },
      });
      try {
        await new Promise((r) => setTimeout(r, 300));
        expect(calls).toBe(0);

        // Node's renameSync fails with EPERM while the folder is watched, so use cmd rename.
        // Windows refuses to rename a folder that is itself watched, so rename the subfolder.
        execFileSync("cmd", ["/c", "rename", nested, "ACME"]);
        await waitFor(() => calls >= 1);
        expect(watcher.watchedCount).toBe(3);

        await new Promise((r) => setTimeout(r, 250));
        const beforeWrite = calls;
        writeFileSync(join(root, "output", "ACME", "later.pdf"), "pdf-bytes");
        await waitFor(() => calls > beforeWrite);
      } finally {
        watcher.close();
      }
    },
  );

  it.runIf(process.platform === "linux" && process.getuid?.() !== 0)(
    "refreshes when a watched folder can no longer be listed",
    async () => {
      const root = tempDir();
      const nested = join(root, "output", "acme");
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(nested, "existing.pdf"), "pdf-bytes");
      await new Promise((r) => setTimeout(r, 250));

      let calls = 0;
      const watcher = createWorkspaceWatcher({
        dataRoot: root,
        debounceMs: 60,
        onChange: () => {
          calls += 1;
        },
      });
      try {
        await new Promise((r) => setTimeout(r, 300));
        expect(calls).toBe(0);

        chmodSync(nested, 0o000);
        await waitFor(() => calls >= 1);
      } finally {
        chmodSync(nested, 0o755);
        watcher.close();
      }
    },
  );

  it("picks up a watched folder created after startup", async () => {
    const root = tempDir();
    let calls = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 60,
      onChange: () => {
        calls += 1;
      },
    });
    try {
      expect(watcher.watchedCount).toBe(1); // root only
      const reportsDir = join(root, "reports");
      mkdirSync(reportsDir);
      await waitFor(() => watcher.watchedCount === 2 && calls >= 1);

      const before = calls;
      writeFileSync(join(reportsDir, "001.md"), "# Report\n");
      await waitFor(() => calls > before);
    } finally {
      watcher.close();
    }
  });

  it("reconciles and keeps watching when a watched directory is deleted and recreated", async () => {
    const root = tempDir();
    const dataDir = join(root, "data");
    mkdirSync(dataDir);

    let calls = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 60,
      onChange: () => {
        calls += 1;
      },
    });
    try {
      rmSync(dataDir, { recursive: true, force: true });
      await new Promise((r) => setTimeout(r, 120));
      mkdirSync(dataDir);
      await new Promise((r) => setTimeout(r, 150));

      const before = calls;
      writeFileSync(join(dataDir, "applications.md"), "# Recreated\n");
      await waitFor(() => calls > before);
    } finally {
      watcher.close();
    }
  });

  it("collapses 50 rapid writes into one debounced refresh", async () => {
    const root = tempDir();
    const reportsDir = join(root, "reports");
    mkdirSync(reportsDir);

    let calls = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 300,
      onChange: () => {
        calls += 1;
      },
    });
    try {
      for (let i = 0; i < 50; i += 1) {
        writeFileSync(join(reportsDir, "report.md"), `iteration ${i}\n`);
      }
      await waitFor(() => calls >= 1, 3000);
      await new Promise((r) => setTimeout(r, 400));
      expect(calls).toBe(1);
    } finally {
      watcher.close();
    }
  });

  it("keeps firing across repeated atomic file replacements (temp + rename)", async () => {
    const root = tempDir();
    const dataDir = join(root, "data");
    mkdirSync(dataDir);
    const target = join(dataDir, "applications.md");
    writeFileSync(target, "# v0\n");

    let calls = 0;
    const probe = join(dataDir, "watcher-ready.md");
    const nativeContents = new Set<string>();
    const observed = new Set<string>();
    let probeEvent = false;
    let probeObserved = false;
    tracking.listener = (dir, filename) => {
      if (resolve(dir) !== resolve(dataDir)) return;
      if (filename === "watcher-ready.md" || filename === null) probeEvent = true;
      if (filename === "applications.md" || filename === null) {
        nativeContents.add(readFileSync(target, "utf8"));
      }
    };
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 50,
      onChange: () => {
        calls += 1;
        observed.add(readFileSync(target, "utf8"));
        if (probeEvent) probeObserved = true;
      },
    });
    try {
      // macOS starts filesystem event delivery asynchronously. Establish that
      // this watcher is delivering events by changing a separate probe file.
      let probeVersion = 0;
      const writeProbe = (): void => {
        probeVersion += 1;
        writeFileSync(probe, String(probeVersion));
      };
      writeProbe();
      const probeTimer = setInterval(writeProbe, 200);
      try {
        await waitFor(() => probeObserved, 10_000);
      } finally {
        clearInterval(probeTimer);
      }
      observed.clear();
      nativeContents.clear();

      for (let i = 1; i <= 4; i += 1) {
        // Dot-prefixed temp file is ignored by hasHiddenSegment, so only renameSync can fire onChange.
        const tmp = join(dataDir, `.applications.tmp-${i}`);
        const content = `# v${i}\n`;
        writeFileSync(tmp, content);
        renameSync(tmp, target);
        // Both notifications can arrive in either order.
        await waitFor(() => observed.has(content) && nativeContents.has(content));
      }
      expect(calls).toBeGreaterThanOrEqual(5);
    } finally {
      watcher.close();
      tracking.listener = null;
    }
  }, 20_000);

  it("fires within maxWaitMs even during a continuous burst of writes", async () => {
    const root = tempDir();
    const dataDir = join(root, "data");
    mkdirSync(dataDir);

    let calls = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 120,
      maxWaitMs: 250,
      onChange: () => {
        calls += 1;
      },
    });
    try {
      for (let i = 0; i < 8; i += 1) {
        writeFileSync(join(dataDir, "stream.md"), `line ${i}\n`);
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(calls).toBeGreaterThanOrEqual(1);
    } finally {
      watcher.close();
    }
  });

  it("triggers a refresh when root-level applications.md is edited", async () => {
    const root = tempDir();
    writeFileSync(join(root, "applications.md"), "# initial\n");

    let calls = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 50,
      onChange: () => {
        calls += 1;
      },
    });
    try {
      await new Promise((r) => setTimeout(r, 80));
      writeFileSync(join(root, "applications.md"), "# updated\n");
      await waitFor(() => calls >= 1);
      expect(calls).toBeGreaterThanOrEqual(1);
    } finally {
      watcher.close();
    }
  });
  it("ignores events that leave watched files unchanged, but still sees real edits", async () => {
    const root = tempDir();
    const dataDir = join(root, "data");
    mkdirSync(dataDir);
    const tracker = join(dataDir, "applications.md");
    writeFileSync(tracker, "# same\n");

    let calls = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 60,
      onChange: () => {
        calls += 1;
      },
    });
    try {
      // Rewriting identical bytes and touching the timestamp change nothing the
      // index reads. macOS can replay writes from just before startup this way.
      writeFileSync(tracker, "# same\n");
      const later = new Date(Date.now() + 5_000);
      utimesSync(tracker, later, later);
      await new Promise((r) => setTimeout(r, 300));
      expect(calls).toBe(0);

      writeFileSync(tracker, "# changed\n");
      await waitFor(() => calls >= 1);
      expect(calls).toBe(1);

      // Returning to earlier content is still a real change.
      writeFileSync(tracker, "# same\n");
      await waitFor(() => calls >= 2);
    } finally {
      watcher.close();
    }
  });
  it("still refreshes after startup when a file is changed and then restored", async () => {
    const root = tempDir();
    const dataDir = join(root, "data");
    mkdirSync(dataDir);
    const tracker = join(dataDir, "applications.md");
    writeFileSync(tracker, "# original\n");

    let calls = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 60,
      onChange: () => {
        calls += 1;
      },
    });
    try {
      // Past the startup replay window, an unchanged burst refreshes again, so
      // a change another writer indexed and then reverted is reconciled.
      await new Promise((r) => setTimeout(r, STARTUP_REPLAY_WINDOW_MS + 200));
      const before = calls;
      writeFileSync(tracker, "# original\n");
      await waitFor(() => calls > before);
    } finally {
      watcher.close();
    }
  }, 20_000);

  it.runIf(process.platform !== "win32")(
    "fingerprints the exact watched folder when a case variant folder also exists",
    async () => {
      const root = tempDir();
      mkdirSync(join(root, "REPORTS"));
      try {
        mkdirSync(join(root, "reports"));
      } catch {
        return; // Case-insensitive disk: the second folder cannot exist beside the first.
      }
      if (readdirSync(root).length < 2) return;
      writeFileSync(join(root, "REPORTS", "other.md"), "# other\n");
      writeFileSync(join(root, "reports", "001.md"), "# one\n");
      // Let setup events settle so a late delivery cannot land after startup.
      await new Promise((r) => setTimeout(r, 250));

      let calls = 0;
      const watcher = createWorkspaceWatcher({
        dataRoot: root,
        debounceMs: 60,
        onChange: () => {
          calls += 1;
        },
      });
      try {
        writeFileSync(join(root, "reports", "001.md"), "# one edited\n");
        await waitFor(() => calls >= 1);
      } finally {
        watcher.close();
      }
    },
  );
  it("calls onStartupWindowEnd once after a dropped startup burst, and not onChange", async () => {
    const root = tempDir();
    const dataDir = join(root, "data");
    mkdirSync(dataDir);
    const tracker = join(dataDir, "applications.md");
    writeFileSync(tracker, "# same\n");

    let changes = 0;
    let windowEnds = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 60,
      onChange: () => {
        changes += 1;
      },
      onStartupWindowEnd: () => {
        windowEnds += 1;
      },
    });
    try {
      writeFileSync(tracker, "# same\n");
      await new Promise((r) => setTimeout(r, 400));
      expect(changes).toBe(0);
      expect(windowEnds).toBe(0);
      await new Promise((r) => setTimeout(r, STARTUP_REPLAY_WINDOW_MS + 1_500));
      expect(windowEnds).toBe(1);
      expect(changes).toBe(0);
    } finally {
      watcher.close();
    }
  }, 20_000);

  it("does not call onStartupWindowEnd when no startup burst was dropped", async () => {
    const root = tempDir();
    mkdirSync(join(root, "data"));
    let changes = 0;
    let windowEnds = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 60,
      onChange: () => {
        changes += 1;
      },
      onStartupWindowEnd: () => {
        windowEnds += 1;
      },
    });
    try {
      await new Promise((r) => setTimeout(r, STARTUP_REPLAY_WINDOW_MS + 1_500));
      // macOS FSEvents can replay the folder creation from just before the watch
      // started. The watcher then drops that unchanged burst and reconciles once
      // when the startup window ends, which is correct, so allow that there.
      if (process.platform === "darwin") {
        expect(windowEnds).toBeLessThanOrEqual(1);
      } else {
        expect(windowEnds).toBe(0);
      }
      expect(changes).toBe(0);
    } finally {
      watcher.close();
    }
  }, 20_000);
});
