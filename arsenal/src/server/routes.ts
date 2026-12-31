import { randomUUID, timingSafeEqual } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import { actionQueueRoutes, type ActionQueueRoutesOptions } from "./action-queue-routes.ts";
import { countOpenAnswers } from "../answers/bank.ts";
import { answersRoutes, type AnswersRoutesOptions } from "./answers-routes.ts";
import { learnRoutes, type LearnRoutesOptions } from "./learn-routes.ts";
import { platformsRoutes, type PlatformsRoutesOptions } from "./platforms-routes.ts";
import { websitesRoutes, type WebsitesRoutesOptions } from "./websites-routes.ts";
import { targetingRoutes, type TargetingRoutesOptions } from "./targeting-routes.ts";
import { scansRoutes, type ScansRoutesOptions } from "./scans-routes.ts";
import { toolsRoutes, type ToolsRoutesOptions } from "./tools-routes.ts";
import { editRoutes, type EditRoutesOptions } from "./edit-routes.ts";
import { prepRoutes, type PrepRoutesOptions } from "./prep-routes.ts";
import { applicationsRoutes, type ApplicationsRoutesOptions } from "./applications-routes.ts";
import { interviewsRoutes, type InterviewsRoutesOptions } from "./interviews-routes.ts";
import { leadsRoutes, type LeadsRoutesOptions } from "./leads-routes.ts";
import { mailRoutes, type MailRoutesOptions } from "./mail-routes.ts";
import { profileRoutes, type ProfileRoutesOptions } from "./profile-routes.ts";
import { documentsRoutes, type DocumentsRoutesOptions } from "./documents-routes.ts";
import { readyRoutes, type ReadyRoutesOptions } from "./ready-routes.ts";
import { topbarRoutes, type TopbarRoutesOptions } from "./topbar-routes.ts";
import { demoModeResponseSchema } from "../demo-mode.ts";
import { statusResponseSchema, type LiveHub, type StatusResponse } from "./events.ts";
import { isInsideByIdentity, isMissingError, streamConfinedFile } from "./files.ts";
import {
  APP_IDENTITY,
  DEFAULT_APP_VERSION,
  healthResponseSchema,
  shutdownRequestSchema,
} from "../desktop/schema.ts";

/**
 * Where the browser asks for the logo. The one copy lives in docs/assets and is
 * never edited or duplicated, so this route reads it in place.
 */
export const BRAND_MARK_PATH = "/brand/career-arsenal-mark.svg";

const BRAND_MARK_FILE = "career-arsenal-mark.svg";

export interface DesktopRouteOptions {
  readonly instanceId: string;
  readonly version: string;
  readonly workspaceId?: string;
  readonly shutdownToken?: string;
  readonly onShutdown?: () => void;
}

export interface AppRoutesOptions {
  liveHub?: LiveHub;
  desktop?: DesktopRouteOptions;
  getStatus?: () => StatusResponse;
  actionQueue?: ActionQueueRoutesOptions;
  applications?: ApplicationsRoutesOptions;
  interviews?: InterviewsRoutesOptions;
  leads?: LeadsRoutesOptions;
  mail?: MailRoutesOptions;
  profile?: ProfileRoutesOptions;
  documents?: DocumentsRoutesOptions;
  answers?: AnswersRoutesOptions;
  learn?: LearnRoutesOptions;
  platforms?: PlatformsRoutesOptions;
  websites?: WebsitesRoutesOptions;
  targeting?: TargetingRoutesOptions;
  scans?: ScansRoutesOptions;
  tools?: ToolsRoutesOptions;
  edit?: EditRoutesOptions;
  prep?: PrepRoutesOptions;
  ready?: ReadyRoutesOptions;
  topbar?: TopbarRoutesOptions;
  /** True when the server runs the throwaway demo workspace. */
  demo?: boolean;
}

/** The folder that holds the logo, under the repository root. */
export function brandAssetsDir(repoRoot: string): string {
  return resolve(repoRoot, "docs", "assets");
}

