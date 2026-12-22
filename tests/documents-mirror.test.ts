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
import { syncApplications } from "../arsenal/src/applications/sync.ts";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import {
  parseArtifactIndex,
  reportNumOf,
  resolveArtifacts,
} from "../arsenal/src/documents/artifacts.ts";
import {
  isCurrentCopy,
  listDocuments,
  packetFilesFor,
  readMirrorConfig,
  resolveCompanyFolder,
  resolveConfinedMirrorPath,
  syncPackets,
  type TrackerRowForMirror,
} from "../arsenal/src/documents/mirror.ts";
import {
  classifyDocumentFile,
  isSafeSingleSegment,
  rowCompanyName,
  sanitizeFolder,
} from "../arsenal/src/documents/schema.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const engineDir = join(repoRoot, "engine");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRel(root: string, rel: string, content: string): string {
  const full = join(root, ...rel.split("/"));
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("documents schema & artifact resolution", () => {
  it("sanitizes company folders, resolves ? via Via, and classifies file kinds", () => {
    expect(sanitizeFolder('Acme: Corp / "West"?')).toBe("Acme Corp West");
    expect(sanitizeFolder("..")).toBe("Unknown");
    expect(rowCompanyName({ company: "?", via: "Beacon Recruiting" })).toBe("Beacon Recruiting");
    expect(rowCompanyName({ company: "Northwind Labs", via: "Direct" })).toBe("Northwind Labs");

    expect(classifyDocumentFile("cv-001-northwind.pdf")).toEqual({
      kind: "cv",
      label: "Tailored resume",
    });
    expect(classifyDocumentFile("001-cv.pdf").kind).toBe("cv");
    expect(classifyDocumentFile("001-cover.pdf")).toEqual({
      kind: "cover",
      label: "Cover letter",
    });
    expect(classifyDocumentFile("interview-prep-northwind.md")).toEqual({
      kind: "prep",
      label: "Interview prep",
    });
    expect(classifyDocumentFile("001-northwind-2026-11-03.md")).toEqual({
      kind: "report",
      label: "Evaluation report",
    });
    expect(classifyDocumentFile("001-northwind-jd.md")).toEqual({
      kind: "jd",
      label: "Job description",
    });
    expect(classifyDocumentFile("001-payload.json")).toEqual({
      kind: "data",
      label: "Cover letter data",
    });
  });

  it("parses artifact manifest and keeps nested bundle names collision-free per role", () => {
    const tsv = [
      "report	cv	cover	payload",
      "042	applications/acme-ops/cv.pdf	acme-ops-cover.pdf	applications/acme-ops/payload.json",
      "043	-	acme-analyst-cover.pdf	-",
    ].join("\n");
    const index = parseArtifactIndex(tsv);
    const rows = [
      { id: "1", num: 1, company: "Acme", role: "Ops", via: "Direct", reportNumbers: '["42"]' },
      { id: "2", num: 2, company: "Acme", role: "Analyst", via: "Direct", reportNumbers: '["43"]' },
    ];
    const resolved = resolveArtifacts(rows, {
      index,
      outputFiles: ["acme-ops-cover.pdf", "acme-analyst-cover.pdf"],
      exists: () => true,
    });
    expect(resolved["1"]).toEqual({
      cv: "applications/acme-ops/cv.pdf",
      cover: "acme-ops-cover.pdf",
      payload: "applications/acme-ops/payload.json",
    });
    expect(resolved["2"]).toEqual({
      cv: null,
      cover: "acme-analyst-cover.pdf",
      payload: null,
    });

    const spec = packetFilesFor(
      {
        ...rows[0]!,
        reportFile: "reports/042-acme-ops-2026-11-03.md",
        reportLink: null,
        reportTarget: null,
      },
      {
        artifacts: resolved["1"],
        jds: ["042-acme-ops.md"],
        reports: ["042-acme-ops-2026-11-03.md"],
        prep: ["acme-ops.md"],
      },
    );
    expect(spec?.files.map((f) => f.name)).toEqual([
      "042-cv.pdf",
      "acme-ops-cover.pdf",
      "042-payload.json",
      "042-acme-ops.md",
      "042-acme-ops-2026-11-03.md",
      "interview-prep-acme-ops.md",
    ]);
  });

  it("matches existing company folders fuzzily and extracts report numbers", () => {
    expect(resolveCompanyFolder(["Northwind", "Kindling"], "Northwind Labs")).toBe("Northwind");
    expect(resolveCompanyFolder(["Kindling"], "Blue Heron Analytics")).toBe("Blue Heron Analytics");
    expect(
      reportNumOf({
        id: "1",
        num: 1,
        company: "A",
        via: "Direct",
        reportFile: "reports/007-acme-2026-11-03.md",
      }),
    ).toBe("7");
  });
});

