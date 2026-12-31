import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Database } from "../arsenal/src/db/database.ts";
import { migrate } from "../arsenal/src/db/migrate.ts";
import {
  cleanPrefs,
  hasTrackerTable,
  connectorFor,
  createToolsStore,
  mapAiSortStatus,
  mapAlertsStatus,
  mapPlaywrightStatus,
  mapScanStatus,
  mapTargetingStatus,
  mapTrackerStatus,
  readConnectorItems,
  sanitizeDiagnostic,
  STALE_RESULT_MS,
} from "../arsenal/src/tools/store.ts";

const tempDirs: string[] = [];
const openDbs: Database[] = [];

function makeTempWorkspace(): { dataRoot: string; db: Database } {
  const dir = mkdtempSync(join(tmpdir(), "ca-tools-test-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "data"), { recursive: true });
  mkdirSync(join(dir, "config"), { recursive: true });
  const db = openDatabase(":memory:");
  migrate(db);
  openDbs.push(db);
  return { dataRoot: dir, db };
}

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    if (db?.isOpen) db.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("tools pure mappers", () => {
  const nowIso = "2026-12-23T18:00:00.000Z";
  const nowMs = Date.parse(nowIso);

  it("maps scan status across empty, singular healthy, failing, and stale ledgers", () => {
    expect(mapScanStatus(null, nowMs, nowIso).status).toBe("gray");

    const singular = mapScanStatus(
      {
        schedule: null,
        runs: [],
        sourceHealth: {
          asOf: "2026-12-23T17:00:00.000Z",
          logDate: "2026-12-23",
          counts: { total: 1, ok: 1, partial: 0, failing: 0 },
          boards: [],
          notes: [],
          notesUpdated: "",
        },
        boards: [],
        scanLog: [],
        aiSort: { careerTrack: 0, offTarget: 0, unsorted: 0, total: 0 },
      },
      nowMs,
      nowIso,
    );
    expect(singular.status).toBe("green");
    expect(singular.reason).toContain("1 of 1 board OK");

    const failing = mapScanStatus(
      {
        schedule: null,
        runs: [],
        sourceHealth: {
          asOf: "2026-12-23T17:00:00.000Z",
          logDate: "2026-12-23",
          counts: { total: 3, ok: 2, partial: 0, failing: 1 },
          boards: [
            {
              name: "Acme Jobs",
              state: "failing",
              ledgerStatus: "network",
              checkedAt: "2026-12-23T17:00:00.000Z",
              basis: "ledger",
              runsInARow: 2,
              lastError: "Bearer sk-secret-token-123456 failed",
              lastGood: null,
              lastGoodApprox: false,
              since: "2026-12-23",
              source: "",
              sinceFloor: false,
            },
          ],
          notes: [],
          notesUpdated: "",
        },
        boards: [],
        scanLog: [],
        aiSort: { careerTrack: 0, offTarget: 0, unsorted: 0, total: 0 },
      },
      nowMs,
      nowIso,
    );
    expect(failing.status).toBe("yellow");
    expect(failing.details).toHaveLength(1);
    expect(failing.details[0]?.name).toBe("Acme Jobs");
    expect(failing.details[0]?.why).not.toContain("sk-secret-token-123456");
    expect(failing.details[0]?.why).toContain("[redacted]");
  });

  it("maps AI sort counts cleanly", () => {
    expect(
      mapAiSortStatus({ careerTrack: 0, offTarget: 0, unsorted: 0, total: 0 }, null, nowMs, nowIso)
        .status,
    ).toBe("gray");
    const pending = mapAiSortStatus(
      { careerTrack: 0, offTarget: 0, unsorted: 3, total: 3 },
      null,
      nowMs,
      nowIso,
    );
    expect(pending.status).toBe("yellow");
    expect(pending.reason).toContain("3 active job leads are waiting");

    const allDone = mapAiSortStatus(
      { careerTrack: 4, offTarget: 2, unsorted: 0, total: 6 },
      { updated: "2026-12-23T17:00:00.000Z" },
      nowMs,
      nowIso,
    );
    expect(allDone.status).toBe("green");
    expect(allDone.reason).toContain("4 Career Track, 2 Off-Target");
  });

  it("maps ntfy alerts config without ever exposing the topic secret", () => {
    expect(mapAlertsStatus(null, nowIso).status).toBe("gray");
    expect(mapAlertsStatus({}, nowIso).status).toBe("red");
    const ok = mapAlertsStatus(
      { ntfy_topic: "super-secret-topic-9999", ntfy_server: "https://ntfy.example.test" },
      nowIso,
    );
    expect(ok.status).toBe("green");
    expect(ok.reason).toContain("ntfy.example.test");
    expect(ok.reason).not.toContain("super-secret-topic-9999");

    const badProto = mapAlertsStatus(
      { ntfy_topic: "secret", ntfy_server: "http://ntfy.example.test" },
      nowIso,
    );
    expect(badProto.status).toBe("yellow");
    expect(badProto.reason).toContain("https://");
  });

  it("validates tracker table, portals YAML syntax, and Playwright manifest version", () => {
    expect(
      mapTrackerStatus({ kind: "ok", text: "plain notes only", mtimeMs: nowMs }, nowIso).status,
    ).toBe("yellow");
    expect(
      mapTargetingStatus({ kind: "ok", text: "portals: [unclosed", mtimeMs: nowMs }, nowIso).status,
    ).toBe("red");
    expect(mapPlaywrightStatus(null, nowIso).status).toBe("yellow");
    expect(mapPlaywrightStatus({}, nowIso).status).toBe("yellow");
    const ok = mapPlaywrightStatus({ version: "1.65.1" }, nowIso);
    expect(ok.status).toBe("green");
    expect(ok.reason).toContain("1.65.1");
  });

  it("parses connector-status.json items, matches aliases, and redacts secrets", () => {
    const items = readConnectorItems({
      updated: nowIso,
      items: [
        {
          name: "Gmail sweep",
          status: "green",
          reason: "Last sweep ok token=supersecret123",
          checked: nowIso,
        },
        { name: "Google Calendar", status: "yellow", reason: "Needs refresh", checked: nowIso },
        { name: "InvalidStatus", status: "purple", reason: "Fallback", checked: "not-a-date" },
      ],
    });
    expect(items).toHaveLength(3);
    expect(connectorFor("email-sweep", items)?.status).toBe("green");
    expect(connectorFor("email-sweep", items)?.reason).not.toContain("supersecret123");
    expect(connectorFor("calendar", items)?.status).toBe("yellow");
    expect(items[2]?.status).toBe("gray");
    expect(items[2]?.checked).toBeNull();
    expect(sanitizeDiagnostic("https://user:pass@example.test/api")).not.toContain("user:pass");
  });

  it("redacts full Authorization and Bearer credentials, JWTs, and AWS keys", () => {
    const auth = sanitizeDiagnostic("Authorization: Bearer abcdef123456");
    expect(auth).not.toContain("abcdef123456");
    expect(auth).toContain("[redacted]");
    expect(sanitizeDiagnostic("authorization=Basic dXNlcjpwYXNz")).not.toContain("dXNlcjpwYXNz");
    expect(sanitizeDiagnostic("Bearer zzzz9999aaaa failed")).not.toContain("zzzz9999aaaa");
    expect(sanitizeDiagnostic("jwt eyJhbGciOi.eyJzdWIiOi.sig_x here")).not.toContain("eyJzdWIiOi");
    expect(sanitizeDiagnostic("key AKIAIOSFODNN7EXAMPLE end")).not.toContain(
      "AKIAIOSFODNN7EXAMPLE",
    );
    expect(sanitizeDiagnostic("normal text with basic checks")).toBe(
      "normal text with basic checks",
    );
    expect(sanitizeDiagnostic('Authorization: "abc123token"')).not.toContain("abc123token");
    expect(sanitizeDiagnostic("Authorization: 'abc123token'")).not.toContain("abc123token");
    expect(sanitizeDiagnostic("Bearer abc")).toBe("Bearer [redacted]");
    expect(sanitizeDiagnostic('{"Authorization":"Basic dXNlcjpwYXNzd29yZA=="}')).not.toContain(
      "dXNlcjpwYXNzd29yZA",
    );
    expect(sanitizeDiagnostic('{"password":"hunter22"}')).not.toContain("hunter22");
    expect(sanitizeDiagnostic('Authorization: "Basic dXNlcjpw YXNz d29yZA=="')).not.toContain(
      "YXNz",
    );
    expect(
      sanitizeDiagnostic('Authorization: Digest username="bob", response="abc123hash"'),
    ).not.toContain("abc123hash");
    const items = readConnectorItems({
      items: [{ name: "Gmail", status: "red", reason: "Authorization: Bearer abcdef123456" }],
    });
    expect(items[0]?.reason).not.toContain("abcdef123456");
  });

  it("requires a real tracker table and a YAML mapping for targeting", () => {
    expect(hasTrackerTable("| just one line |\n")).toBe(false);
    expect(hasTrackerTable("| # | Date | Company |\n")).toBe(false);
    expect(hasTrackerTable("| Fruit | Count |\n|---|---|\n| Apple | 3 |\n")).toBe(false);
    expect(hasTrackerTable("| # | Date | Company | Role | Score | Status |\n|---|---|\n")).toBe(
      false,
    );
    expect(
      hasTrackerTable(
        "    | # | Date | Company | Role | Score | Status |\n    |---|---|---|---|---|---|\n",
      ),
    ).toBe(false);
    expect(
      hasTrackerTable(
        "```\n| # | Date | Company | Role | Score | Status |\n|---|---|---|---|---|---|\n```\n",
      ),
    ).toBe(false);
    expect(
      hasTrackerTable(
        "| # | Date | Company | Role | Score | Status |\n|---|---|---|---|---|---|\n",
      ),
    ).toBe(true);
    expect(
      mapTrackerStatus({ kind: "ok", text: "| just one line |", mtimeMs: nowMs }, nowIso).status,
    ).toBe("yellow");
    const labeled = mapTrackerStatus({ kind: "missing" }, nowIso, "applications.md");
    expect(labeled.reason).toBe("applications.md is missing.");

    expect(
      mapTargetingStatus({ kind: "ok", text: "- a\n- b\n", mtimeMs: nowMs }, nowIso).status,
    ).toBe("yellow");
    expect(
      mapTargetingStatus({ kind: "ok", text: "!!timestamp 2026-12-23\n", mtimeMs: nowMs }, nowIso)
        .status,
    ).toBe("yellow");
    expect(
      mapTargetingStatus({ kind: "ok", text: "a: 1\n---\nb: [\n", mtimeMs: nowMs }, nowIso).status,
    ).toBe("red");
    expect(
      mapTargetingStatus({ kind: "ok", text: "a: 1\n---\nb: 2\n", mtimeMs: nowMs }, nowIso).status,
    ).toBe("red");
    expect(
      mapTargetingStatus({ kind: "ok", text: "portals:\n  - name: Acme\n", mtimeMs: nowMs }, nowIso)
        .status,
    ).toBe("green");
  });

  it("parses YAML with warnings without printing source lines to stderr", () => {
    const warnings: unknown[] = [];
    const original = process.emitWarning;
    process.emitWarning = ((warning: unknown) => {
      warnings.push(warning);
    }) as typeof process.emitWarning;
    try {
      const result = mapTargetingStatus(
        { kind: "ok", text: "a: !foo SECRETLINE\nb: 1\n", mtimeMs: nowMs },
        nowIso,
      );
      expect(result.status).toBe("green");
    } finally {
      process.emitWarning = original;
    }
    expect(warnings).toEqual([]);
  });

  it("cleans read-only preferences safely", () => {
    const cleaned = cleanPrefs({
      rows: { bogus: { hidden: true }, node: { note: "ok", hidden: true } },
    });
    expect(Object.keys(cleaned.rows)).toEqual(["node"]);
    expect(cleaned.rows.node).toEqual({ hidden: true, note: "ok" });
  });

  it("redacts truncated, escaped-quote, and backtick-quoted credential values", () => {
    const bs = String.fromCharCode(92);
    const bt = String.fromCharCode(96);
    const cases = [
      'Authorization: "Basic Zm9v YmFy',
      "Authorization: 'Basic abc" + bs + "'secret'",
      "Authorization: 'Basic abc" + bs + "'secret",
      "token: 'it" + bs + "'s secret value'",
      "Authorization: " + bt + "Basic abc secret" + bt,
      "Authorization: Bearer " + bt + "abc secret" + bt,
      'Authorization: "Basic ' + "zq".repeat(400) + '"',
      '{"password":"' + "hunter2 ".repeat(80),
    ];
    for (const input of cases) {
      const out = sanitizeDiagnostic(input);
      expect(out).toContain("[redacted]");
      for (const leak of ["Zm9v", "secret", "abc", "zqzq", "hunter2"]) {
        expect(out).not.toContain(leak);
      }
    }
  });

  it("ignores tracker examples in indented code and tracker rows inside unrelated tables", () => {
    const header = "| # | Date | Company | Role | Score | Status |";
    const sep = "|---|---|---|---|---|---|";
    expect(hasTrackerTable(`${header}\n${sep}\n`)).toBe(true);
    expect(hasTrackerTable(` \t${header}\n \t${sep}\n`)).toBe(false);
    expect(hasTrackerTable(`\t${header}\n\t${sep}\n`)).toBe(false);
    expect(hasTrackerTable(`| Fruit | Count |\n|---|---|\n${header}\n${sep}\n`)).toBe(false);
    expect(hasTrackerTable(`Fruit | Count\n---|---|\n${header}\n${sep}\n`)).toBe(false);
    expect(
      hasTrackerTable(`| Fruit | Count |\n|---|---|\n| Apple | 3 |\n\n${header}\n${sep}\n`),
    ).toBe(true);
    const bs = String.fromCharCode(92);
    const escaped = `| # | Date | Company | Role | Score | Status | Notes ${bs}| Extra |`;
    // Seven logical columns: the escaped pipe is not a column boundary.
    expect(hasTrackerTable(`${escaped}\n|---|---|---|---|---|---|---|\n`)).toBe(true);
    expect(hasTrackerTable(`${escaped}\n|---|---|---|---|---|---|---|---|\n`)).toBe(false);
    expect(
      hasTrackerTable(
        `| # | Date | Company | Role | Score | Status |\n|---|---|---|---|---|---|\n`,
      ),
    ).toBe(true);
  });

  it("treats comment-only portals.yml as empty and rejects a dangling YAML directive", () => {
    const status = (text: string) =>
      mapTargetingStatus({ kind: "ok", text, mtimeMs: nowMs }, nowIso);
    expect(status("# just a comment\n# another\n")).toMatchObject({
      status: "yellow",
      reason: "portals.yml has only comments.",
    });
    expect(status("%YAML 1.2\n---\nportals: []\n").status).toBe("green");
    expect(status("portals: []\n...\n%YAML 1.2\n").status).toBe("red");
    expect(status("---\nportals: []\n...\n%YAML 1.2\n").status).toBe("red");
  });
});

describe("createToolsStore", () => {
  it("computes local status, returns idle state after recheck, and keeps full-check timestamp accurate", async () => {
    const { dataRoot, db } = makeTempWorkspace();
    writeFileSync(
      join(dataRoot, "data", "applications.md"),
      [
        "| # | Date | Company | Role | Score | Status |",
        "|---|---|---|---|---|---|",
        "| 1 | 2026-12-23 | Acme | PM | 4.5 | Applied |",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(join(dataRoot, "portals.yml"), "portals:\n  - name: Acme\n", "utf8");
    writeFileSync(
      join(dataRoot, "data", "connector-status.json"),
      JSON.stringify({
        updated: "2026-12-23T17:30:00.000Z",
        items: [
          {
            name: "Email Sweep",
            status: "green",
            reason: "Checked 4 messages",
            checked: "2026-12-23T17:30:00.000Z",
          },
        ],
      }),
      "utf8",
    );

    let nowMs = Date.parse("2026-12-23T18:00:00.000Z");
    const store = createToolsStore({
      dataRoot,
      repoRoot: process.cwd(),
      db,
      now: () => nowMs,
    });

    const initial = store.view();
    expect(initial.tools).toHaveLength(10);
    expect(initial.tools.find((t) => t.id === "email-sweep")?.name).toBe("Email Sweep");
    expect(initial.tools.find((t) => t.id === "node")?.status).toBe("green");
    expect(initial.tools.find((t) => t.id === "tracker")?.status).toBe("green");
    expect(initial.tools.find((t) => t.id === "targeting")?.status).toBe("green");

    const recheckedAll = await store.recheck("all");
    expect(recheckedAll.running).toBe(false);
    expect(recheckedAll.tools.every((t) => t.checking === false)).toBe(true);
    expect(recheckedAll.updated).toBe("2026-12-23T18:00:00.000Z");

    // Single tool recheck must NOT advance Last full check (updated)
    nowMs += 5 * 60_000;
    const recheckedOne = await store.recheck("node");
    expect(recheckedOne.running).toBe(false);
    expect(recheckedOne.updated).toBe("2026-12-23T18:00:00.000Z");
    expect(recheckedOne.tools.find((t) => t.id === "node")?.checked).toBe(
      "2026-12-23T18:05:00.000Z",
    );

    // Advance clock past STALE_RESULT_MS -> cached green local rows downgrade to yellow
    nowMs += STALE_RESULT_MS + 60_000;
    const staleView = store.view();
    const staleNode = staleView.tools.find((t) => t.id === "node");
    expect(staleNode?.status).toBe("yellow");
    expect(staleNode?.reason).toContain("Stale check:");
  });

  it("leaves Last full check null until a full recheck has been saved", async () => {
    const { dataRoot, db } = makeTempWorkspace();
    let nowMs = Date.parse("2026-12-23T18:00:00.000Z");
    const store = createToolsStore({ dataRoot, repoRoot: process.cwd(), db, now: () => nowMs });
    expect(store.view().updated).toBeNull();
    nowMs += 60_000;
    expect(store.view().updated).toBeNull();
    const one = await store.recheck("node");
    expect(one.updated).toBeNull();
    const all = await store.recheck("all");
    expect(all.updated).toBe("2026-12-23T18:01:00.000Z");
  });

  it("keeps the Daily job scan row independent of the job_leads table", () => {
    const { dataRoot, db } = makeTempWorkspace();
    writeFileSync(
      join(dataRoot, "data", "portal-health.tsv"),
      [
        "checked_at\tportal\tstatus",
        "2026-12-23T17:30:00.000Z\tNorthwind Grid\treachable",
        "",
      ].join("\n"),
      "utf8",
    );
    db.exec("DROP TABLE job_leads");
    const store = createToolsStore({
      dataRoot,
      repoRoot: process.cwd(),
      db,
      now: () => Date.parse("2026-12-23T18:00:00.000Z"),
    });
    const tools = store.view().tools;
    expect(tools.find((t) => t.id === "scan")?.status).not.toBe("red");
    expect(tools.find((t) => t.id === "scan")?.reason).toContain("1 of 1 board OK");
    expect(tools.find((t) => t.id === "ai-sort")?.status).toBe("red");
  });

  it("reads the recent tail of an oversized scan ledger like the Scans page", () => {
    const { dataRoot, db } = makeTempWorkspace();
    const lines = ["checked_at\tportal\tstatus"];
    const filler = "x".repeat(200);
    for (let i = 0; i < 45000; i += 1) {
      lines.push(`2026-12-01T00:00:00.000Z\tOld Board ${i} ${filler}\treachable`);
    }
    lines.push("2026-12-23T17:30:00.000Z\tNorthwind Grid\treachable", "");
    const text = lines.join("\n");
    expect(Buffer.byteLength(text)).toBeGreaterThan(8 * 1024 * 1024);
    writeFileSync(join(dataRoot, "data", "portal-health.tsv"), text, "utf8");
    const store = createToolsStore({
      dataRoot,
      repoRoot: process.cwd(),
      db,
      now: () => Date.parse("2026-12-23T18:00:00.000Z"),
    });
    const scan = store.view().tools.find((t) => t.id === "scan");
    expect(scan?.reason).not.toContain("No scan ledger yet");
    expect(scan?.status).not.toBe("gray");
  });

  it("refuses writes inside engineDir even when engineDir option is omitted", async () => {
    const repo = mkdtempSync(join(tmpdir(), "ca-tools-engine-"));
    tempDirs.push(repo);
    const enginePath = join(repo, "engine");
    mkdirSync(join(enginePath, "data"), { recursive: true });
    const db = openDatabase(":memory:");
    migrate(db);
    openDbs.push(db);

    const store = createToolsStore({
      dataRoot: enginePath,
      repoRoot: repo,
      db,
    });

    await expect(store.recheck("node")).rejects.toMatchObject({
      status: 403,
      code: "protected_path",
    });
  });

  it("refuses symlinks when reading workspace files", () => {
    const { dataRoot, db } = makeTempWorkspace();
    const outside = mkdtempSync(join(tmpdir(), "ca-outside-"));
    tempDirs.push(outside);
    const secretFile = join(outside, "alerts.json");
    writeFileSync(secretFile, JSON.stringify({ ntfy_topic: "leaked" }), "utf8");
    try {
      symlinkSync(secretFile, join(dataRoot, "config", "alerts.local.json"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        return;
      }
      throw error;
    }

    const store = createToolsStore({ dataRoot, repoRoot: process.cwd(), db });
    const alerts = store.view().tools.find((t) => t.id === "alerts");
    expect(alerts?.status).toBe("gray");
  });
});
