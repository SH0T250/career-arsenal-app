import { z } from "zod";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, posix, win32 } from "node:path";
import { actionQueueCreateSchema } from "./action-queue/schema.ts";
import { createActionQueueItem } from "./action-queue/store.ts";
import { applyAnswerAction } from "./answers/bank.ts";
import { syncApplications } from "./applications/sync.ts";
import { databasePath } from "./db/database.ts";
import { loadTrackerRowsFromDb, syncPackets } from "./documents/mirror.ts";
import { openWorkspaceDatabase } from "./db/workspace.ts";
import { interviewCreateSchema } from "./interviews/schema.ts";
import { addCalendarDays, createInterview, formatLocalDate } from "./interviews/store.ts";
import { studyBlockCreateSchema } from "./interviews/study-schema.ts";
import { createStudyBlock } from "./interviews/study-store.ts";
import { leadCreateSchema } from "./leads/schema.ts";
import { createLead } from "./leads/store.ts";
import { learnPostActionSchema } from "./learn/schema.ts";
import { applyLearnAction } from "./learn/store.ts";
import { mailItemCreateSchema, mailMetaUpdateSchema } from "./mail/schema.ts";
import { createMailItem, updateMailMeta } from "./mail/store.ts";
import { createPrepStore } from "./prep/store.ts";
import { readyPacketCreateSchema } from "./ready/schema.ts";
import { createReadyPacket } from "./ready/store.ts";
import { scanRunsHeaderFromSource } from "./seed-demo.ts";
import { envSchema, resolveDataRoot } from "./server/config.ts";
import {
  SAMPLE_WEBSITE_ROWS,
  buildDirectoryFromRows,
  writeWebsitesDirectory,
} from "./websites/builder.ts";

/**
 * Demo mode: builds a fresh, throwaway workspace full of fictional sample data
 * in the OS temp folder, and refuses to touch the user's real workspace.
 */

/** Prefix of every demo workspace folder inside the OS temp folder. */
export const DEMO_TEMP_PREFIX = "career-arsenal-demo-";

/** Marker file written into a demo workspace. The server shows the Demo Mode chip only when it exists. */
export const DEMO_WORKSPACE_MARKER = ".career-arsenal-demo";

/** Environment flag the demo launcher sets for the server it starts. */
export const DEMO_ENV_FLAG = "CAREER_ARSENAL_DEMO";

/** Environment variables that could point the server at a real workspace. The demo launcher removes them. */
export const WORKSPACE_ENV_KEYS = [
  "CAREER_OPS_ROOT",
  "CAREER_OPS_DATA_DIR",
  "CAREER_OPS_TRACKER",
  "CAREER_OPS_TRACKER_LOCK",
] as const;

export class DemoSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DemoSafetyError";
  }
}

function fold(path: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path;
}

/** Real path when it exists, otherwise the real path of the nearest existing parent plus the rest. */
export function realish(path: string): string {
  let current = resolve(path);
  const tail: string[] = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      const real = realpathSync.native(current);
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      tail.push(current.slice(parent.length + 1));
      current = parent;
    }
  }
  return resolve(path);
}

export function pathIsSameOrInside(
  child: string,
  parent: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const paths = platform === "win32" ? win32 : posix;
  const rel = paths.relative(parent, child);
  if (rel === "") return true;
  // On Windows, two different drives have an absolute relative path. Neither contains the other.
  return !paths.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + paths.sep);
}

function sameOrInside(child: string, parent: string): boolean {
  return pathIsSameOrInside(fold(child), fold(parent));
}

function overlaps(a: string, b: string): boolean {
  return sameOrInside(a, b) || sameOrInside(b, a);
}

export interface RealWorkspaceLocations {
  /** The data root the normal server would use with this environment. */
  dataRoot: string;
  /** The SQLite file that belongs to that data root. */
  databaseFile: string;
  /** Other folders demo mode must never write into. */
  protectedDirs: string[];
}

/**
 * Works out where the user's real workspace and database live, using the same
 * rules as the normal server: CAREER_OPS_ROOT, CAREER_OPS_DATA_DIR, the marker
 * file in engine/, then engine/ itself.
 */
export function findRealWorkspace(
  env: NodeJS.ProcessEnv,
  repoRoot: string,
): RealWorkspaceLocations {
  const engineDir = resolve(repoRoot, "engine");
  // Only the workspace pointers matter here. An invalid PORT must not hide the real root.
  const roots = {
    PORT: 7777,
    ...envSchema.pick({ CAREER_OPS_ROOT: true, CAREER_OPS_DATA_DIR: true }).parse(env),
  };
  const dataRoot = resolveDataRoot(roots, engineDir, env);
  let databaseFile: string;
  try {
    databaseFile = databasePath({ dataRoot, engineDir });
  } catch {
    databaseFile = resolve(dataRoot, ".arsenal", "arsenal.db");
  }
  const protectedDirs = [resolve(repoRoot), engineDir, join(homedir(), ".arsenal-locks")];
  const tracker = env.CAREER_OPS_TRACKER?.trim();
  if (tracker) protectedDirs.push(dirname(resolve(engineDir, tracker)));
  return { dataRoot, databaseFile, protectedDirs };
}

/**
 * Hard guard. Throws DemoSafetyError unless the candidate is a folder demo mode
 * created (its name starts with the demo prefix, directly inside the OS temp
 * folder) and it does not overlap the real workspace, its database folder, the
 * repository, or engine/. Links are resolved first, so a symlinked temp folder
 * cannot point back at real data.
 */
export function assertDemoWorkspaceSafe(
  candidate: string,
  real: RealWorkspaceLocations,
  tempBase: string = tmpdir(),
): void {
  const target = realish(candidate);
  const base = realish(tempBase);
  const parent = dirname(target);
  if (fold(parent) !== fold(base)) {
    throw new DemoSafetyError("Demo mode only writes inside the operating system temp folder.");
  }
  const name = target.slice(parent.length + 1);
  if (!name.startsWith(DEMO_TEMP_PREFIX)) {
    throw new DemoSafetyError("Demo mode only writes into a folder it created for the demo.");
  }
  try {
    if (lstatSync(resolve(candidate)).isSymbolicLink()) {
      throw new DemoSafetyError("Demo mode refuses to use a linked folder.");
    }
  } catch (error) {
    if (error instanceof DemoSafetyError) throw error;
  }
  const blocked = [
    realish(real.dataRoot),
    dirname(realish(real.databaseFile)),
    ...real.protectedDirs.map((dir) => realish(dir)),
  ];
  for (const dir of blocked) {
    if (overlaps(target, dir)) {
      throw new DemoSafetyError(
        "Demo mode stopped because its temporary folder overlaps your real workspace. Nothing was changed.",
      );
    }
  }
}

