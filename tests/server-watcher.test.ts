import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createWorkspaceWatcher } from "../arsenal/src/server/watcher.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-watch-"));
  made.push(dir);
  return dir;
}

function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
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

  it("triggers a debounced callback on a file write in data/", async () => {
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
      expect(watcher.watchedCount).toBe(2); // root + data
      writeFileSync(join(dataDir, "applications.md"), "# Apps\n");
      await waitFor(() => calls >= 1);
      expect(calls).toBe(1);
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
      debounceMs: 120,
      onChange: () => {
        calls += 1;
      },
    });
    try {
      for (let i = 0; i < 50; i += 1) {
        writeFileSync(join(reportsDir, "report.md"), `iteration ${i}\n`);
      }
      await waitFor(() => calls >= 1);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(calls).toBe(1);
    } finally {
      watcher.close();
    }
  });

  it("ignores writes inside hidden folders such as .arsenal", async () => {
    const root = tempDir();
    const hiddenDir = join(root, ".arsenal");
    mkdirSync(hiddenDir);

    let calls = 0;
    const watcher = createWorkspaceWatcher({
      dataRoot: root,
      debounceMs: 40,
      onChange: () => {
        calls += 1;
      },
    });
    try {
      writeFileSync(join(hiddenDir, "arsenal.db-wal"), "wal-bytes");
      await new Promise((resolve) => setTimeout(resolve, 180));
      expect(calls).toBe(0);
    } finally {
      watcher.close();
    }
  });
});
