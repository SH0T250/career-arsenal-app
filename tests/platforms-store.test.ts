import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
  it("keeps the newest same-day listings when the row cap applies", () => {
    const lines = ["url\tfirst_seen\ttitle\tcompany\tlocation"];
    for (let i = 0; i < 31; i++) {
      const minute = String(i).padStart(2, "0");
      lines.push(
        "https://sfbay.craigslist.org/cpg/d/" +
          String(i) +
          ".html\t2026-12-19T10:" +
          minute +
          ":00Z\tGig " +
          String(i) +
          "\tCraigslist\tMetro Area",
      );
    }
    const rows = craigslistRows(lines.join("\n"), { now: new Date("2026-12-20T12:00:00Z") });
    expect(rows).toHaveLength(30);
    expect(rows[0]?.title).toBe("Gig 30");
    expect(rows.some((r) => r.title === "Gig 0")).toBe(false);
  });

  it("keeps craigslist.org rows whose company column holds the employer name", () => {
    const tsv = [
      "url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation",
      "https://sfbay.craigslist.org/cpg/d/7.html\t2026-12-18\tCraigslist\tData entry gig\tAcme Staffing\tnew\tMetro Area",
    ].join("\n");
    const rows = craigslistRows(tsv, { now: new Date("2026-12-20T12:00:00Z") });
    expect(rows.map((r) => r.url)).toEqual(["https://sfbay.craigslist.org/cpg/d/7.html"]);
  });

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

  it("reads ISO timestamp dates, headerless scanner rows, and keeps the newest duplicate", () => {
    const stamped = [
      "url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation",
      "https://sfbay.craigslist.org/cpg/d/9.html\t2026-12-19T10:00:00.000Z\tcl\tStamped gig\tCraigslist\tadded\tMetro Area",
    ].join("\n");
    expect(craigslistRows(stamped, { now: new Date("2026-12-20T12:00:00Z") })).toEqual([
      {
        url: "https://sfbay.craigslist.org/cpg/d/9.html",
        date: "2026-12-19",
        title: "Stamped gig",
        location: "Metro Area",
      },
    ]);

    const headerless = [
      "https://sfbay.craigslist.org/cpg/d/8.html\t2026-12-15\tcl\tHeaderless gig\tCraigslist\tadded\tMetro Area",
    ].join("\n");
    expect(craigslistRows(headerless, { now: new Date("2026-12-20T12:00:00Z") })[0]?.title).toBe(
      "Headerless gig",
    );

    const dupes = [
      "url\tfirst_seen\ttitle\tcompany\tlocation",
      "https://sfbay.craigslist.org/cpg/d/5.html\t2026-12-11\tFirst older\tCraigslist\tMetro Area",
      "https://sfbay.craigslist.org/cpg/d/5.html\t2026-12-19\tLater newer\tCraigslist\tMetro Area",
    ].join("\n");
    const rows = craigslistRows(dupes, { now: new Date("2026-12-20T12:00:00Z") });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.date).toBe("2026-12-19");
    expect(rows[0]?.title).toBe("Later newer");
  });

  it("keeps the later same-day occurrence when duplicates carry ISO timestamps", () => {
    const tsv = [
      "url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation",
      "https://sfbay.craigslist.org/cpg/d/3.html\t2026-12-19T09:00:00.000Z\tcl\tMorning\tCraigslist\tadded\tMetro Area",
      "https://sfbay.craigslist.org/cpg/d/3.html\t2026-12-19T15:00:00.000Z\tcl\tAfternoon\tCraigslist\tadded\tMetro Area",
    ].join("\n");
    const rows = craigslistRows(tsv, { now: new Date("2026-12-20T12:00:00Z") });
    expect(rows.map((r) => r.title)).toEqual(["Afternoon"]);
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

  it("does not mark a malformed legacy gig-status.json as imported and never overwrites it", () => {
    const dataRoot = makeTempWorkspace();
    writeFileSync(
      join(dataRoot, "data", "gig-platforms.json"),
      JSON.stringify({ ai: [{ id: "alpha-ai", name: "Alpha AI" }], local: [] }),
    );
    const legacyPath = join(dataRoot, "data", "gig-status.json");
    const broken = '{ "status": { "alpha-ai": { "status": "active"';
    writeFileSync(legacyPath, broken);

    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      buildPlatforms(wsDb.db, dataRoot);
      const marker = () =>
        wsDb.db
          .prepare("SELECT value FROM meta WHERE key = ?")
          .get("platforms_legacy_status_imported");
      expect(marker()).toBeUndefined();

      const saved = setPlatformStatus(wsDb.db, dataRoot, { id: "alpha-ai", status: "watching" });
      expect(saved.ok).toBe(true);
      expect(readFileSync(legacyPath, "utf8")).toBe(broken);
      expect(marker()).toBeUndefined();

      // Still broken across a page load: the import stays pending and the file stays intact.
      buildPlatforms(wsDb.db, dataRoot);
      expect(marker()).toBeUndefined();
      expect(setPlatformStatus(wsDb.db, dataRoot, { id: "alpha-ai", status: "applied" }).ok).toBe(
        true,
      );
      expect(readFileSync(legacyPath, "utf8")).toBe(broken);

      writeFileSync(
        legacyPath,
        JSON.stringify({
          status: {
            "alpha-ai": { status: "dropped", at: "2026-12-01" },
            "gamma-ai": { status: "active", at: "2026-12-03" },
          },
        }),
      );
      // Once repaired, legacy records merge in without replacing the newer SQLite status.
      const built = buildPlatforms(wsDb.db, dataRoot);
      expect(built.ai[0]?.status).toBe("applied");
      expect(marker()).toBeDefined();
      const gamma = wsDb.db
        .prepare("SELECT status FROM platform_statuses WHERE id = ?")
        .get("gamma-ai") as { status: string } | undefined;
      expect(gamma).toEqual({ status: "active" });
    } finally {
      wsDb.db.close();
    }
  });

  it("imports a repaired legacy gig-status.json on a later read when nothing was saved yet", () => {
    const dataRoot = makeTempWorkspace();
    const legacyPath = join(dataRoot, "data", "gig-status.json");
    writeFileSync(legacyPath, "not json");
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      buildPlatforms(wsDb.db, dataRoot);
      writeFileSync(
        legacyPath,
        JSON.stringify({ status: { "beta-ai": { status: "active", at: "2026-12-02" } } }),
      );
      buildPlatforms(wsDb.db, dataRoot);
      const imported = wsDb.db
        .prepare("SELECT status, updated_at FROM platform_statuses WHERE id = ?")
        .get("beta-ai") as { status: string; updated_at: string } | undefined;
      expect(imported).toEqual({ status: "active", updated_at: "2026-12-02" });
    } finally {
      wsDb.db.close();
    }
  });

  it("keeps only the first card when the catalog repeats a platform id", () => {
    const dataRoot = makeTempWorkspace();
    writeFileSync(
      join(dataRoot, "data", "gig-platforms.json"),
      JSON.stringify({
        ai: [
          { id: "alpha-ai", name: "Alpha AI" },
          { id: "alpha-ai", name: "Alpha AI copy" },
        ],
        local: [{ id: "alpha-ai", name: "Alpha local copy" }],
      }),
    );
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      const built = buildPlatforms(wsDb.db, dataRoot);
      expect(built.ai.map((c) => c.name)).toEqual(["Alpha AI"]);
      expect(built.local).toEqual([]);
    } finally {
      wsDb.db.close();
    }
  });

  it("treats structurally malformed legacy entries as invalid and preserves the file", () => {
    const dataRoot = makeTempWorkspace();
    writeFileSync(
      join(dataRoot, "data", "gig-platforms.json"),
      JSON.stringify({ ai: [{ id: "alpha-ai", name: "Alpha AI" }], local: [] }),
    );
    const legacyPath = join(dataRoot, "data", "gig-status.json");
    const malformed = JSON.stringify({ status: { "alpha-ai": "active" } });
    writeFileSync(legacyPath, malformed);
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      buildPlatforms(wsDb.db, dataRoot);
      expect(setPlatformStatus(wsDb.db, dataRoot, { id: "alpha-ai", status: "watching" }).ok).toBe(
        true,
      );
      buildPlatforms(wsDb.db, dataRoot);
      expect(setPlatformStatus(wsDb.db, dataRoot, { id: "alpha-ai", status: "applied" }).ok).toBe(
        true,
      );
      expect(readFileSync(legacyPath, "utf8")).toBe(malformed);
      expect(
        wsDb.db
          .prepare("SELECT value FROM meta WHERE key = ?")
          .get("platforms_legacy_status_imported"),
      ).toBeUndefined();
    } finally {
      wsDb.db.close();
    }
  });

  it("does not resurrect a status cleared while the legacy import was pending", () => {
    const dataRoot = makeTempWorkspace();
    writeFileSync(
      join(dataRoot, "data", "gig-platforms.json"),
      JSON.stringify({
        ai: [
          { id: "alpha-ai", name: "Alpha AI" },
          { id: "beta-ai", name: "Beta AI" },
        ],
        local: [],
      }),
    );
    const legacyPath = join(dataRoot, "data", "gig-status.json");
    writeFileSync(legacyPath, "not json");
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      buildPlatforms(wsDb.db, dataRoot);
      expect(setPlatformStatus(wsDb.db, dataRoot, { id: "alpha-ai", status: "active" }).ok).toBe(
        true,
      );
      expect(setPlatformStatus(wsDb.db, dataRoot, { id: "alpha-ai", status: "" }).ok).toBe(true);
      writeFileSync(
        legacyPath,
        JSON.stringify({
          status: {
            "alpha-ai": { status: "watching", at: "2026-12-01" },
            "beta-ai": { status: "applied", at: "2026-12-02" },
          },
        }),
      );
      const built = buildPlatforms(wsDb.db, dataRoot);
      expect(built.ai.find((c) => c.id === "alpha-ai")?.status).toBe("");
      expect(built.ai.find((c) => c.id === "beta-ai")?.status).toBe("applied");
    } finally {
      wsDb.db.close();
    }
  });

  it("returns an empty catalog when gig-platforms.json is JSON null", () => {
    const dataRoot = makeTempWorkspace();
    writeFileSync(join(dataRoot, "data", "gig-platforms.json"), "null");
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    try {
      const built = buildPlatforms(wsDb.db, dataRoot);
      expect(built.ai).toEqual([]);
      expect(built.local).toEqual([]);
    } finally {
      wsDb.db.close();
    }
  });

  it("treats a legacy file without a status map as invalid and keeps the import pending while the file is missing", () => {
    const dataRoot = makeTempWorkspace();
    writeFileSync(
      join(dataRoot, "data", "gig-platforms.json"),
      JSON.stringify({ ai: [{ id: "alpha-ai", name: "Alpha AI" }], local: [] }),
    );
    const legacyPath = join(dataRoot, "data", "gig-status.json");
    const noEnvelope = JSON.stringify({ "alpha-ai": { status: "active", at: "2026-12-01" } });
    writeFileSync(legacyPath, noEnvelope);
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    const marker = () =>
      wsDb.db
        .prepare("SELECT value FROM meta WHERE key = ?")
        .get("platforms_legacy_status_imported");
    try {
      buildPlatforms(wsDb.db, dataRoot);
      expect(marker()).toBeUndefined();
      expect(setPlatformStatus(wsDb.db, dataRoot, { id: "alpha-ai", status: "watching" }).ok).toBe(
        true,
      );
      expect(readFileSync(legacyPath, "utf8")).toBe(noEnvelope);

      // Moved away during repair, then put back repaired: still pending, so it merges later.
      rmSync(legacyPath);
      buildPlatforms(wsDb.db, dataRoot);
      expect(marker()).toBeUndefined();
      writeFileSync(
        legacyPath,
        JSON.stringify({ status: { "beta-ai": { status: "applied", at: "2026-12-02" } } }),
      );
      buildPlatforms(wsDb.db, dataRoot);
      expect(marker()).toBeDefined();
      const beta = wsDb.db
        .prepare("SELECT status FROM platform_statuses WHERE id = ?")
        .get("beta-ai") as { status: string } | undefined;
      expect(beta).toEqual({ status: "applied" });
    } finally {
      wsDb.db.close();
    }
  });

  it("does not import its own mirror written while the legacy file was away, so a restored original still merges", () => {
    const dataRoot = makeTempWorkspace();
    writeFileSync(
      join(dataRoot, "data", "gig-platforms.json"),
      JSON.stringify({
        ai: [
          { id: "alpha-ai", name: "Alpha AI" },
          { id: "beta-ai", name: "Beta AI" },
        ],
        local: [],
      }),
    );
    const legacyPath = join(dataRoot, "data", "gig-status.json");
    const broken = "{ not json";
    writeFileSync(legacyPath, broken);
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    const marker = () =>
      wsDb.db
        .prepare("SELECT value FROM meta WHERE key = ?")
        .get("platforms_legacy_status_imported");
    const statusOf = (id: string) =>
      (
        wsDb.db.prepare("SELECT status FROM platform_statuses WHERE id = ?").get(id) as
          { status: string } | undefined
      )?.status;
    try {
      buildPlatforms(wsDb.db, dataRoot);
      rmSync(legacyPath);
      // A save while the file is away writes a mirror; a reload must not treat it as legacy input.
      expect(setPlatformStatus(wsDb.db, dataRoot, { id: "alpha-ai", status: "watching" }).ok).toBe(
        true,
      );
      buildPlatforms(wsDb.db, dataRoot);
      expect(marker()).toBeUndefined();

      const original = JSON.stringify({
        status: { "beta-ai": { status: "applied", at: "2026-12-02" } },
      });
      writeFileSync(legacyPath, original);
      buildPlatforms(wsDb.db, dataRoot);
      expect(marker()).toBeDefined();
      expect(statusOf("beta-ai")).toBe("applied");
      expect(statusOf("alpha-ai")).toBe("watching");
    } finally {
      wsDb.db.close();
    }
  });

  it("does not publish a mirror while pending if its fingerprint cannot be saved", () => {
    const dataRoot = makeTempWorkspace();
    writeFileSync(
      join(dataRoot, "data", "gig-platforms.json"),
      JSON.stringify({
        ai: [
          { id: "alpha-ai", name: "Alpha AI" },
          { id: "beta-ai", name: "Beta AI" },
        ],
        local: [],
      }),
    );
    const legacyPath = join(dataRoot, "data", "gig-status.json");
    writeFileSync(legacyPath, "{ not json");
    const wsDb = openWorkspaceDatabase({ dataRoot, engineDir });
    const marker = () =>
      wsDb.db
        .prepare("SELECT value FROM meta WHERE key = ?")
        .get("platforms_legacy_status_imported");
    try {
      buildPlatforms(wsDb.db, dataRoot);
      rmSync(legacyPath);
      wsDb.db.exec(
        "CREATE TRIGGER fail_mirror_hash BEFORE INSERT ON meta WHEN NEW.key LIKE 'platforms_legacy_mirror%' BEGIN SELECT RAISE(ABORT, 'metadata write failed'); END;",
      );
      expect(setPlatformStatus(wsDb.db, dataRoot, { id: "alpha-ai", status: "watching" }).ok).toBe(
        true,
      );
      expect(existsSync(legacyPath)).toBe(false);
      wsDb.db.exec("DROP TRIGGER fail_mirror_hash");

      buildPlatforms(wsDb.db, dataRoot);
      expect(marker()).toBeUndefined();
      writeFileSync(
        legacyPath,
        JSON.stringify({ status: { "beta-ai": { status: "applied", at: "2026-12-02" } } }),
      );
      const built = buildPlatforms(wsDb.db, dataRoot);
      expect(marker()).toBeDefined();
      expect(built.ai.find((c) => c.id === "beta-ai")?.status).toBe("applied");
      expect(built.ai.find((c) => c.id === "alpha-ai")?.status).toBe("watching");
    } finally {
      wsDb.db.close();
    }
  });
});
