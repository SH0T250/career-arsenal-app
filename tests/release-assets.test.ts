import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildCurrentCommitAssets,
  buildReleaseAssets,
  sha256,
  validateTag,
} from "../scripts/release-assets.ts";
import { uploadReleaseAssets } from "../scripts/release-upload.ts";

let temp: string;
let repo: string;
let first: string;

function git(...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-C",
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function zipNames(data: Buffer): string[] {
  const names: string[] = [];
  for (let i = 0; i + 46 <= data.length; i++) {
    if (data.readUInt32LE(i) !== 0x02014b50) continue;
    const nameLength = data.readUInt16LE(i + 28);
    const extraLength = data.readUInt16LE(i + 30);
    const commentLength = data.readUInt16LE(i + 32);
    names.push(data.subarray(i + 46, i + 46 + nameLength).toString("utf8"));
    i += 45 + nameLength + extraLength + commentLength;
  }
  return names;
}

function tarNames(data: Buffer): string[] {
  const tar = gunzipSync(data);
  const names: string[] = [];
  for (let i = 0; i + 512 <= tar.length;) {
    const header = tar.subarray(i, i + 512);
    if (header.every((b) => b === 0)) break;
    const text = (start: number, end: number) =>
      header.subarray(start, end).toString("utf8").replace(/\0.*$/s, "");
    const name = text(0, 100);
    const prefix = text(345, 500);
    const size = parseInt(text(124, 136).trim() || "0", 8);
    const type = String.fromCharCode(header[156] ?? 0);
    if (type !== "g" && type !== "x") names.push(prefix ? `${prefix}/${name}` : name);
    i += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "release-assets-test-"));
  repo = join(temp, "repo");
  execFileSync("git", ["init", "--quiet", repo]);
  writeFileSync(join(repo, "README.md"), "first version\n");
  writeFileSync(join(repo, "package.json"), '{"name":"example"}\n');
  git("add", ".");
  git("commit", "--quiet", "-m", "first");
  first = git("rev-parse", "HEAD");
  git("tag", "v1.0.0");
  git("tag", "-a", "v1.0.0-annotated", "-m", "annotated");
  writeFileSync(join(repo, "README.md"), "second version\n");
  git("commit", "--quiet", "-am", "second");
});

afterEach(() => {
  rmSync(temp, { recursive: true, force: true });
});

describe("release archives", () => {
  it("builds archives from the requested tag under one top-level folder", () => {
    writeFileSync(join(repo, "untracked.txt"), "not part of the release\n");
    const out = join(temp, "out");
    const result = buildReleaseAssets(repo, "v1.0.0", out);
    expect(result.commit).toBe(first);
    expect(readdirSync(out).sort()).toEqual([
      "SHA256SUMS",
      "career-arsenal-v1.0.0.tar.gz",
      "career-arsenal-v1.0.0.zip",
    ]);
    const tarNamesList = tarNames(readFileSync(result.tarGz));
    const zipNamesList = zipNames(readFileSync(result.zip));
    for (const names of [tarNamesList, zipNamesList]) {
      expect(names).toContain("career-arsenal-v1.0.0/README.md");
      expect(names).toContain("career-arsenal-v1.0.0/package.json");
      expect(names.every((name) => name.startsWith("career-arsenal-v1.0.0/"))).toBe(true);
      expect(names.join("\n")).not.toContain("untracked.txt");
    }
    const tar = gunzipSync(readFileSync(result.tarGz)).toString("utf8");
    expect(tar).toContain("first version");
    expect(tar).not.toContain("second version");
  });

  it("writes a checksum file in sha256sum format", () => {
    const result = buildReleaseAssets(repo, "v1.0.0", join(temp, "out"));
    const sums = readFileSync(result.checksums, "utf8");
    expect(sums).toBe(
      `${sha256(readFileSync(result.tarGz))}  career-arsenal-v1.0.0.tar.gz\n` +
        `${sha256(readFileSync(result.zip))}  career-arsenal-v1.0.0.zip\n`,
    );
    expect(sums).not.toContain("\r");
  });

  it("produces identical archives on repeated builds and for equivalent annotated tags", () => {
    const a = buildReleaseAssets(repo, "v1.0.0", join(temp, "a"));
    git("config", "core.autocrlf", "true");
    git("config", "tar.umask", "0077");
    const b = buildReleaseAssets(repo, "v1.0.0", join(temp, "b"));
    expect(readFileSync(a.tarGz).equals(readFileSync(b.tarGz))).toBe(true);
    expect(readFileSync(a.zip).equals(readFileSync(b.zip))).toBe(true);
    const annotated = buildReleaseAssets(repo, "v1.0.0-annotated", join(temp, "c"));
    expect(annotated.commit).toBe(first);
  });

  it("produces the same archives in different time zones", () => {
    const script = resolve(import.meta.dirname, "..", "scripts", "release-assets.ts");
    const sums = ["UTC0", "EST5EDT", "JST-9"].map((tz, index) => {
      const out = join(temp, "tz-" + String(index));
      execFileSync(process.execPath, [script, "--tag", "v1.0.0", "--out", out, "--repo", repo], {
        env: { ...process.env, TZ: tz },
        stdio: "pipe",
      });
      return readFileSync(join(out, "SHA256SUMS"), "utf8");
    });
    expect(new Set(sums).size).toBe(1);
  }, 30_000);

  it("rejects invalid tags, missing tags, branches, and non-empty output directories", () => {
    for (const tag of [
      "",
      "main",
      "../v1.0.0",
      "--help",
      "v1.0.0/../../x",
      "v1.0.0\n",
      "v1..0.0",
    ]) {
      expect(() => validateTag(tag)).toThrow();
    }
    expect(() => buildReleaseAssets(repo, "v9.9.9", join(temp, "missing"))).toThrow(/not found/);
    git("branch", "v2.0.0");
    expect(() => buildReleaseAssets(repo, "v2.0.0", join(temp, "branch"))).toThrow(/not found/);
    const out = join(temp, "out");
    buildReleaseAssets(repo, "v1.0.0", out);
    expect(() => buildReleaseAssets(repo, "v1.0.0", out)).toThrow(/not empty/);
  });

  it("builds the current commit for CI without creating repository tags", () => {
    const before = git("tag", "--list");
    const current = buildCurrentCommitAssets(repo, join(temp, "current"));
    expect(current.commit).toBe(git("rev-parse", "HEAD"));
    expect(git("tag", "--list")).toBe(before);
  });

  it("runs as a command-line script", () => {
    const out = join(temp, "cli");
    const script = resolve(import.meta.dirname, "..", "scripts", "release-assets.ts");
    const output = execFileSync(
      process.execPath,
      [script, "--tag", "v1.0.0", "--out", out, "--repo", repo],
      { encoding: "utf8" },
    );
    expect(output).toContain("career-arsenal-v1.0.0.zip");
    expect(() =>
      execFileSync(
        process.execPath,
        [script, "--tag", "bad", "--out", join(temp, "bad"), "--repo", repo],
        {
          stdio: "pipe",
        },
      ),
    ).toThrow();
  });
});

