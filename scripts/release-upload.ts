import { readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { CHECKSUM_FILE, sha256, validateTag } from "./release-assets.ts";

const releaseSchema = z.object({
  id: z.number().int().positive(),
  tag_name: z.string(),
  draft: z.boolean(),
});
const assetSchema = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  state: z.string(),
});
const commitSchema = z.object({ sha: z.string() });

export interface UploadOptions {
  readonly repository: string;
  readonly tag: string;
  readonly commit: string;
  readonly dir: string;
  readonly token: string;
  readonly fetchFn?: typeof fetch;
}

const API = "https://api.github.com";

export async function uploadReleaseAssets(options: UploadOptions): Promise<string[]> {
  const { repository, tag, commit, token } = options;
  validateTag(tag);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("Invalid GitHub repository name.");
  }
  if (!token) throw new Error("GITHUB_TOKEN is required to upload release assets.");
  const fetchFn = options.fetchFn ?? fetch;
  const repoUrl = `${API}/repos/${repository}`;

  const request = async (
    url: string,
    init: { method?: string; body?: Uint8Array; contentType?: string; accept?: string } = {},
  ): Promise<Response> => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: init.accept ?? "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "career-arsenal-release-assets",
    };
    if (init.contentType) headers["Content-Type"] = init.contentType;
    const response = await fetchFn(url, {
      method: init.method ?? "GET",
      headers,
      ...(init.body ? { body: Buffer.from(init.body) } : {}),
    });
    if (!response.ok) {
      throw new Error(
        `GitHub request failed: ${init.method ?? "GET"} ${new URL(url).pathname} (HTTP ${response.status}).`,
      );
    }
    return response;
  };

  const dir = resolve(options.dir);
  const names = [`career-arsenal-${tag}.tar.gz`, `career-arsenal-${tag}.zip`, CHECKSUM_FILE];
  const files = names.map((name) => {
    const path = join(dir, name);
    return { name: basename(path), data: readFileSync(path) };
  });
  const expectedSums = files
    .slice(0, 2)
    .map((file) => `${sha256(file.data)}  ${file.name}\n`)
    .join("");
  if (files[2]?.data.toString("utf8") !== expectedSums) {
    throw new Error("Local release archives do not match SHA256SUMS.");
  }

  const release = releaseSchema.parse(
    await (await request(`${repoUrl}/releases/tags/${encodeURIComponent(tag)}`)).json(),
  );
  if (release.draft || release.tag_name !== tag) {
    throw new Error(`No published release found for tag ${tag}.`);
  }
  const remote = commitSchema.parse(
    await (await request(`${repoUrl}/commits/${encodeURIComponent(`refs/tags/${tag}`)}`)).json(),
  );
  if (remote.sha !== commit) {
    throw new Error(`Tag ${tag} changed while the release assets were being built.`);
  }

  const existing: z.infer<typeof assetSchema>[] = [];
  for (let page = 1; ; page++) {
    const batch = z
      .array(assetSchema)
      .parse(
        await (
          await request(`${repoUrl}/releases/${release.id}/assets?per_page=100&page=${page}`)
        ).json(),
      );
    existing.push(...batch);
    if (batch.length < 100) break;
  }

  for (const asset of existing) {
    if (/^(SHA256SUMS(\.txt)?|checksums\.txt)$/i.test(asset.name) && asset.name !== CHECKSUM_FILE) {
      throw new Error(
        `Release ${tag} already has a different checksum file (${asset.name}). Remove it manually before retrying.`,
      );
    }
  }

  // Check everything before uploading. Published assets are never overwritten.
  const pending = [];
  for (const file of files) {
    const match = existing.find((asset) => asset.name === file.name);
    if (!match) {
      pending.push(file);
      continue;
    }
    if (match.state !== "uploaded") {
      throw new Error(
        `Release asset ${file.name} is in state "${match.state}". Remove it manually and retry.`,
      );
    }
    const response = await request(`${repoUrl}/releases/assets/${match.id}`, {
      accept: "application/octet-stream",
    });
    const data = Buffer.from(await response.arrayBuffer());
    if (sha256(data) !== sha256(file.data)) {
      throw new Error(
        `Release ${tag} already has a different ${file.name}. Nothing was uploaded; published assets are not overwritten.`,
      );
    }
  }

  for (const file of pending) {
    const contentType = file.name.endsWith(".tar.gz")
      ? "application/gzip"
      : file.name.endsWith(".zip")
        ? "application/zip"
        : "text/plain";
    await request(
      `https://uploads.github.com/repos/${repository}/releases/${release.id}/assets?name=${encodeURIComponent(file.name)}`,
      { method: "POST", body: file.data, contentType },
    );
  }
  return pending.map((file) => file.name);
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    const { values } = parseArgs({
      strict: true,
      options: {
        tag: { type: "string" },
        commit: { type: "string" },
        dir: { type: "string" },
      },
    });
    if (!values.tag || !values.commit || !values.dir) {
      throw new Error(
        "Usage: node scripts/release-upload.ts --tag <vX.Y.Z> --commit <sha> --dir <directory>",
      );
    }
    const uploaded = await uploadReleaseAssets({
      repository: process.env["GITHUB_REPOSITORY"] ?? "",
      token: process.env["GITHUB_TOKEN"] ?? "",
      tag: values.tag,
      commit: values.commit,
      dir: values.dir,
    });
    console.log(
      uploaded.length > 0
        ? `Uploaded: ${uploaded.join(", ")}`
        : "All release assets are already present and identical.",
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