/**
 * Checks a data root is a demo workspace the launcher created: directly inside
 * the OS temp folder, named with the demo prefix, not a link, and carrying the
 * demo marker as a regular file.
 */
export function isDemoWorkspaceRoot(dataRoot: string, tempBase: string = tmpdir()): boolean {
  try {
    if (!lstatSync(join(dataRoot, DEMO_WORKSPACE_MARKER)).isFile()) return false;
    if (lstatSync(resolve(dataRoot)).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const target = realish(dataRoot);
  const parent = dirname(target);
  if (fold(parent) !== fold(realish(tempBase))) return false;
  return target.slice(parent.length + 1).startsWith(DEMO_TEMP_PREFIX);
}

/** True when the server should run as the demo: the flag is set and the data root is a marked demo folder. */
export function isDemoWorkspace(env: NodeJS.ProcessEnv, dataRoot: string): boolean {
  if (env[DEMO_ENV_FLAG]?.trim() !== "1") return false;
  return isDemoWorkspaceRoot(dataRoot);
}

/** The browser profile belongs to exactly one demo run and has a name derived from its workspace. */
export function demoBrowserProfile(demoRoot: string): string {
  const dir = resolve(demoRoot);
  return join(dirname(dir), basename(dir) + ".browser");
}

export const DEMO_BROWSER_MARKER = "demo browser profile\n";
/** Records the demo server process so the cleanup helper can start before the server does. */
export const DEMO_SERVER_FILE = ".career-arsenal-demo-server";

export function removeDemoBrowserProfile(demoRoot: string): boolean {
  const profile = demoBrowserProfile(demoRoot);
  try {
    if (!existsSync(profile)) return !linkExists(profile);
    if (readFileSync(join(profile, DEMO_WORKSPACE_MARKER), "utf8") !== DEMO_BROWSER_MARKER)
      return false;
  } catch {
    return false;
  }
  return removeDemoWorkspace(profile);
}

function linkExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Deletes a demo workspace, but only when it is a marked demo folder in the temp
 * folder. Used by the launcher on exit and by the demo server when its launcher
 * goes away. Returns true when the folder is gone.
 */
export function removeDemoWorkspace(dataRoot: string): boolean {
  if (!isDemoWorkspaceRoot(dataRoot)) return !existsSync(dataRoot);
  const identity = lstatSync(dataRoot);
  const unchanged = (): boolean => {
    if (!isDemoWorkspaceRoot(dataRoot)) return false;
    const current = lstatSync(dataRoot);
    return current.dev === identity.dev && current.ino === identity.ino;
  };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      if (!unchanged()) break;
      // Keep the ownership marker until every other entry is gone, so a locked
      // browser file on Windows does not prevent a later cleanup attempt.
      const children = readdirSync(dataRoot).filter((name) => name !== DEMO_WORKSPACE_MARKER);
      let remaining = false;
      for (const name of children) {
        try {
          if (!unchanged()) {
            remaining = true;
            break;
          }
          rmSync(join(dataRoot, name), {
            recursive: true,
            force: true,
            maxRetries: 2,
            retryDelay: 100,
          });
        } catch {
          remaining = true;
        }
      }
      if (remaining) continue;
      if (!unchanged()) break;
      const markerPath = join(dataRoot, DEMO_WORKSPACE_MARKER);
      const marker = readFileSync(markerPath);
      unlinkSync(markerPath);
      try {
        rmdirSync(dataRoot);
      } catch (error) {
        // Restore ownership only in the same directory so cleanup can retry.
        try {
          const current = lstatSync(dataRoot);
          if (
            current.isDirectory() &&
            !current.isSymbolicLink() &&
            current.dev === identity.dev &&
            current.ino === identity.ino
          ) {
            writeFileSync(markerPath, marker, { flag: "wx" });
          }
        } catch {
          // The directory may already be gone.
        }
        throw error;
      }
    } catch {
      // Retry below.
    }
    if (!existsSync(dataRoot)) return true;
  }
  return !existsSync(dataRoot);
}

/** Throws DemoSafetyError when the OS temp folder is inside the real workspace or the repository. */
export function assertTempBaseSafe(
  real: RealWorkspaceLocations,
  tempBase: string = tmpdir(),
): void {
  const base = realish(tempBase);
  const blocked = [
    realish(real.dataRoot),
    dirname(realish(real.databaseFile)),
    ...real.protectedDirs.map((dir) => realish(dir)),
  ];
  for (const dir of blocked) {
    if (sameOrInside(base, dir)) {
      throw new DemoSafetyError(
        "Demo mode stopped because the temporary folder is inside your real workspace or this repository. Nothing was changed.",
      );
    }
  }
}

/** Builds the environment for the demo server: real workspace pointers removed, demo root and flag set. */
export function demoServerEnv(
  baseEnv: NodeJS.ProcessEnv,
  demoRoot: string,
  port: number,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const drop = new Set<string>([
    ...WORKSPACE_ENV_KEYS,
    "CAREER_ARSENAL_DEMO",
    "CAREER_ARSENAL_LOCK_DIR",
    "PORT",
  ]);
  for (const key of Object.keys(env)) {
    const upper = process.platform === "win32" ? key.toUpperCase() : key;
    if (drop.has(upper)) delete env[key];
  }
  delete env.CAREER_ARSENAL_SHUTDOWN_TOKEN;
  delete env.CAREER_ARSENAL_INSTANCE_ID;
  env.CAREER_OPS_ROOT = demoRoot;
  env[DEMO_ENV_FLAG] = "1";
  env.PORT = String(port);
  env.CAREER_ARSENAL_LOCK_DIR = join(demoRoot, ".arsenal-locks");
  return env;
}

// ---------------------------------------------------------------------------
// Synthetic data
// ---------------------------------------------------------------------------

interface DemoApplication {
  num: number;
  /** Days before today the application was sent (or evaluated). */
  daysAgo: number;
  company: string;
  via: string;
  role: string;
  score: string;
  status: string;
  notes: string;
  /** Status changes after the first one: [daysAgo, from, to]. */
  changes?: [number, string, string][];
}

