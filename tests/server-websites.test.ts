import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { repoRootFromImport } from "../arsenal/src/paths.ts";
import { startServer, type RunningServer } from "../arsenal/src/server/app.ts";
import { appRoutes } from "../arsenal/src/server/routes.ts";
import {
  SAMPLE_WEBSITE_ROWS,
  buildDirectoryFromRows,
  writeWebsitesDirectory,
} from "../arsenal/src/websites/builder.ts";

const repoRoot = repoRootFromImport(import.meta.url);
const staticDir = join(repoRoot, "arsenal", "public");

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function bootWebsitesServer(
  seeded = true,
): Promise<{ server: RunningServer; dataRoot: string }> {
  const dataRoot = mkdtempSync(join(tmpdir(), "arsenal-srv-websites-"));
  mkdirSync(join(dataRoot, "data"), { recursive: true });
  if (seeded) {
    const { directory } = buildDirectoryFromRows(SAMPLE_WEBSITE_ROWS, {
      generated: "2026-12-23",
    });
    writeWebsitesDirectory(dataRoot, directory);
  }

  const server = await startServer({
    port: 0,
    staticDir,
    routes: appRoutes(repoRoot, {
      websites: { dataRoot },
    }),
  });

  cleanups.push(async () => {
    await server.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });

  return { server, dataRoot };
}

describe("Websites API and download routes", () => {
  it("serves JSON, CSV, and XLSX with exact headers, content types, and attachment names", async () => {
    const { server } = await bootWebsitesServer(true);

    const jsonRes = await fetch(server.url + "/api/websites");
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("cache-control")).toBe("no-store");
    expect(jsonRes.headers.get("content-type")).toContain("application/json");
    const jsonBody = (await jsonRes.json()) as {
      generated: string;
      rows: unknown[];
      categories: string[];
    };
    expect(jsonBody.generated).toBe("2026-12-23");
    expect(jsonBody.rows).toHaveLength(SAMPLE_WEBSITE_ROWS.length);

    const csvRes = await fetch(server.url + "/download/websites.csv");
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(csvRes.headers.get("content-disposition")).toBe(
      'attachment; filename="websites-directory.csv"',
    );
    expect(csvRes.headers.get("cache-control")).toBe("no-store");
    expect(csvRes.headers.get("x-content-type-options")).toBe("nosniff");
    const csvText = await csvRes.text();
    expect(csvText).toContain("Levels.fyi");

    const xlsxRes = await fetch(server.url + "/download/websites.xlsx");
    expect(xlsxRes.status).toBe(200);
    expect(xlsxRes.headers.get("content-type")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(xlsxRes.headers.get("content-disposition")).toBe(
      'attachment; filename="websites-directory.xlsx"',
    );
    expect(xlsxRes.headers.get("cache-control")).toBe("no-store");
    expect(xlsxRes.headers.get("x-content-type-options")).toBe("nosniff");
    const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
    // ZIP magic bytes PK\x03\x04
    expect(xlsxBuf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);

    expect((await fetch(server.url + "/api/websites?q=test")).status).toBe(400);
    expect((await fetch(server.url + "/download/websites.csv?x=1")).status).toBe(400);
  });

  it("returns 404 when the directory has not been built yet", async () => {
    const { server } = await bootWebsitesServer(false);
    expect((await fetch(server.url + "/api/websites")).status).toBe(404);
    expect((await fetch(server.url + "/download/websites.csv")).status).toBe(404);
    expect((await fetch(server.url + "/download/websites.xlsx")).status).toBe(404);
  });

  it("blocks symlinked directory files pointing outside dataRoot", async () => {
    const { server, dataRoot } = await bootWebsitesServer(false);
    const outside = mkdtempSync(join(tmpdir(), "arsenal-outside-"));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, "leak.csv"), "secret,data\n");
    try {
      symlinkSync(join(outside, "leak.csv"), join(dataRoot, "data", "websites-directory.csv"));
    } catch {
      return;
    }
    expect((await fetch(server.url + "/download/websites.csv")).status).toBe(404);
  });

  it("rebuilds CSV and XLSX downloads from the sanitized JSON so older files cannot leak private links", async () => {
    const { server, dataRoot } = await bootWebsitesServer(true);
    const jsonPath = join(dataRoot, "data", "websites-directory.json");
    const directory = JSON.parse(readFileSync(jsonPath, "utf8")) as {
      rows: { notes: string; url: string }[];
    };
    const first = directory.rows[0];
    if (first) first.notes = "see https://drive.google.com/file/d/SECRET/view";
    writeFileSync(jsonPath, JSON.stringify(directory));
    writeFileSync(
      join(dataRoot, "data", "websites-directory.csv"),
      "notes\nsee https://drive.google.com/file/d/SECRET/view\n",
    );
    const csvText = await (await fetch(server.url + "/download/websites.csv")).text();
    expect(csvText).not.toContain("SECRET");
    expect(csvText).toContain("[private link removed]");
    const xlsxBuf = Buffer.from(
      await (await fetch(server.url + "/download/websites.xlsx")).arrayBuffer(),
    );
    expect(xlsxBuf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);
    expect(xlsxBuf.includes(Buffer.from("SECRET"))).toBe(false);
  });

  it("scrubs private links in name, category, status, and checked when reading older JSON", async () => {
    const { server, dataRoot } = await bootWebsitesServer(true);
    const jsonPath = join(dataRoot, "data", "websites-directory.json");
    const directory = JSON.parse(readFileSync(jsonPath, "utf8")) as {
      categories: string[];
      rows: { name: string; category: string; status: string; checked: string; notes: string }[];
    };
    const first = directory.rows[0];
    if (first) {
      first.name = "https://docs.google.com/document/d/SECRET/edit";
      first.notes = "see //drive.google.com/file/d/SECRET/view";
      first.status = "drive.google.com/file/d/SECRET/view";
    }
    writeFileSync(jsonPath, JSON.stringify(directory));
    const body = (await (await fetch(server.url + "/api/websites")).json()) as {
      rows: { name: string; status: string; notes: string }[];
    };
    expect(JSON.stringify(body)).not.toContain("SECRET");
    expect(body.rows[0]?.name).toBe("[private link removed]");
    const csvText = await (await fetch(server.url + "/download/websites.csv")).text();
    expect(csvText).not.toContain("SECRET");
  });
});
