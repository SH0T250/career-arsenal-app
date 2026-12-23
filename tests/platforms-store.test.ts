import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openWorkspaceDatabase } from "../arsenal/src/db/workspace.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import {
  buildPlatforms,
  craigslistRows,
  setPlatformStatus,
} from "../arsenal/src/platforms/store.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = join(repoRoot, "engine");
const tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "arsenal-platforms-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "data"), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("craigslistRows", () => {
  it("keeps recent craigslist.org https rows only, deduplicated per URL, newest first", () => {
    const tsv = [
      "url\tfirst_seen\ttitle\tcompany\tlocation",
      "https://sfbay.craigslist.org/cpg/d/1.html\t2026-12-10\tOlder gig\tCraigslist\tMetro Area",
      "https://sfbay.craigslist.org/cpg/d/2.html\t2026-12-18\tNewer gig\tCraigslist\tMetro Area",
      "https://sfbay.craigslist.org/cpg/d/2.html\t2026-12-17\tDuplicate\tCraigslist\tMetro Area",
      "http://sfbay.craigslist.org/cpg/d/3.html\t2026-12-19\tHttp only\tCraigslist\tMetro Area",
      "https://evil.example/craigslist.org\t2026-12-19\tSpoofed host\tCraigslist\tMetro Area",
      "https://sfbay.craigslist.org/cpg/d/4.html\t2026-10-01\tToo old\tCraigslist\tMetro Area",
      "https://example.com/job/5\t2026-12-19\tNot CL\tNorthwind\tRemote",
      "https://sfbay.craigslist.org/cpg/d/6.html\t2099-01-01\tFuture date\tCraigslist\tMetro Area",
      "https://sfbay.craigslist.org/cpg/d/7.html\tzzz\tMalformed date\tCraigslist\tMetro Area",
    ].join("\n");

    const rows = craigslistRows(tsv, { now: new Date("2026-12-20T12:00:00Z") });
    expect(rows).toEqual([
      {
        url: "https://sfbay.craigslist.org/cpg/d/2.html",
        date: "2026-12-18",
        title: "Newer gig",
        location: "Metro Area",
      },
      {
        url: "https://sfbay.craigslist.org/cpg/d/1.html",
        date: "2026-12-10",
        title: "Older gig",
        location: "Metro Area",
      },
    ]);
  });
});

describe("platforms store", () => {
  it("validates status updates, sanitizes non-https URLs, persists to SQLite and gig-status.json", () => {
    const dataRoot = makeTempWorkspace();
    writeFileSync(
      join(dataRoot, "data", "gig-platforms.json"),
      JSON.stringify({
        checked: "2026-12-18",
        ai: [
          {
            id: "alpha-ai",
            name: "Alpha AI",
            url: "javascript:alert(1)",
            sources: ["https://r.example/1", "http://insecure.example/2"],
            searches: [
              { label: "Good", url: "https://example.com/search" },
              { label: "Bad", url: "ftp://example.com/bad" },
            ],
          },
        ],
        local: [],
      }),
    );

    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      expect(setPlatformStatus(wsDb.db, dataRoot, { id: "alpha-ai", status: "hired-lol" }).ok).toBe(
        false,
      );
      expect(setPlatformStatus(wsDb.db, dataRoot, { id: "../x", status: "active" }).ok).toBe(false);
      expect(
        setPlatformStatus(wsDb.db, dataRoot, { id: "not-in-catalog", status: "active" }).ok,
      ).toBe(false);

      const saved = setPlatformStatus(
        wsDb.db,
        dataRoot,
        { id: "alpha-ai", status: "active" },
        { now: new Date("2026-12-20T12:00:00Z") },
      );
      expect(saved).toEqual({
        ok: true,
        id: "alpha-ai",
        status: "active",
        statusAt: "2026-12-20",
      });

      const built = buildPlatforms(wsDb.db, dataRoot);
      expect(built.ai[0]?.status).toBe("active");
      expect(built.ai[0]?.statusAt).toBe("2026-12-20");
      expect(built.ai[0]?.url).toBe("");
      expect(built.ai[0]?.sources).toEqual(["https://r.example/1"]);
      expect(built.ai[0]?.searches).toEqual([{ label: "Good", url: "https://example.com/search" }]);

      const mirrored = JSON.parse(
        readFileSync(join(dataRoot, "data", "gig-status.json"), "utf8"),
      ) as { status: Record<string, { status: string; at: string }> };
      expect(mirrored.status["alpha-ai"]).toEqual({ status: "active", at: "2026-12-20" });

      expect(setPlatformStatus(wsDb.db, dataRoot, { id: "alpha-ai", status: "" }).ok).toBe(true);
      expect(buildPlatforms(wsDb.db, dataRoot).ai[0]?.status).toBe("");
    } finally {
      wsDb.db.close();
    }
  });

  it("imports legacy gig-status.json once and ignores symlinked files outside dataRoot", () => {
    const dataRoot = makeTempWorkspace();
    const outside = makeTempWorkspace();
    writeFileSync(
      join(outside, "secret.json"),
      JSON.stringify({ ai: [{ id: "leak", name: "Leak" }], local: [] }),
    );
    writeFileSync(
      join(dataRoot, "data", "gig-status.json"),
      JSON.stringify({ status: { "beta-ai": { status: "watching", at: "2026-12-15" } } }),
    );
    try {
      symlinkSync(join(outside, "secret.json"), join(dataRoot, "data", "gig-platforms.json"));
    } catch {
      // Skip symlink creation if platform denies it (e.g. unprivileged Windows).
      return;
    }

    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      const built = buildPlatforms(wsDb.db, dataRoot);
      expect(built.ai).toEqual([]);
      const imported = wsDb.db
        .prepare("SELECT status, updated_at FROM platform_statuses WHERE id = ?")
        .get("beta-ai") as { status: string; updated_at: string } | undefined;
      expect(imported).toEqual({ status: "watching", updated_at: "2026-12-15" });
    } finally {
      wsDb.db.close();
    }
  });
});