const APPLICATIONS: readonly DemoApplication[] = [
  {
    num: 1,
    daysAgo: 54,
    company: "Northwind Labs",
    via: "Direct",
    role: "Platform Engineer",
    score: "4.4/5",
    status: "Interview",
    notes: "Second round scheduled.",
    changes: [
      [50, "Applied", "Responded"],
      [44, "Responded", "Interview"],
    ],
  },
  {
    num: 2,
    daysAgo: 52,
    company: "Paper Lantern Studio",
    via: "Direct",
    role: "Product Analyst",
    score: "4.1/5",
    status: "Offer",
    notes: "Offer received, reviewing details.",
    changes: [
      [47, "Applied", "Interview"],
      [38, "Interview", "Offer"],
    ],
  },
  {
    num: 3,
    daysAgo: 51,
    company: "Blue Heron Analytics",
    via: "Board",
    role: "Data Engineer",
    score: "3.8/5",
    status: "Rejected",
    notes: "Closed after the take-home.",
    changes: [
      [45, "Applied", "Assessment"],
      [36, "Assessment", "Rejected"],
    ],
  },
  {
    num: 4,
    daysAgo: 48,
    company: "Kindling Robotics",
    via: "Direct",
    role: "Field Support Engineer",
    score: "3.2/5",
    status: "Discarded",
    notes: "Withdrew, role needed weekly travel.",
    changes: [[40, "Applied", "Discarded"]],
  },
  {
    num: 5,
    daysAgo: 46,
    company: "Harborlight Mutual",
    via: "Board",
    role: "Program Coordinator",
    score: "2.4/5",
    status: "SKIP",
    notes: "Below the target pay range.",
  },
  {
    num: 6,
    daysAgo: 45,
    company: "Copper Finch Media",
    via: "Referral",
    role: "Analytics Engineer",
    score: "4.0/5",
    status: "Responded",
    notes: "Recruiter replied, waiting on times.",
    changes: [[41, "Applied", "Responded"]],
  },
  {
    num: 7,
    daysAgo: 43,
    company: "Silverpine Health",
    via: "Board",
    role: "Data Platform Engineer",
    score: "3.9/5",
    status: "Rejected",
    notes: "Role filled internally.",
    changes: [[39, "Applied", "Rejected"]],
  },
  {
    num: 8,
    daysAgo: 40,
    company: "Tidewater Logistics",
    via: "Direct",
    role: "Site Reliability Engineer",
    score: "4.3/5",
    status: "Interview",
    notes: "Panel interview coming up.",
    changes: [
      [36, "Applied", "Responded"],
      [31, "Responded", "Interview"],
    ],
  },
  {
    num: 9,
    daysAgo: 38,
    company: "Juniper and Vale",
    via: "Board",
    role: "Product Operations Analyst",
    score: "3.5/5",
    status: "Applied",
    notes: "Waiting for a reply.",
  },
  {
    num: 10,
    daysAgo: 36,
    company: "Brightwater Energy",
    via: "Direct",
    role: "Cloud Engineer",
    score: "4.2/5",
    status: "Assessment",
    notes: "Online assessment submitted.",
    changes: [[33, "Applied", "Assessment"]],
  },
  {
    num: 11,
    daysAgo: 34,
    company: "Maple Street Software",
    via: "Referral",
    role: "Backend Engineer",
    score: "3.7/5",
    status: "Rejected",
    notes: "Not moving forward this round.",
    changes: [[28, "Applied", "Rejected"]],
  },
  {
    num: 12,
    daysAgo: 31,
    company: "Orchard Gate Systems",
    via: "Board",
    role: "Infrastructure Analyst",
    score: "3.3/5",
    status: "Applied",
    notes: "Application confirmed by email.",
  },
  {
    num: 13,
    daysAgo: 29,
    company: "Larkspur Financial",
    via: "Direct",
    role: "Business Intelligence Analyst",
    score: "4.5/5",
    status: "Interview",
    notes: "Hiring manager screen done.",
    changes: [
      [26, "Applied", "Responded"],
      [22, "Responded", "Interview"],
    ],
  },
  {
    num: 14,
    daysAgo: 27,
    company: "Foxglove Interactive",
    via: "Board",
    role: "Tools Programmer",
    score: "3.0/5",
    status: "Evaluated",
    notes: "Scored, decision pending.",
  },
  {
    num: 15,
    daysAgo: 25,
    company: "Redcedar Security",
    via: "Direct",
    role: "Security Analyst",
    score: "3.6/5",
    status: "Responded",
    notes: "Asked for availability.",
    changes: [[21, "Applied", "Responded"]],
  },
  {
    num: 16,
    daysAgo: 22,
    company: "Northwind Labs",
    via: "Referral",
    role: "Site Reliability Engineer",
    score: "4.6/5",
    status: "Interview",
    notes: "Referred by a former teammate.",
  },
  {
    num: 17,
    daysAgo: 20,
    company: "Glasswing Travel",
    via: "Board",
    role: "Data Analyst",
    score: "3.4/5",
    status: "Applied",
    notes: "Waiting for a reply.",
  },
  {
    num: 18,
    daysAgo: 18,
    company: "Harborlight Mutual",
    via: "Direct",
    role: "Operations Analyst",
    score: "3.9/5",
    status: "Assessment",
    notes: "Assessment due this week.",
    changes: [[15, "Applied", "Assessment"]],
  },
  {
    num: 19,
    daysAgo: 16,
    company: "Paper Lantern Studio",
    via: "Board",
    role: "Senior Product Analyst",
    score: "4.0/5",
    status: "Evaluated",
    notes: "Strong fit, packet in progress.",
  },
  {
    num: 20,
    daysAgo: 13,
    company: "Quill and Compass",
    via: "Direct",
    role: "Platform Analyst",
    score: "3.8/5",
    status: "Applied",
    notes: "Application confirmed by email.",
  },
  {
    num: 21,
    daysAgo: 11,
    company: "Blue Heron Analytics",
    via: "Referral",
    role: "Analytics Engineer",
    score: "4.3/5",
    status: "Responded",
    notes: "Recruiter call booked.",
    changes: [[8, "Applied", "Responded"]],
  },
  {
    num: 22,
    daysAgo: 9,
    company: "Stonebridge Learning",
    via: "Board",
    role: "Data Engineer",
    score: "3.1/5",
    status: "Discarded",
    notes: "Posting closed before review.",
    changes: [[6, "Applied", "Discarded"]],
  },
  {
    num: 23,
    daysAgo: 7,
    company: "Meridian Orchard Co",
    via: "Direct",
    role: "Cloud Platform Engineer",
    score: "4.4/5",
    status: "Applied",
    notes: "Tailored resume attached.",
  },
  {
    num: 24,
    daysAgo: 5,
    company: "Tidewater Logistics",
    via: "Board",
    role: "DevOps Engineer",
    score: "3.7/5",
    status: "Applied",
    notes: "Waiting for a reply.",
  },
  {
    num: 25,
    daysAgo: 4,
    company: "Copper Finch Media",
    via: "Direct",
    role: "Data Analyst",
    score: "4.1/5",
    status: "Evaluated",
    notes: "Scored, packet in progress.",
  },
  {
    num: 26,
    daysAgo: 2,
    company: "Silverpine Health",
    via: "Board",
    role: "Platform Engineer",
    score: "4.2/5",
    status: "Applied",
    notes: "Applied through the careers page.",
  },
  {
    num: 27,
    daysAgo: 1,
    company: "Juniper and Vale",
    via: "Referral",
    role: "Product Analyst",
    score: "3.9/5",
    status: "Applied",
    notes: "Referral submitted yesterday.",
  },
  {
    num: 28,
    daysAgo: 0,
    company: "Brightwater Energy",
    via: "Direct",
    role: "Site Reliability Engineer",
    score: "4.0/5",
    status: "Evaluated",
    notes: "Scored today, ready to tailor.",
  },
];