/**
 * The real folder that holds the logo, or null when it is missing (as in a
 * sparse checkout) or its real location is outside the real repository root. A
 * link or junction on the way to docs/assets could otherwise move the folder
 * the file-level check trusts. "Outside" is decided by folder identity, not by
 * case-folded text, so a case-sensitive Windows folder cannot fool it.
 * Faults other than "not there", such as a permission error, are thrown, so they
 * answer 500 and are logged.
 */
export async function confinedBrandDir(repoRoot: string): Promise<string | null> {
  try {
    const [realRoot, realAssets] = await Promise.all([
      realpath(repoRoot),
      realpath(brandAssetsDir(repoRoot)),
    ]);
    return (await isInsideByIdentity(realRoot, realAssets)) ? realAssets : null;
  } catch (error) {
    if (isMissingError(error)) return null;
    throw error;
  }
}

/**
 * Every route the app answers besides static files. serve.ts and the tests use
 * the same list, so what the tests check is what npm start serves.
 */
export function appRoutes(repoRoot: string, options: AppRoutesOptions = {}): Route[] {
  // One fixed file name, never taken from the request, through the confined-file helper.
  const serveReadyShell = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const publicDir = resolve(repoRoot, "arsenal", "public");
    if (!(await streamConfinedFile(res, publicDir, "index.html", { strict: true }))) {
      throw new HttpError(404, "not_found", "File not found.");
    }
  };
  const serveMark = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const dir = await confinedBrandDir(repoRoot);
    // strict: only a missing file is a 404. An unreadable one is a fault and answers 500.
    if (dir === null || !(await streamConfinedFile(res, dir, BRAND_MARK_FILE, { strict: true }))) {
      throw new HttpError(404, "not_found", "File not found.");
    }
  };
  const healthPayload = healthResponseSchema.parse({
    ok: true,
    app: APP_IDENTITY,
    version: options.desktop?.version ?? DEFAULT_APP_VERSION,
    instanceId: options.desktop?.instanceId ?? randomUUID(),
    ...(options.desktop?.workspaceId ? { workspaceId: options.desktop.workspaceId } : {}),
  });

  const demoPayload = demoModeResponseSchema.parse({ ok: true, demo: options.demo === true });

  const routes: Route[] = [
    {
      method: "GET",
      path: "/api/demo",
      handler: (_req, res) => {
        res.setHeader("Cache-Control", "no-store");
        sendJson(res, 200, demoPayload);
      },
    },
    {
      method: "GET",
      path: "/api/health",
      handler: (_req, res) => {
        res.setHeader("Cache-Control", "no-store");
        sendJson(res, 200, healthPayload);
      },
    },
    {
      method: "GET",
      path: "/api/status",
      handler: (_req, res) => {
        const baseStatus = options.getStatus
          ? options.getStatus()
          : {
              ok: true as const,
              live: options.liveHub !== undefined && !options.liveHub.closed,
              dbReady: false,
              watchedCount: 0,
              lastChangeAt: options.liveHub?.lastChangeAt ?? null,
            };
        const answersOpenCount =
          options.answers && options.answers.db.isOpen
            ? countOpenAnswers(options.answers.db)
            : undefined;
        const status = statusResponseSchema.parse({
          ...baseStatus,
          ...(answersOpenCount !== undefined ? { answersOpenCount } : {}),
          ...(options.edit !== undefined ? { editReady: true } : {}),
          ...(options.prep !== undefined ? { prepReady: true } : {}),
        });
        res.setHeader("Cache-Control", "no-store");
        sendJson(res, 200, status);
      },
    },
    { method: "GET", path: BRAND_MARK_PATH, handler: serveMark },
    { method: "HEAD", path: BRAND_MARK_PATH, handler: serveMark },
    { method: "GET", path: "/ready", handler: serveReadyShell },
    { method: "HEAD", path: "/ready", handler: serveReadyShell },
  ];
  if (options.liveHub) {
    const liveHub = options.liveHub;
    routes.push({
      method: "GET",
      path: "/api/events",
      handler: (req, res) => liveHub.handleEvents(req, res),
    });
  }
  if (options.actionQueue) {
    routes.push(...actionQueueRoutes(options.actionQueue));
  }
  if (options.applications) {
    const overviewModules: string[] = [];
    if (options.ready) overviewModules.push("ready");
    if (options.profile) overviewModules.push("profile");
    if (options.tools) overviewModules.push("tools");
    if (options.actionQueue) overviewModules.push("action-queue");
    routes.push(...applicationsRoutes({ ...options.applications, overviewModules }));
  }
  if (options.interviews) {
    routes.push(...interviewsRoutes(options.interviews));
  }
  if (options.leads) {
    routes.push(...leadsRoutes(options.leads));
  }
  if (options.mail) {
    routes.push(...mailRoutes(options.mail));
  }
  if (options.profile) {
    routes.push(...profileRoutes(options.profile));
  }
  if (options.documents) {
    routes.push(...documentsRoutes(options.documents));
  }
  if (options.answers) {
    routes.push(...answersRoutes(options.answers));
  }
  if (options.learn) {
    routes.push(...learnRoutes(options.learn));
  }
  if (options.platforms) {
    routes.push(...platformsRoutes(options.platforms));
  }
  if (options.websites) {
    routes.push(...websitesRoutes(options.websites));
  }
  if (options.targeting) {
    routes.push(...targetingRoutes(options.targeting));
  }
  if (options.scans) {
    routes.push(...scansRoutes(options.scans));
  }
  if (options.tools) {
    routes.push(...toolsRoutes(options.tools));
  }
  if (options.edit) {
    routes.push(...editRoutes(options.edit));
  }
  if (options.prep) {
    routes.push(...prepRoutes(options.prep));
  }
  if (options.ready) {
    routes.push(...readyRoutes(options.ready));
  }
  routes.push(
    ...topbarRoutes(
      options.topbar ?? {
        db:
          options.applications?.db ??
          options.interviews?.db ??
          options.ready?.db ??
          options.leads?.db,
        dataRoot:
          options.scans?.dataRoot ??
          options.ready?.dataRoot ??
          options.targeting?.dataRoot ??
          options.profile?.dataRoot,
      },
    ),
  );
  const triggerShutdown = options.desktop?.onShutdown;
  const expectedShutdownToken = options.desktop?.shutdownToken;
  if (options.desktop && triggerShutdown && expectedShutdownToken) {
    const desktopOpts = options.desktop;
    const expectedIdBuf = Buffer.from(desktopOpts.instanceId, "utf8");
    const expectedTokenBuf = Buffer.from(expectedShutdownToken, "utf8");
    routes.push({
      method: "POST",
      path: "/api/desktop/shutdown",
      handler: async (req, res) => {
        const rawBody = await readJson(req, 1024);
        const parsed = shutdownRequestSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new HttpError(400, "invalid_request", "Shutdown request body is not valid.");
        }
        const providedIdBuf = Buffer.from(parsed.data.instanceId, "utf8");
        const providedTokenBuf = Buffer.from(parsed.data.shutdownToken, "utf8");
        const idOk =
          providedIdBuf.length === expectedIdBuf.length &&
          timingSafeEqual(providedIdBuf, expectedIdBuf);
        const tokenOk =
          providedTokenBuf.length === expectedTokenBuf.length &&
          timingSafeEqual(providedTokenBuf, expectedTokenBuf);
        if (!idOk || !tokenOk) {
          throw new HttpError(
            403,
            "shutdown_unauthorized",
            "Shutdown credentials do not match this server.",
          );
        }
        sendJson(res, 200, { ok: true, stopping: true });
        setImmediate(() => {
          triggerShutdown();
        });
      },
    });
  }
  return routes;
}