describe("mirror config, SHA-256 skip, sync promote/demote, and symlink confinement", () => {
  it("reads valid relative and absolute mirror configs and rejects invalid staging", () => {
    const root = makeTempDir("arsenal-doc-cfg-");
    expect(readMirrorConfig(root)).toBeNull();

    writeRel(root, "config/profile.yml", "packet_mirror:\n  dir: packets\n  staging: Pending\n");
    const relCfg = readMirrorConfig(root);
    expect(relCfg).toEqual({ dir: join(root, "packets"), staging: "Pending" });

    writeRel(root, "config/profile.yml", "packet_mirror:\n  dir: packets\n  staging: ../escape\n");
    expect(readMirrorConfig(root)).toBeNull();
  });

  it("detects same-size content changes via SHA-256", async () => {
    const dir = makeTempDir("arsenal-doc-sha-");
    const a = writeRel(dir, "a.pdf", "AAAA");
    const b = writeRel(dir, "b.pdf", "AAAA");
    expect(await isCurrentCopy(a, b)).toBe(true);
    writeFileSync(b, "BBBB");
    expect(await isCurrentCopy(a, b)).toBe(false);
  });

  it("copies staged packets, promotes on Applied, demotes back, and never deletes user files", async () => {
    const root = makeTempDir("arsenal-doc-sync-");
    const mirror = join(root, "packets");
    mkdirSync(mirror, { recursive: true });
    writeRel(
      root,
      "config/profile.yml",
      "packet_mirror:\n  dir: packets\n  staging: Not Yet Applied\n",
    );
    writeRel(root, "reports/001-northwind-labs-2026-11-03.md", "# Report 1\n");
    writeRel(root, "jds/001-northwind-labs.md", "# JD 1\n");
    writeRel(root, "interview-prep/northwind-labs.md", "# Prep 1\n");
    writeRel(root, "output/cv-001-northwind.pdf", "%PDF-1.4 v1");
    writeRel(root, "data/pdf-index.tsv", "report\tcv\n1\tcv-001-northwind.pdf\n");

    const row: TrackerRowForMirror = {
      id: "1",
      num: 1,
      date: "2026-11-03",
      appliedDate: null,
      company: "Northwind Labs",
      via: "Direct",
      role: "Platform Engineer",
      url: "https://example.com/1",
      statusRaw: "Evaluated",
      statusId: "evaluated",
      statusLabel: "Evaluated",
      reportNumbers: "1",
      reportFile: "reports/001-northwind-labs-2026-11-03.md",
      reportLink: "[1](../reports/001-northwind-labs-2026-11-03.md)",
      reportTarget: "../reports/001-northwind-labs-2026-11-03.md",
    };

    // Dry run writes nothing
    const dry = await syncPackets({ dataRoot: root, tracker: [row], dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.actions.length).toBeGreaterThan(0);
    expect(existsSync(join(mirror, "Not Yet Applied", "Northwind Labs"))).toBe(false);

    // Real sync stages under Not Yet Applied
    const first = await syncPackets({ dataRoot: root, tracker: [row] });
    expect(first.ok).toBe(true);
    const stagedDir = join(mirror, "Not Yet Applied", "Northwind Labs");
    expect(existsSync(join(stagedDir, "cv-001-northwind.pdf"))).toBe(true);
    expect(existsSync(join(stagedDir, "interview-prep-northwind-labs.md"))).toBe(true);

    // User adds their own note inside staged folder
    writeFileSync(join(stagedDir, "my-personal-notes.txt"), "Keep me!");

    // Re-sync is idempotent (SHA-256 skip)
    const noop = await syncPackets({ dataRoot: root, tracker: [row] });
    expect(noop.actions).toEqual([]);

    // Promote to Applied: packet files move to main folder, user note stays untouched
    const appliedRow: TrackerRowForMirror = {
      ...row,
      statusRaw: "Applied",
      statusId: "applied",
      statusLabel: "Applied",
    };
    const promoted = await syncPackets({ dataRoot: root, tracker: [appliedRow] });
    expect(promoted.ok).toBe(true);
    expect(promoted.actions.some((a) => a.startsWith("promote ->"))).toBe(true);
    expect(existsSync(join(mirror, "Northwind Labs", "cv-001-northwind.pdf"))).toBe(true);
    expect(existsSync(join(stagedDir, "cv-001-northwind.pdf"))).toBe(false);
    expect(readFileSync(join(stagedDir, "my-personal-notes.txt"), "utf8")).toBe("Keep me!");

    // Update CV with same byte length triggers update
    writeRel(root, "output/cv-001-northwind.pdf", "%PDF-1.4 v2");
    const updated = await syncPackets({ dataRoot: root, tracker: [appliedRow] });
    expect(updated.actions).toContain("update -> Northwind Labs/cv-001-northwind.pdf");
    expect(readFileSync(join(mirror, "Northwind Labs", "cv-001-northwind.pdf"), "utf8")).toBe(
      "%PDF-1.4 v2",
    );

    // Demote back to Evaluated
    const demoted = await syncPackets({ dataRoot: root, tracker: [row] });
    expect(demoted.actions.some((a) => a.startsWith("demote ->"))).toBe(true);
    expect(existsSync(join(stagedDir, "cv-001-northwind.pdf"))).toBe(true);
    expect(existsSync(join(mirror, "Northwind Labs", "cv-001-northwind.pdf"))).toBe(false);
  });

  it("rejects traversal and symlink escapes outside the mirror root", async () => {
    const base = makeTempDir("arsenal-doc-sec-");
    const mirror = join(base, "mirror");
    const outside = join(base, "outside");
    mkdirSync(mirror, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "secret");
    writeRel(mirror, "Northwind/001-cv.pdf", "%PDF");

    const linkPath = join(mirror, "escape-link");
    let symlinkCreated = false;
    try {
      symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");
      symlinkCreated = true;
    } catch {
      // OS permissions may disallow symlinks in restricted environments.
    }

    const trav = await resolveConfinedMirrorPath(mirror, "../outside/secret.txt", "file");
    expect(trav.ok).toBe(false);
    if (!trav.ok) expect(trav.code).toBe("outside_mirror");

    const okFile = await resolveConfinedMirrorPath(mirror, "Northwind/001-cv.pdf", "file");
    expect(okFile.ok).toBe(true);

    const okRoot = await resolveConfinedMirrorPath(mirror, "", "folder");
    expect(okRoot.ok).toBe(true);

    if (symlinkCreated) {
      const escaped = await resolveConfinedMirrorPath(mirror, "escape-link/secret.txt", "file");
      expect(escaped.ok).toBe(false);
      if (!escaped.ok) expect(escaped.code).toBe("outside_mirror");
    }
  });

  it("lists documents from SQLite tracker rows and isolates sibling roles at one company", async () => {
    const root = makeTempDir("arsenal-doc-list-");
    mkdirSync(join(root, "data"), { recursive: true });
    mkdirSync(join(root, "reports"), { recursive: true });
    mkdirSync(join(root, "packets"), { recursive: true });

    writeRel(root, "config/profile.yml", "packet_mirror:\n  dir: packets\n");
    writeRel(
      root,
      "data/applications.md",
      [
        "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |",
        "|---|------|---------|-----|------|-------|--------|-----|--------|-------|",
        "| 1 | 2026-11-03 | Acme Corp | Direct | Ops Lead | 4.5/5 | Applied | yes | [1](../reports/001-acme-ops-2026-11-03.md) | Applied |",
        "| 2 | 2026-11-05 | Acme Corp | Direct | Analyst | 4.0/5 | Applied | yes | [2](../reports/002-acme-analyst-2026-11-05.md) | Applied |",
      ].join("\n"),
    );
    writeRel(root, "reports/001-acme-ops-2026-11-03.md", "# Ops");
    writeRel(root, "reports/002-acme-analyst-2026-11-05.md", "# Analyst");
    writeRel(
      root,
      "data/pdf-index.tsv",
      [
        "report\tcv\tcover",
        "1\tapplications/acme-ops/cv.pdf\tacme-ops-cover.pdf",
        "2\tapplications/acme-analyst/cv.pdf\tacme-analyst-cover.pdf",
      ].join("\n"),
    );
    writeRel(root, "packets/Acme Corp/001-cv.pdf", "cv1");
    writeRel(root, "packets/Acme Corp/acme-ops-cover.pdf", "c1");
    writeRel(root, "packets/Acme Corp/002-cv.pdf", "cv2");
    writeRel(root, "packets/Acme Corp/acme-analyst-cover.pdf", "c2");

    const wsDb = openWorkspaceDatabase({ dataRoot: root, engineDir });
    try {
      syncApplications(wsDb.db, { dataRoot: root, engineDir, env: {} });
      const payload = await listDocuments({ db: wsDb.db, dataRoot: root });
      expect(payload.configured).toBe(true);
      expect(payload.mirrorExists).toBe(true);
      expect(payload.entries).toHaveLength(2);
      const row1 = payload.entries.find((e) => e.num === 1);
      const row2 = payload.entries.find((e) => e.num === 2);
      expect(row1?.files.map((f) => f.name)).toEqual(["001-cv.pdf", "acme-ops-cover.pdf"]);
      expect(row2?.files.map((f) => f.name)).toEqual(["002-cv.pdf", "acme-analyst-cover.pdf"]);
    } finally {
      wsDb.close();
    }
  });

  it("parses the engine 6-column pdf-index.tsv with output/ prefix and rejects drive segments", () => {
    const tsv = [
      "report\tpdf\thtml\tformat\tdate\tkind",
      "001\toutput/applications/northwind/cv.pdf\toutput/applications/northwind/cv.html\tletter\t2026-11-03\tcv",
      "001\toutput/northwind-cover.pdf\toutput/cover-payload-001.json\tletter\t2026-11-03\tcover",
      "002\toutput/foo/D:/evil.pdf\t-\tletter\t2026-11-03\tcv",
    ].join("\n");
    const idx = parseArtifactIndex(tsv);
    expect(idx.get("1")).toEqual({
      cv: "applications/northwind/cv.pdf",
      cover: "northwind-cover.pdf",
      payload: "cover-payload-001.json",
    });
    expect(idx.get("2")).toBeUndefined();
  });

  it("keys packets by stable row.id so duplicate tracker numbers never cross-contaminate", async () => {
    const root = makeTempDir("arsenal-doc-dupid-");
    const mirror = join(root, "packets");
    mkdirSync(mirror, { recursive: true });
    writeRel(root, "config/profile.yml", "packet_mirror:\n  dir: packets\n");
    writeRel(root, "reports/001-alpha-2026-11-03.md", "# Alpha");
    writeRel(root, "reports/002-beta-2026-11-04.md", "# Beta");

    const rows: TrackerRowForMirror[] = [
      {
        id: "1~aaa",
        num: 1,
        date: "2026-11-03",
        appliedDate: null,
        company: "Alpha Co",
        via: "Direct",
        role: "Engineer",
        url: "",
        statusRaw: "Applied",
        statusId: "applied",
        statusLabel: "Applied",
        reportNumbers: '["1"]',
        reportFile: "reports/001-alpha-2026-11-03.md",
        reportLink: null,
        reportTarget: null,
      },
      {
        id: "1~bbb",
        num: 1,
        date: "2026-11-04",
        appliedDate: null,
        company: "Beta Co",
        via: "Direct",
        role: "Analyst",
        url: "",
        statusRaw: "Assessment",
        statusId: "assessment",
        statusLabel: "Assessment",
        reportNumbers: '["2"]',
        reportFile: "reports/002-beta-2026-11-04.md",
        reportLink: null,
        reportTarget: null,
      },
    ];

    const res = await syncPackets({ dataRoot: root, tracker: rows });
    expect(res.ok).toBe(true);
    expect(existsSync(join(mirror, "Alpha Co", "001-alpha-2026-11-03.md"))).toBe(true);
    expect(existsSync(join(mirror, "Alpha Co", "002-beta-2026-11-04.md"))).toBe(false);
    // Assessment stays in main company folder (applied family), not staged
    expect(existsSync(join(mirror, "Beta Co", "002-beta-2026-11-04.md"))).toBe(true);
    expect(existsSync(join(mirror, "Not Yet Applied", "Beta Co"))).toBe(false);
  });

  it("does not oscillate shared interview-prep files across sibling Applied and Staged rows and protects conflicting user edits", async () => {
    const root = makeTempDir("arsenal-doc-sibling-");
    const mirror = join(root, "packets");
    mkdirSync(mirror, { recursive: true });
    writeRel(root, "config/profile.yml", "packet_mirror:\n  dir: packets\n");
    writeRel(root, "reports/010-acme-ops-2026-11-03.md", "# Report 10");
    writeRel(root, "reports/011-acme-ops-2026-11-04.md", "# Report 11");
    writeRel(root, "interview-prep/acme-ops.md", "# Shared Prep");

    const rows: TrackerRowForMirror[] = [
      {
        id: "10",
        num: 10,
        date: "2026-11-03",
        appliedDate: "2026-11-03",
        company: "Acme Corp",
        via: "Direct",
        role: "Ops Lead",
        url: "",
        statusRaw: "Applied",
        statusId: "applied",
        statusLabel: "Applied",
        reportNumbers: '["10"]',
        reportFile: "reports/010-acme-ops-2026-11-03.md",
        reportLink: null,
        reportTarget: null,
      },
      {
        id: "11",
        num: 11,
        date: "2026-11-04",
        appliedDate: null,
        company: "Acme Corp",
        via: "Direct",
        role: "Ops Lead II",
        url: "",
        statusRaw: "Evaluated",
        statusId: "evaluated",
        statusLabel: "Evaluated",
        reportNumbers: '["11"]',
        reportFile: "reports/011-acme-ops-2026-11-04.md",
        reportLink: null,
        reportTarget: null,
      },
    ];

    const first = await syncPackets({ dataRoot: root, tracker: rows });
    expect(first.ok).toBe(true);
    expect(existsSync(join(mirror, "Acme Corp", "interview-prep-acme-ops.md"))).toBe(true);
    expect(
      existsSync(join(mirror, "Not Yet Applied", "Acme Corp", "interview-prep-acme-ops.md")),
    ).toBe(true);

    // Second sync must be a complete no-op (zero oscillation)
    const second = await syncPackets({ dataRoot: root, tracker: rows });
    expect(second.actions).toEqual([]);
    expect(second.errors).toEqual([]);

    // Conflicting user edit at promotion target is preserved and reported
    writeRel(mirror, "Acme Corp/011-acme-ops-2026-11-04.md", "USER EDITED VERSION");
    const promoteConflict = await syncPackets({
      dataRoot: root,
      tracker: [
        rows[0]!,
        { ...rows[1]!, statusRaw: "Applied", statusId: "applied", statusLabel: "Applied" },
      ],
    });
    expect(promoteConflict.ok).toBe(false);
    expect(promoteConflict.errors.some((e) => e.includes("CONFLICT"))).toBe(true);
    expect(readFileSync(join(mirror, "Acme Corp", "011-acme-ops-2026-11-04.md"), "utf8")).toBe(
      "USER EDITED VERSION",
    );
  });

  it("rejects unknown packet_mirror YAML keys and generic folder name false matches", () => {
    const root = makeTempDir("arsenal-doc-strictcfg-");
    writeRel(root, "config/profile.yml", "packet_mirror:\n  dir: packets\n  unknown_key: true\n");
    expect(readMirrorConfig(root)).toBeNull();

    expect(resolveCompanyFolder(["Data", "Labs"], "Databricks")).toBe("Databricks");
    expect(resolveCompanyFolder(["Northwind"], "Northwind Labs")).toBe("Northwind");
    expect(sanitizeFolder("CON")).toBe("_CON");
    expect(sanitizeFolder("nul.io")).toBe("_nul.io");
    expect(sanitizeFolder("con.txt")).toBe("_con.txt");
    expect(isSafeSingleSegment(sanitizeFolder("CON"))).toBe(true);
    expect(isSafeSingleSegment(sanitizeFolder("nul.io"))).toBe(true);
    expect(isSafeSingleSegment(sanitizeFolder("con.txt"))).toBe(true);
    expect(
      reportNumOf({
        id: "99",
        num: 99,
        company: "Acme",
        via: "Direct",
        reportTarget: "https://example.com/reports/001-other-2026-11-03.md",
      }),
    ).toBeNull();
    const sameBaseSpec = packetFilesFor(
      {
        id: "1",
        num: 1,
        company: "Acme",
        role: "Ops",
        via: "Direct",
        reportNumbers: '["1"]',
        reportFile: "reports/001-acme-2026-11-03.md",
        reportLink: null,
        reportTarget: null,
      },
      {
        jds: ["001-acme-2026-11-03.md"],
        reports: ["001-acme-2026-11-03.md"],
      },
    );
    expect(sameBaseSpec?.files.map((f) => f.name)).toEqual([
      "jd-001-acme-2026-11-03.md",
      "001-acme-2026-11-03.md",
    ]);
    expect(sanitizeFolder("Not Yet Applied", "Not Yet Applied")).toBe("Not Yet Applied (Company)");
  });

  it("handles comment-prefixed TSV headers and headerless engine rows without dropping row 1", () => {
    const commentHeaderTsv = [
      "# Generated by engine",
      "# report\tpdf\thtml\tformat\tdate\tkind (cv|cover)",
      "001\toutput/cv-acme-ops.pdf\toutput/cv-acme-ops.html\tpdf\t2026-12-20\tcv",
      "001\toutput/acme-ops-cover.pdf\toutput/cover-payload-001.json\tpdf\t2026-12-20\tcover",
      "002\toutput/cv-beta-eng.pdf\toutput/cv-beta-eng.html\tpdf\t2026-12-21\tcv",
    ].join("\n");
    const parsedComment = parseArtifactIndex(commentHeaderTsv);
    expect(parsedComment.get("1")).toEqual({
      cv: "cv-acme-ops.pdf",
      cover: "acme-ops-cover.pdf",
      payload: "cover-payload-001.json",
    });
    expect(parsedComment.get("2")).toEqual({
      cv: "cv-beta-eng.pdf",
    });

    const headerlessTsv = [
      "001\toutput/cv-acme-ops.pdf\toutput/cv-acme-ops.html\tpdf\t2026-12-20\tcv",
      "002\toutput/cv-beta-eng.pdf\toutput/cv-beta-eng.html\tpdf\t2026-12-21\tcv",
    ].join("\n");
    const parsedHeaderless = parseArtifactIndex(headerlessTsv);
    expect(parsedHeaderless.get("1")).toEqual({ cv: "cv-acme-ops.pdf" });
    expect(parsedHeaderless.get("2")).toEqual({ cv: "cv-beta-eng.pdf" });
  });

  it("preserves user-edited staged files during promotion without overwriting from engine source", async () => {
    const root = makeTempDir("arsenal-doc-promote-edit-");
    const mirror = join(root, "packets");
    mkdirSync(mirror, { recursive: true });
    writeRel(root, "config/profile.yml", "packet_mirror:\n  dir: packets\n");
    writeRel(root, "output/cv-001-acme.pdf", "%PDF-1.4 original engine resume");
    writeRel(root, "reports/001-acme-2026-12-20.md", "# Report 1");

    const stagedRow: TrackerRowForMirror = {
      id: "1",
      num: 1,
      date: "2026-12-20",
      appliedDate: null,
      company: "Acme Corp",
      via: "Direct",
      role: "Ops Lead",
      url: "",
      statusRaw: "Evaluated",
      statusId: "evaluated",
      statusLabel: "Evaluated",
      reportNumbers: '["1"]',
      reportFile: "reports/001-acme-2026-12-20.md",
      reportLink: null,
      reportTarget: null,
    };

    const initial = await syncPackets({ dataRoot: root, tracker: [stagedRow] });
    expect(initial.ok).toBe(true);

    // User edits the staged resume directly in Not Yet Applied/Acme Corp
    const stagedCv = join(mirror, "Not Yet Applied", "Acme Corp", "cv-001-acme.pdf");
    writeFileSync(stagedCv, "%PDF-1.4 USER EDITED RESUME");

    const promoted = await syncPackets({
      dataRoot: root,
      tracker: [
        {
          ...stagedRow,
          appliedDate: "2026-12-22",
          statusRaw: "Applied",
          statusId: "applied",
          statusLabel: "Applied",
        },
      ],
    });
    expect(promoted.ok).toBe(true);
    expect(promoted.actions).toContain("promote -> Acme Corp/cv-001-acme.pdf");
    expect(promoted.actions.some((a) => a.startsWith("update -> Acme Corp/cv-001-acme.pdf"))).toBe(
      false,
    );
    expect(readFileSync(join(mirror, "Acme Corp", "cv-001-acme.pdf"), "utf8")).toBe(
      "%PDF-1.4 USER EDITED RESUME",
    );
    expect(existsSync(stagedCv)).toBe(false);

    // Subsequent syncs must continue to preserve the promoted user edit
    const nextSync = await syncPackets({
      dataRoot: root,
      tracker: [
        {
          ...stagedRow,
          appliedDate: "2026-12-22",
          statusRaw: "Applied",
          statusId: "applied",
          statusLabel: "Applied",
        },
      ],
    });
    expect(nextSync.ok).toBe(true);
    expect(nextSync.actions).toEqual([]);
    expect(readFileSync(join(mirror, "Acme Corp", "cv-001-acme.pdf"), "utf8")).toBe(
      "%PDF-1.4 USER EDITED RESUME",
    );

    // If the engine also changes the source while local edits exist, report CONFLICT and keep local edits
    writeRel(root, "output/cv-001-acme.pdf", "%PDF-1.4 regenerated engine resume");
    const conflictSync = await syncPackets({
      dataRoot: root,
      tracker: [
        {
          ...stagedRow,
          appliedDate: "2026-12-22",
          statusRaw: "Applied",
          statusId: "applied",
          statusLabel: "Applied",
        },
      ],
    });
    expect(conflictSync.ok).toBe(false);
    expect(conflictSync.errors.some((e) => e.includes("CONFLICT"))).toBe(true);
    expect(readFileSync(join(mirror, "Acme Corp", "cv-001-acme.pdf"), "utf8")).toBe(
      "%PDF-1.4 USER EDITED RESUME",
    );
  });

  it("rejects Markdown-wrapped HTTP(S) report links, caps sanitized folders at 120 chars, and classifies engine CV/cover PDFs", () => {
    expect(
      reportNumOf({
        id: "100",
        num: 100,
        company: "Acme",
        via: "Direct",
        reportLink: "[1](https://example.com/reports/001-acme-2026-12-20.md)",
      }),
    ).toBeNull();
    expect(
      reportNumOf({
        id: "101",
        num: 101,
        company: "Acme",
        via: "Direct",
        reportLink: "[2](http://example.com/reports/002-beta.md)",
      }),
    ).toBeNull();

    const longReserved = sanitizeFolder(`nul.${"a".repeat(130)}`);
    expect(longReserved.length).toBeLessThanOrEqual(120);
    expect(isSafeSingleSegment(longReserved)).toBe(true);

    const longStaging = "s".repeat(120);
    const colliding = sanitizeFolder(longStaging, longStaging);
    expect(colliding.length).toBeLessThanOrEqual(120);
    expect(colliding.toLowerCase()).not.toBe(longStaging.toLowerCase());
    expect(isSafeSingleSegment(colliding)).toBe(true);

    expect(classifyDocumentFile("001-cv-acme.pdf").kind).toBe("cv");
    expect(classifyDocumentFile("cv-jane-001-acme-2026-12-20.pdf").kind).toBe("cv");
    expect(classifyDocumentFile("001-acme-resume.pdf").kind).toBe("cv");
    expect(classifyDocumentFile("cover-acme.pdf").kind).toBe("cover");
    expect(classifyDocumentFile("001-cover-acme.pdf").kind).toBe("cover");
    expect(classifyDocumentFile("001-acme-cover-letter.pdf").kind).toBe("cover");
    expect(classifyDocumentFile("024-zep-cv-cover-dana-2026-11-07.pdf").kind).toBe("cv");
    expect(classifyDocumentFile("031-cover-genius-cv-dana-quinn-2026-11-09.pdf").kind).toBe("cv");
    expect(classifyDocumentFile("024-zep-cover-david-gitman-2026-11-07.pdf").kind).toBe("cover");
    expect(classifyDocumentFile("001-acme-jd.md").kind).toBe("jd");
  });

  function firstSyncRow(): TrackerRowForMirror {
    return {
      id: "1",
      num: 1,
      date: "2026-12-20",
      appliedDate: "2026-12-21",
      company: "Acme Corp",
      via: "Direct",
      role: "Ops Lead",
      url: "",
      statusRaw: "Applied",
      statusId: "applied",
      statusLabel: "Applied",
      reportNumbers: '["1"]',
      reportFile: "reports/001-acme-2026-12-20.md",
      reportLink: null,
      reportTarget: null,
    };
  }

  function readMirrorState(root: string): Record<string, string> {
    const p = join(root, ".packet-mirror-state.json");
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Record<string, string>) : {};
  }

  it("adopts a pre-existing untracked mirror file that already matches the source on first sync", async () => {
    const root = makeTempDir("arsenal-doc-first-match-");
    const mirror = join(root, "packets");
    mkdirSync(mirror, { recursive: true });
    writeRel(root, "config/profile.yml", "packet_mirror:\n  dir: packets\n");
    writeRel(root, "output/cv-001-acme.pdf", "%PDF-1.4 engine resume v1");
    writeRel(root, "reports/001-acme-2026-12-20.md", "# Report 1");
    // Mirror folder already holds an identical copy from before state tracking existed.
    const localCv = writeRel(mirror, "Acme Corp/cv-001-acme.pdf", "%PDF-1.4 engine resume v1");
    const row = firstSyncRow();

    const first = await syncPackets({ dataRoot: root, tracker: [row] });
    expect(first.ok).toBe(true);
    expect(first.errors).toEqual([]);
    expect(first.actions.some((a) => a.includes("cv-001-acme.pdf"))).toBe(false);
    expect(readFileSync(localCv, "utf8")).toBe("%PDF-1.4 engine resume v1");
    expect(readMirrorState(root)["Acme Corp/cv-001-acme.pdf"]).toMatch(/^[a-f0-9]{64}$/);

    // Later engine updates flow cleanly because the file is now tracked.
    writeRel(root, "output/cv-001-acme.pdf", "%PDF-1.4 engine resume v2");
    const second = await syncPackets({ dataRoot: root, tracker: [row] });
    expect(second.ok).toBe(true);
    expect(second.actions).toContain("update -> Acme Corp/cv-001-acme.pdf");
    expect(readFileSync(localCv, "utf8")).toBe("%PDF-1.4 engine resume v2");
  });

  it("keeps a pre-existing untracked mirror file that differs from the source and reports CONFLICT", async () => {
    const root = makeTempDir("arsenal-doc-first-differ-");
    const mirror = join(root, "packets");
    mkdirSync(mirror, { recursive: true });
    writeRel(root, "config/profile.yml", "packet_mirror:\n  dir: packets\n");
    writeRel(root, "output/cv-001-acme.pdf", "%PDF-1.4 engine resume");
    writeRel(root, "reports/001-acme-2026-12-20.md", "# Report 1");
    // Hand-edited or older copy already in the mirror folder, with no saved hash.
    const localCv = writeRel(
      mirror,
      "Acme Corp/cv-001-acme.pdf",
      "%PDF-1.4 USER EDITED BEFORE TRACKING",
    );
    const row = firstSyncRow();

    const first = await syncPackets({ dataRoot: root, tracker: [row] });
    expect(first.ok).toBe(false);
    expect(
      first.errors.some((e) => e.startsWith("CONFLICT") && e.includes("Acme Corp/cv-001-acme.pdf")),
    ).toBe(true);
    expect(readFileSync(localCv, "utf8")).toBe("%PDF-1.4 USER EDITED BEFORE TRACKING");
    expect(readMirrorState(root)["Acme Corp/cv-001-acme.pdf"]).toBeUndefined();

    // Repeated syncs keep protecting the local file instead of overwriting it later.
    const again = await syncPackets({ dataRoot: root, tracker: [row] });
    expect(again.ok).toBe(false);
    expect(again.errors.some((e) => e.includes("CONFLICT"))).toBe(true);
    expect(readFileSync(localCv, "utf8")).toBe("%PDF-1.4 USER EDITED BEFORE TRACKING");

    // Once the user resolves it by matching the source, the file is adopted.
    writeFileSync(localCv, "%PDF-1.4 engine resume");
    const resolved = await syncPackets({ dataRoot: root, tracker: [row] });
    expect(resolved.ok).toBe(true);
    expect(readMirrorState(root)["Acme Corp/cv-001-acme.pdf"]).toMatch(/^[a-f0-9]{64}$/);
  });
});