function pad3(num: number): string {
  return String(num).padStart(3, "0");
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function cell(text: string): string {
  return text.replace(/\|/g, "/");
}

function writeRel(root: string, rel: string, contents: string): void {
  const full = join(root, ...rel.split("/"));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, contents, "utf8");
}

function writeJson(root: string, rel: string, value: unknown): void {
  writeRel(root, rel, `${JSON.stringify(value, null, 2)}\n`);
}

const DEMO_SOURCE_FILES = [
  "README.md",
  "cv.md",
  "modes/_profile.md",
  "modes/_brief.md",
  "config/profile.yml",
  "portals.yml",
] as const;

/** A small but valid one-page PDF with a line of fictional text, so previews open. */
export function demoPdf(label: string): string {
  const safe = label.replace(/[^\x20-\x7e]/g, "").replace(/[\\()]/g, " ");
  const stream = `BT /F1 16 Tf 72 720 Td (${safe}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(out));
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

export interface SeedDemoWorkspaceOptions {
  repoRoot: string;
  now?: Date;
}

export interface SeedDemoWorkspaceResult {
  today: string;
  applications: number;
  files: string[];
}

/**
 * Fills an empty demo workspace. Starts from the tracked fictional demo/ folder,
 * then replaces the dated files with dates relative to the given day and adds
 * the records every page needs.
 */
export async function seedDemoWorkspace(
  demoRoot: string,
  options: SeedDemoWorkspaceOptions,
): Promise<SeedDemoWorkspaceResult> {
  const now = options.now ?? new Date();
  const today = formatLocalDate(now);
  const day = (offset: number): string => addCalendarDays(today, offset);
  const ago = (days: number): string => addCalendarDays(today, -days);
  const hoursAgoIso = (hours: number): string =>
    new Date(now.getTime() - hours * 60 * 60 * 1000).toISOString();
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
  const logHeader = (daysAgo: number): string => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 6, 0, 0);
    return `===== ${weekdays[d.getDay()]} ${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()} 06:00 =====`;
  };
  const engineDir = resolve(options.repoRoot, "engine");
  const demoSource = resolve(options.repoRoot, "demo");

  // Reuse the tracked fictional demo files, but only a fixed list of regular
  // files, so ignored files, databases, or links in demo/ are never copied.
  for (const rel of DEMO_SOURCE_FILES) {
    const src = join(demoSource, ...rel.split("/"));
    try {
      if (!lstatSync(src).isFile()) continue;
    } catch {
      continue;
    }
    const dest = join(demoRoot, ...rel.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(src));
  }
  mkdirSync(join(demoRoot, "data"), { recursive: true });

  const scanHeader = scanRunsHeaderFromSource(readFileSync(join(engineDir, "scan.mjs"), "utf8"));

  writeRel(
    demoRoot,
    "config/profile.yml",
    `# career-arsenal-demo-seed
name: Quinn Hale
email: quinn.hale@example.com
location: Riverton, Exampleland
timezone: Etc/UTC
target_roles:
  - Platform Engineer
  - Product Analyst
  - Data Engineer
salary_target:
  min: 110000
  max: 140000
  currency: USD
narrative: >
  Fictional candidate used for the Career Arsenal demo.
  The employers, roles, and people in this demo are not real.
packet_mirror:
  dir: packets
  staging: Not Yet Applied
`,
  );
  writeRel(
    demoRoot,
    "config/search-profiles.yml",
    `core:
  label: Core Engineering
  description: Platform and backend systems roles.
  title_keywords:
    - word:platform
    - stem:infra
  title_exclude:
    - intern
analysis:
  label: Analysis Track
  description: Product and data analysis roles.
  title_keywords:
    - word:analyst
    - stem:analytic
`,
  );
  writeRel(
    demoRoot,
    "modes/_profile.md",
    `# Profile

Quinn Hale is a fictional candidate in Riverton, Exampleland.

## Strengths

- Keeps deploy pipelines healthy and documents them clearly.
- Turns support tickets and product data into a weekly list of fixes.
- Writes SQL and Python for reporting.
`,
  );
  writeRel(
    demoRoot,
    "modes/_brief.md",
    `# Brief

## Target Archetypes

- Platform Engineer
- Site Reliability Engineer
- Product Analyst

## Comp Strategy

- Base target $110k to $140k

## Hard Stops

- Unpaid trial projects
- Full on-site roles outside the metro area
`,
  );
  writeRel(
    demoRoot,
    "portals.yml",
    `# career-arsenal-demo-seed
# Fictional boards and companies. Every link points at example.com.
title_filter:
  positive:
    - engineer
    - analyst
  negative:
    - intern

queries:
  - name: Platform Remote
    query: platform engineer remote
    enabled: true
  - name: Data Systems
    query: data systems remote
    enabled: true

tracked_companies:
  - name: Northwind Labs
    careers_url: https://jobs.example.com/northwind
    provider: greenhouse
    enabled: true
  - name: Blue Heron Analytics
    careers_url: https://jobs.example.com/blue-heron
    provider: lever
    enabled: true
  - name: Tidewater Logistics
    careers_url: https://jobs.example.com/tidewater
    provider: ashby
    enabled: true
  - name: Paper Lantern Studio
    careers_url: https://jobs.example.com/paper-lantern
    enabled: false

boards:
  - name: Regional Search Feed
    method: websearch
    enabled: true
`,
  );

  const header =
    "| # | Date | Company | Via | Role | Score | Status | PDF | Report | Notes |\n|---|------|---------|-----|------|-------|--------|-----|--------|-------|";
  const rows: string[] = [];
  const log: string[] = [];
  const pdfIndex: string[] = ["report\tcv\tcover"];
  for (const app of APPLICATIONS) {
    const date = ago(app.daysAgo);
    const reportName = `${pad3(app.num)}-${slug(app.company)}-${date}.md`;
    const evaluatedOnly = app.status === "Evaluated" || app.status === "SKIP";
    rows.push(
      `| ${app.num} | ${date} | ${cell(app.company)} | ${app.via} | ${cell(app.role)} | ${app.score} | ${app.status} | yes | [${app.num}](../reports/${reportName}) | ${cell(app.notes)} |`,
    );
    if (!evaluatedOnly) {
      log.push(`${app.num}	${date}	-	Applied	set-status	Demo submit`);
    }
    for (const [daysAgo, from, to] of app.changes ?? []) {
      log.push(`${app.num}	${ago(daysAgo)}	${from}	${to}	web	Demo status change`);
    }
    const gaps =
      app.num % 3 === 0
        ? "hard_stops:\n  - Kubernetes\nsoft_gaps:\n  - Terraform\n  - OpenTelemetry"
        : "hard_stops: []\nsoft_gaps:\n  - Terraform";
    writeRel(
      demoRoot,
      `reports/${reportName}`,
      `# ${pad3(app.num)} ${app.company}, ${app.role}

Fictional evaluation for the Career Arsenal demo.

- Score: ${app.score}
- Status: ${app.status}
- Location: Remote

## Summary

The posting asks for reliable delivery, clear written updates, and hands-on data work. This fictional candidate matches most of the listed skills.

## Machine Summary

\`\`\`yaml
${gaps}
\`\`\`
`,
    );
    writeRel(
      demoRoot,
      `jds/${pad3(app.num)}-${slug(app.company)}.md`,
      `# ${app.role}, ${app.company}

Fictional job description for the demo.

- Remote, Exampleland
- Own delivery pipelines and reporting
- Share clear written updates
`,
    );
    const companySlug = slug(app.company);
    const cvName = `cv-${pad3(app.num)}-${companySlug}.pdf`;
    const coverName = `${companySlug}-cover-${pad3(app.num)}.pdf`;
    writeRel(
      demoRoot,
      `output/${cvName}`,
      demoPdf(`Tailored resume for ${app.role} at ${app.company} (fictional demo)`),
    );
    writeRel(
      demoRoot,
      `output/${coverName}`,
      demoPdf(`Cover letter for ${app.role} at ${app.company} (fictional demo)`),
    );
    pdfIndex.push(`${app.num}	${cvName}	${coverName}`);
    const folder = evaluatedOnly
      ? `packets/Not Yet Applied/${app.company}`
      : `packets/${app.company}`;
    writeRel(
      demoRoot,
      `${folder}/${cvName}`,
      demoPdf(`Tailored resume for ${app.role} at ${app.company} (fictional demo)`),
    );
    writeRel(
      demoRoot,
      `${folder}/${coverName}`,
      demoPdf(`Cover letter for ${app.role} at ${app.company} (fictional demo)`),
    );
  }
  writeRel(
    demoRoot,
    "data/applications.md",
    `<!-- career-arsenal-demo-seed -->

# Applications

${header}
${rows.join("\n")}
`,
  );
  writeRel(
    demoRoot,
    "data/status-log.tsv",
    `${log.join("\n")}
`,
  );
  writeRel(
    demoRoot,
    "data/pdf-index.tsv",
    `${pdfIndex.join("\n")}
`,
  );
  writeRel(
    demoRoot,
    "interview-prep/paper-lantern-studio-product-analyst.md",
    "# Interview Prep: Paper Lantern Studio, Product Analyst\n\nFictional prep notes for the demo.\n",
  );
  writeRel(
    demoRoot,
    "interview-prep/northwind-labs-platform-engineer.md",
    "# Interview Prep: Northwind Labs, Platform Engineer\n\nFictional prep notes for the demo.\n",
  );

  writeRel(
    demoRoot,
    "data/pipeline.md",
    `<!-- career-arsenal-demo-seed -->

## Pending

- [ ] https://jobs.example.com/northwind/sre | Northwind Labs | Site Reliability Engineer | Remote | posted: ${ago(1)}
- [ ] https://jobs.example.com/paper-lantern/writer | Paper Lantern Studio | Content Analyst | Remote | posted: ${ago(2)}
- [ ] https://jobs.example.com/tidewater/devops | Tidewater Logistics | DevOps Engineer | Remote | posted: ${ago(3)}

## Processed

- [x] #1 | https://jobs.example.com/northwind/platform | Northwind Labs | Platform Engineer | 4.4/5 | PDF yes
`,
  );
  const scanColumns = scanHeader.split("\t");
  const scanRow = (
    daysAgo: number,
    hour: number,
    found: number,
    added: number,
    errors: number,
  ): string => {
    const at = new Date(now.getTime() - daysAgo * 24 * 60 * 60 * 1000);
    if (daysAgo > 0) at.setHours(hour, 0, 0, 0);
    else at.setTime(now.getTime() - 2 * 60 * 60 * 1000);
    const stamp = at.toISOString();
    const known: Record<string, string> = {
      timestamp: stamp,
      status: "completed",
      companies: "12",
      boards: "3",
      found: String(found),
      filtered_title: "24",
      filtered_location: "11",
      dupes: String(Math.max(found - added - 30, 0)),
      new_added: String(added),
      errors: String(errors),
    };
    return scanColumns.map((column) => known[column] ?? "0").join("\t");
  };
  writeRel(
    demoRoot,
    "data/scan-runs.tsv",
    [
      scanHeader,
      scanRow(6, 12, 96, 9, 0),
      scanRow(5, 12, 104, 12, 1),
      scanRow(4, 12, 88, 7, 0),
      scanRow(3, 12, 117, 14, 0),
      scanRow(2, 12, 101, 10, 1),
      scanRow(1, 12, 109, 11, 0),
      scanRow(0, 0, 113, 13, 0),
    ].join("\n") + "\n",
  );
  writeRel(
    demoRoot,
    "data/scan-history.tsv",
    [
      "url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation",
      `https://jobs.example.com/northwind/sre	${hoursAgoIso(26)}	example-board	Site Reliability Engineer	Northwind Labs	added	Remote`,
      `https://jobs.example.com/paper-lantern/writer	${hoursAgoIso(50)}	example-board	Content Analyst	Paper Lantern Studio	added	Remote`,
      `https://demo.craigslist.org/cpg/d/site-audit/1001.html	${hoursAgoIso(48)}	craigslist	Weekend commercial site photo audit	Craigslist	added	Metro Area`,
      `https://demo.craigslist.org/cpg/d/inventory/1002.html	${hoursAgoIso(96)}	craigslist	Inventory count assistant	Craigslist	added	Metro Area`,
    ].join("\n") + "\n",
  );
  writeJson(demoRoot, "data/handoff.json", { scanSchedule: "6:00 AM" });
  writeRel(
    demoRoot,
    "data/portal-health.tsv",
    [
      `${hoursAgoIso(26)}	Northwind Labs	reachable`,
      `${hoursAgoIso(3)}	Northwind Labs	reachable`,
      `${hoursAgoIso(26)}	Blue Heron Analytics	reachable`,
      `${hoursAgoIso(3)}	Blue Heron Analytics	reachable`,
      `${hoursAgoIso(26)}	Tidewater Logistics	reachable`,
      `${hoursAgoIso(3)}	Tidewater Logistics	partial`,
    ].join("\n") + "\n",
  );
  writeRel(
    demoRoot,
    "data/scheduled-scan.log",
    [
      logHeader(1),
      "Scanning 12 companies and 3 boards...",
      "Added 11 new postings.",
      logHeader(0),
      "Scanning 12 companies and 3 boards...",
      "  * Tidewater Logistics (rate limited at page 2)",
      "Added 13 new postings.",
    ].join("\n") + "\n",
  );
  writeJson(demoRoot, "data/source-health-notes.json", {
    updated: today,
    notes: [
      { text: "Tidewater Logistics limits repeat requests from one address.", source: "Scan log" },
    ],
  });

  writeJson(demoRoot, "data/cache/awesome-index.json", {
    at: now.toISOString(),
    source: "demo",
    lists: [
      {
        section: "Learn",
        name: "Free Programming Books",
        url: "https://github.com/EbookFoundation/free-programming-books",
        desc: "Freely available programming books and guides",
      },
      {
        section: "Platforms",
        name: "Kubernetes",
        url: "https://github.com/ramitsurana/awesome-kubernetes",
        desc: "Container orchestration guides and tools",
      },
    ],
  });
  writeJson(demoRoot, "data/study-plan.json", { blocks: [{ start: "19:30", end: "20:30" }] });
  writeJson(demoRoot, "data/certifications.json", {
    checked: ago(3),
    certs: [
      {
        id: "kcna",
        name: "Kubernetes and Cloud Native Associate (KCNA)",
        issuer: "CNCF",
        kind: "proctored",
        cost: "$250",
        format: "Online proctored multiple choice",
        fit: "Covers Kubernetes basics requested in target postings",
        plan: "Official curriculum and practice tests",
        url: "https://training.linuxfoundation.org/",
      },
      {
        id: "otel-basics",
        name: "OpenTelemetry Fundamentals",
        issuer: "Linux Foundation",
        kind: "free",
        cost: "Free",
        format: "Self-paced online course",
        fit: "Builds practical tracing and metrics knowledge",
        plan: "Complete in one weekend",
        url: "https://training.linuxfoundation.org/",
      },
    ],
  });
  writeJson(demoRoot, "data/gig-platforms.json", {
    checked: ago(2),
    guide: {
      checked: ago(2),
      status: "Check onboarding availability before spending hours on qualification tests.",
      method: "Scores reflect community reports on pay reliability and task availability.",
    },
    ai: [
      {
        id: "beacon-eval",
        name: "Beacon Eval",
        url: "https://beacon-eval.example.com/",
        kind: "AI response rating",
        rating: 4.3,
        evidence: "18 worker reports",
        priority: 1,
        what: "Structured rubric grading for technical and general prompts.",
        howIn: "Timed qualification assessment.",
        pay: "$25 to $45/hr depending on track.",
        steady: "Consistent weekday queues.",
        take: "Best first pick for steady flexible work.",
        redditGood: ["Clear rubrics", "Reliable weekly payouts"],
        redditBad: ["Strict quality reviews"],
        warn: "Keep accuracy above 90 percent during onboarding.",
        sources: ["https://community.example.com/beacon-eval"],
      },
      {
        id: "harbor-tasks",
        name: "Harbor Tasks",
        url: "https://harbor-tasks.example.com/",
        kind: "Data labeling",
        rating: null,
        ratingNote: "Not rated",
        what: "Short labeling sprints for multimodal datasets.",
        take: "Worth watching for domain-specific batches.",
      },
    ],
    local: [
      {
        id: "riverton-freelance",
        name: "Riverton Freelance Board",
        url: "https://freelance.example.com/",
        kind: "Freelance marketplace",
        what: "Fixed-price and hourly remote client contracts.",
        searches: [{ label: "Operations consulting", url: "https://freelance.example.com/search" }],
      },
    ],
  });
  const { directory } = buildDirectoryFromRows(SAMPLE_WEBSITE_ROWS, { generated: today });
  writeWebsitesDirectory(demoRoot, directory);

  writeRel(demoRoot, DEMO_WORKSPACE_MARKER, "career-arsenal-demo-workspace\n");

  const workspace = openWorkspaceDatabase({ dataRoot: demoRoot, engineDir }, {});
  try {
    const db = workspace.db;
    syncApplications(db, { dataRoot: demoRoot, engineDir, env: {} });
    const appFor = (num: number): { id: string; company: string; role: string } | null => {
      const row = db
        .prepare("SELECT id, company, role FROM applications WHERE num = ? ORDER BY id LIMIT 1")
        .get(num) as { id: string; company: string; role: string } | undefined;
      return row ?? null;
    };

    const interviews: {
      num: number;
      round: string;
      offset: number;
      time: string;
      outcome: "scheduled" | "awaiting_outcome" | "passed" | "rejected";
      followUp: number | null;
      notes: string;
    }[] = [
      {
        num: 1,
        round: "Hiring Manager Screen",
        offset: -12,
        time: "10:00",
        outcome: "passed",
        followUp: null,
        notes: "Walked through the deploy pipeline story.",
      },
      {
        num: 2,
        round: "Portfolio Review",
        offset: -9,
        time: "14:00",
        outcome: "passed",
        followUp: null,
        notes: "Presented two product analyses.",
      },
      {
        num: 3,
        round: "Take-Home Review",
        offset: -16,
        time: "09:00",
        outcome: "rejected",
        followUp: null,
        notes: "Closed after review.",
      },
      {
        num: 8,
        round: "Technical Screen",
        offset: -5,
        time: "11:30",
        outcome: "awaiting_outcome",
        followUp: -1,
        notes: "Covered incident response and on-call.",
      },
      {
        num: 13,
        round: "Hiring Manager Screen",
        offset: -3,
        time: "15:00",
        outcome: "passed",
        followUp: 1,
        notes: "Discussed dashboard work and stakeholders.",
      },
      {
        num: 1,
        round: "System Design Round",
        offset: 1,
        time: "10:30",
        outcome: "scheduled",
        followUp: 3,
        notes: "Review system design trade-offs and reliability goals.",
      },
      {
        num: 21,
        round: "Recruiter Call",
        offset: 2,
        time: "13:00",
        outcome: "scheduled",
        followUp: null,
        notes: "Ask about team size and interview steps.",
      },
      {
        num: 8,
        round: "Panel Interview",
        offset: 4,
        time: "09:30",
        outcome: "scheduled",
        followUp: 6,
        notes: "Prepare two incident stories.",
      },
      {
        num: 13,
        round: "Case Study",
        offset: 7,
        time: "11:00",
        outcome: "scheduled",
        followUp: null,
        notes: "Practice a metrics case out loud.",
      },
      {
        num: 16,
        round: "Intro Call",
        offset: 9,
        time: "16:00",
        outcome: "scheduled",
        followUp: null,
        notes: "Intro with the platform team lead.",
      },
    ];
    for (const item of interviews) {
      const app = appFor(item.num);
      createInterview(
        db,
        interviewCreateSchema.parse({
          applicationId: app?.id ?? null,
          company: app?.company ?? "Northwind Labs",
          role: app?.role ?? "Platform Engineer",
          round: item.round,
          interviewDate: day(item.offset),
          interviewTime: item.time,
          durationMinutes: 45,
          location: "Video call",
          outcome: item.outcome,
          followUpDate: item.followUp === null ? null : day(item.followUp),
          notes: item.notes,
        }),
      );
    }

    for (const block of [
      { title: "System Design Practice", days: [1, 3], startTime: "19:30", durationMinutes: 60 },
      { title: "SQL and Analytics Drills", days: [2, 4], startTime: "18:00", durationMinutes: 45 },
    ]) {
      createStudyBlock(
        db,
        studyBlockCreateSchema.parse({
          ...block,
          startDate: ago(14),
          notes: "Recurring demo study block.",
        }),
      );
    }

    const leads = [
      {
        kind: "posting",
        company: "Larkspur Financial",
        role: "Senior Data Engineer",
        location: "Remote",
        source: "Company careers page",
        lane: "career_track",
        status: "new",
        posted: 1,
        unread: false,
      },
      {
        kind: "posting",
        company: "Glasswing Travel",
        role: "Platform Engineer",
        location: "Remote",
        source: "Regional Search Feed",
        lane: "career_track",
        status: "reviewing",
        posted: 2,
        unread: false,
      },
      {
        kind: "posting",
        company: "Stonebridge Learning",
        role: "Product Analyst",
        location: "Hybrid, Riverton",
        source: "Company careers page",
        lane: "unsorted",
        status: "saved",
        posted: 3,
        unread: false,
      },
      {
        kind: "posting",
        company: "Meridian Orchard Co",
        role: "Sales Coordinator",
        location: "On-site, Riverton",
        source: "Regional Search Feed",
        lane: "off_target",
        status: "new",
        posted: 4,
        unread: false,
      },
      {
        kind: "linkedin_message",
        company: "Northwind Labs",
        role: "Site Reliability Engineer",
        location: "Remote",
        source: "Recruiter message",
        lane: "career_track",
        status: "new",
        posted: 1,
        unread: true,
      },
      {
        kind: "linkedin_message",
        company: "Tidewater Logistics",
        role: "DevOps Engineer",
        location: "Remote",
        source: "Recruiter message",
        lane: "career_track",
        status: "reviewing",
        posted: 2,
        unread: true,
      },
      {
        kind: "linkedin_message",
        company: "Foxglove Interactive",
        role: "Tools Programmer",
        location: "Remote",
        source: "Recruiter message",
        lane: "unsorted",
        status: "saved",
        posted: 5,
        unread: false,
      },
      {
        kind: "onsite",
        company: "Silverpine Health",
        role: "Data Platform Engineer",
        location: "Riverton, Exampleland",
        source: "Regional Search Feed",
        lane: "career_track",
        status: "new",
        posted: 2,
        unread: false,
      },
    ] as const;
    for (const lead of leads) {
      const message = lead.kind === "linkedin_message";
      createLead(
        db,
        leadCreateSchema.parse({
          kind: lead.kind,
          company: lead.company,
          role: lead.role,
          location: lead.location,
          region: lead.kind === "onsite" ? "Riverton" : "",
          source: lead.source,
          url: `https://jobs.example.com/${slug(lead.company)}/${slug(lead.role)}`,
          status: lead.status,
          lane: lead.lane,
          remoteOk: lead.location === "Remote",
          unread: lead.unread,
          inmail: message,
          senderName: message ? "Riley Hart" : "",
          messagePreview: message
            ? "Hi Quinn, your platform background looks like a fit for a role on our team. Open to a short call?"
            : "",
          postedDate: ago(lead.posted),
          notes: "",
        }),
      );
    }

    const mail = [
      {
        kind: "action",
        who: "Morgan Ellis",
        firm: "Copper Finch Media",
        role: "Analytics Engineer",
        title: "Send two times for a recruiter call",
        eventDate: ago(1),
      },
      {
        kind: "action",
        who: "Northwind Labs",
        firm: "Northwind Labs",
        role: "Platform Engineer",
        title: "Confirm the system design round",
        eventDate: ago(0),
      },
      {
        kind: "reply",
        who: "Tidewater Logistics",
        firm: "Tidewater Logistics",
        role: "Site Reliability Engineer",
        title: "Thanks for the technical screen, the team will follow up this week",
        replyKind: "interview",
        eventDate: ago(2),
      },
      {
        kind: "reply",
        who: "Silverpine Health",
        firm: "Silverpine Health",
        role: "Data Platform Engineer",
        title: "The role was filled internally",
        replyKind: "rejection",
        eventDate: ago(4),
      },
      {
        kind: "confirmation",
        who: "Brightwater Energy",
        firm: "Brightwater Energy",
        role: "Cloud Engineer",
        title: "Application received",
        appNum: 10,
        confirmState: "ok",
        eventDate: ago(5),
      },
      {
        kind: "confirmation",
        who: "Meridian Orchard Co",
        firm: "Meridian Orchard Co",
        role: "Cloud Platform Engineer",
        title: "Application received",
        appNum: 23,
        confirmState: "ok",
        eventDate: ago(7),
      },
      {
        kind: "outreach",
        who: "Riley Hart",
        firm: "Tidewater Logistics",
        role: "DevOps Engineer",
        title: "Recruiter asked about interest in a DevOps role",
        outreachState: "awaiting_you",
        eventDate: ago(2),
      },
      {
        kind: "gig",
        who: "Beacon Eval",
        firm: "Beacon Eval",
        role: "",
        title: "New rating queue opened for this week",
        eventDate: ago(1),
      },
    ] as const;
    for (const item of mail) {
      createMailItem(db, mailItemCreateSchema.parse(item));
    }
    updateMailMeta(
      db,
      mailMetaUpdateSchema.parse({
        expectedVersion: 1,
        scannedAt: new Date(now.getTime() - 3 * 60 * 60 * 1000).toISOString(),
        labels: { Inbox: 42, Interviews: 6, Recruiters: 9 },
        notes: "Demo sweep of a fictional inbox.",
      }),
    );

    const packets = [
      {
        company: "Copper Finch Media",
        role: "Data Analyst",
        location: "Remote",
        pay: "$115k",
        fit: 4.1,
        cover: "copper-finch-media-cover-025.pdf",
        resume: "cv-025-copper-finch-media.pdf",
      },
      {
        company: "Paper Lantern Studio",
        role: "Senior Product Analyst",
        location: "Remote",
        pay: "$120k",
        fit: 4.0,
        noCoverNote: "Referral, short note drafted",
      },
      {
        company: "Brightwater Energy",
        role: "Site Reliability Engineer",
        location: "Hybrid",
        pay: "$130k",
        fit: 4.0,
        cover: "brightwater-energy-cover-028.pdf",
        resume: "cv-028-brightwater-energy.pdf",
      },
      {
        company: "Foxglove Interactive",
        role: "Tools Programmer",
        location: "Remote",
        pay: "$105k",
        fit: 3.0,
        cover: "foxglove-interactive-cover-014.pdf",
        resume: "cv-014-foxglove-interactive.pdf",
        defaultDecision: "hold",
      },
    ];
    for (const packet of packets) {
      createReadyPacket(
        db,
        readyPacketCreateSchema.parse({
          ...packet,
          applyUrl: `https://jobs.example.com/${slug(packet.company)}`,
        }),
        { dataRoot: demoRoot },
      );
    }

    for (const item of [
      {
        title: "Send a thank-you note to Tidewater Logistics",
        detail: "After the technical screen",
        link: "#interviews",
        by: "Sample Data",
      },
      {
        title: "Reply to Morgan Ellis with two call times",
        detail: "Copper Finch Media recruiter",
        link: "#mail",
        by: "Sample Data",
      },
      {
        title: "Review the Paper Lantern Studio offer details",
        detail: "Compare pay, start date, and benefits",
        link: "#applications",
        by: "Sample Data",
      },
    ]) {
      createActionQueueItem(db, actionQueueCreateSchema.parse({ ...item, addedDate: ago(1) }));
    }

    for (const answer of [
      {
        question: "Why are you interested in this role?",
        answer:
          "I enjoy keeping systems reliable and explaining trade-offs clearly, and this role centers on both.",
      },
      {
        question: "Tell us about a time you improved a process.",
        answer:
          "I turned weekly support tickets into a ranked list of fixes, which cut repeat tickets for the team.",
      },
      {
        question: "What are your salary expectations?",
        answer: "I am targeting a base between $110k and $140k, depending on scope and benefits.",
      },
      { question: "Are you authorized to work in Exampleland?", answer: "Yes." },
    ]) {
      applyAnswerAction(db, { action: "save", ...answer });
    }

    for (const topic of [
      { name: "Kubernetes", why: "Asked for in several evaluated postings" },
      { name: "Terraform", why: "Common gap across infrastructure postings" },
    ]) {
      applyLearnAction(db, learnPostActionSchema.parse({ action: "addTopic", ...topic }));
    }
    applyLearnAction(
      db,
      learnPostActionSchema.parse({
        action: "setPath",
        topic: "kubernetes",
        steps: [
          {
            title: "Complete the official Kubernetes basics tutorial",
            url: "https://kubernetes.io/docs/tutorials/kubernetes-basics/",
            kind: "course",
          },
          {
            title: "Deploy a local cluster and write a Deployment manifest",
            url: "https://kind.sigs.k8s.io/",
            kind: "project",
          },
          { title: "Practice reading pod logs and events", kind: "practice" },
        ],
      }),
    );
    applyLearnAction(
      db,
      learnPostActionSchema.parse({
        action: "setPath",
        topic: "terraform",
        steps: [
          {
            title: "Read the Terraform introduction",
            url: "https://developer.hashicorp.com/terraform/intro",
            kind: "reading",
          },
          { title: "Write a small module and plan it locally", kind: "project" },
        ],
      }),
    );
    applyLearnAction(
      db,
      learnPostActionSchema.parse({ action: "certStatus", id: "kcna", status: "studying" }),
    );

    const prepApp = appFor(1);
    if (prepApp) {
      const prep = createPrepStore({ db, dataRoot: demoRoot, engineDir });
      await prep.buildPack({ applicationId: prepApp.id });
    }
    // Mirror reports and interview prep into the packet folders, the same way
    // the Documents page Sync folder button does.
    await syncPackets({ dataRoot: demoRoot, tracker: loadTrackerRowsFromDb(db) });
  } finally {
    workspace.close();
  }

  return { today, applications: APPLICATIONS.length, files: readdirSync(demoRoot).sort() };
}

/** Response of GET /api/demo. The dashboard shows the Demo Mode chip when demo is true. */
export const demoModeResponseSchema = z.object({ ok: z.literal(true), demo: z.boolean() }).strict();

export type DemoModeResponse = z.infer<typeof demoModeResponseSchema>;
