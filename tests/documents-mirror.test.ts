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
      { num: 1, company: "Acme", via: "Direct", reportNumbers: "42" },
      { num: 2, company: "Acme", via: "Direct", reportNumbers: "43" },
    ];
    const resolved = resolveArtifacts(rows, {
      index,
      outputFiles: ["acme-ops-cover.pdf", "acme-analyst-cover.pdf"],
      exists: () => true,
    });
    expect(resolved[1]).toEqual({
      cv: "applications/acme-ops/cv.pdf",
      cover: "acme-ops-cover.pdf",
      payload: "applications/acme-ops/payload.json",
    });
    expect(resolved[2]).toEqual({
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
        artifacts: resolved[1],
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
});