describe("release upload", () => {
  function fakeGitHub(options: { draft?: boolean; commit?: string } = {}) {
    const assets = new Map<number, { name: string; data: Buffer }>();
    const uploads: string[] = [];
    let nextId = 1;
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    const fetchFn: typeof fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const method = init?.method ?? "GET";
      if (method === "POST") {
        const name = url.searchParams.get("name") ?? "";
        const body = init?.body;
        if (!Buffer.isBuffer(body)) throw new Error("Expected a Buffer upload.");
        assets.set(nextId++, { name, data: Buffer.from(body) });
        uploads.push(name);
        return json({}, 201);
      }
      if (url.pathname.includes("/releases/tags/")) {
        return json({ id: 42, tag_name: "v1.0.0", draft: options.draft ?? false });
      }
      if (url.pathname.includes("/commits/")) return json({ sha: options.commit ?? first });
      if (url.pathname.endsWith("/releases/42/assets")) {
        return json(
          [...assets].map(([id, asset]) => ({ id, name: asset.name, state: "uploaded" })),
        );
      }
      const match = /\/releases\/assets\/(\d+)$/.exec(url.pathname);
      if (match) {
        const asset = assets.get(Number(match[1]));
        if (asset) return new Response(new Uint8Array(asset.data));
      }
      return json({ message: "Not Found" }, 404);
    };
    return {
      assets,
      uploads,
      fetchFn,
      add: (name: string, data: Buffer) => {
        assets.set(nextId++, { name, data });
      },
    };
  }

  function setup(github = fakeGitHub()) {
    const dir = join(temp, "out");
    const built = buildReleaseAssets(repo, "v1.0.0", dir);
    return {
      github,
      built,
      options: {
        repository: "example/career-arsenal",
        tag: "v1.0.0",
        commit: built.commit,
        dir,
        token: "test-token",
        fetchFn: github.fetchFn,
      },
    };
  }

  it("uploads both archives and then the checksums, and skips identical files on rerun", async () => {
    const { github, options } = setup();
    const expected = ["career-arsenal-v1.0.0.tar.gz", "career-arsenal-v1.0.0.zip", "SHA256SUMS"];
    expect(await uploadReleaseAssets(options)).toEqual(expected);
    expect(await uploadReleaseAssets(options)).toEqual([]);
    expect(github.uploads).toEqual(expected);
  });

  it("completes a partial upload without replacing existing files", async () => {
    const { github, options, built } = setup();
    github.add("career-arsenal-v1.0.0.tar.gz", readFileSync(built.tarGz));
    expect(await uploadReleaseAssets(options)).toEqual(["career-arsenal-v1.0.0.zip", "SHA256SUMS"]);
  });

  it("refuses to overwrite different existing assets", async () => {
    const { github, options } = setup();
    github.add("SHA256SUMS", Buffer.from("different"));
    await expect(uploadReleaseAssets(options)).rejects.toThrow(/not overwritten/);
    expect(github.uploads).toEqual([]);
  });

  it("refuses conflicting checksum files, drafts, moved tags, and modified archives", async () => {
    const conflict = setup();
    conflict.github.add("checksums.txt", Buffer.from("x"));
    await expect(uploadReleaseAssets(conflict.options)).rejects.toThrow(/different checksum/);

    const draft = fakeGitHub({ draft: true });
    await expect(
      uploadReleaseAssets({ ...conflict.options, fetchFn: draft.fetchFn }),
    ).rejects.toThrow(/No published release/);

    const moved = fakeGitHub({ commit: "0".repeat(40) });
    await expect(
      uploadReleaseAssets({ ...conflict.options, fetchFn: moved.fetchFn }),
    ).rejects.toThrow(/changed/);

    writeFileSync(conflict.built.zip, "changed");
    const clean = fakeGitHub();
    await expect(
      uploadReleaseAssets({ ...conflict.options, fetchFn: clean.fetchFn }),
    ).rejects.toThrow(/do not match/);
    expect(clean.uploads).toEqual([]);
  });
});
