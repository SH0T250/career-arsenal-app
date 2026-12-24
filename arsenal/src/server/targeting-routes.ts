import type { IncomingMessage, ServerResponse } from "node:http";
import {
  listPresets,
  readParamFile,
  readTargetingParams,
  readTargetingState,
  resetPreset,
  savePreset,
  switchPreset,
  TargetingError,
  withWorkspaceLock,
  writeParamFile,
} from "../targeting/presets.ts";
import { readTargetingRules } from "../targeting/rules.ts";
import {
  paramFileReadResponseSchema,
  paramFileWriteBodySchema,
  paramFileWriteResponseSchema,
  presetFileNameSchema,
  presetMutationResponseSchema,
  presetsResponseSchema,
  resetPresetBodySchema,
  savePresetBodySchema,
  switchPresetBodySchema,
  targetingRulesResponseSchema,
} from "../targeting/schema.ts";
import { HttpError, readJson, sendJson, type Route } from "./app.ts";
import type { LiveHub } from "./events.ts";

const MAX_PRESET_ACTION_BYTES = 8 * 1024;
/**
 * Transport limit for POST /api/presets/file. JSON.stringify escapes control
 * characters as \u00XX (6 bytes each), so the worst case for a decoded
 * 500,000-byte UTF-8 file is 3,000,000 bytes plus the small JSON envelope.
 * Zod separately enforces the decoded 500,000-byte cap.
 */
const MAX_PARAM_FILE_BODY_BYTES = 3_100_000;

export interface TargetingRoutesOptions {
  dataRoot: string;
  /** Protected imported engine directory; targeting mutations refuse to write inside it. */
  engineDir?: string;
  liveHub?: LiveHub;
  now?: () => Date;
}

function assertNoQuery(req: IncomingMessage): void {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if ([...url.searchParams.keys()].length > 0) {
    throw new HttpError(400, "unexpected_query", "This endpoint does not accept query parameters.");
  }
}

function isJsonContentType(header: string | undefined): boolean {
  if (!header) return false;
  const mediaType = header.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function rethrowAsHttp(error: unknown): never {
  if (error instanceof HttpError) throw error;
  if (error instanceof TargetingError) {
    throw new HttpError(error.status, error.code, error.message, error.snapshotRevision);
  }
  throw error;
}

/**
 * Routes for the Targeting page:
 * - GET  /api/presets          list presets, switch history, and parameter summary
 * - GET  /api/presets/file     read one of the three allow-listed targeting files
 * - POST /api/presets/file     write one of the three allow-listed targeting files
 * - POST /api/presets/save     snapshot live files under a named preset
 * - POST /api/presets/switch   swap live files to a saved preset (snapshotting active first)
 * - POST /api/presets/reset    discard live edits by re-applying the active preset
 * - GET  /api/targeting-rules  read-only grading rules (brief sections, profiles, AI sort lanes)
 */
export function targetingRoutes(options: TargetingRoutesOptions): Route[] {
  const lockOptions =
    options.engineDir !== undefined
      ? { engineDir: options.engineDir }
      : ({} as { engineDir?: string });

  const getPresets = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    try {
      const { listed, state, params, paramsError } = await withWorkspaceLock(
        options.dataRoot,
        async () => {
          const listedPresets = await listPresets(options.dataRoot);
          // Keep the preset list available even when the live files or summary cannot be read.
          // Without a trustworthy live revision, liveRevision is null and mutations stay disabled.
          let state: { generation: number; liveRevision: string | null } = {
            generation: 0,
            liveRevision: null,
          };
          let stateError: string | null = null;
          try {
            state = await readTargetingState(options.dataRoot);
          } catch (error) {
            stateError =
              error instanceof TargetingError
                ? error.message
                : "Could not read the live targeting files.";
          }
          try {
            if (stateError !== null) {
              return { listed: listedPresets, state, params: null, paramsError: stateError };
            }
            return {
              listed: listedPresets,
              state,
              params: await readTargetingParams(options.dataRoot),
              paramsError: null as string | null,
            };
          } catch (error) {
            return {
              listed: listedPresets,
              state,
              params: null,
              paramsError:
                error instanceof TargetingError
                  ? error.message
                  : "Could not read the targeting parameter summary.",
            };
          }
        },
        lockOptions,
      );
      const payload = presetsResponseSchema.parse({
        ok: true,
        ...listed,
        generation: state.generation,
        liveRevision: state.liveRevision,
        params,
        paramsError,
      });
      sendJson(res, 200, payload);
    } catch (error) {
      rethrowAsHttp(error);
    }
  };

  const getPresetFile = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const keys = [...url.searchParams.keys()];
    if (keys.some((key) => key !== "name")) {
      throw new HttpError(400, "unexpected_query", "Only the name query parameter is supported.");
    }
    const parsedName = presetFileNameSchema.safeParse(url.searchParams.get("name"));
    if (!parsedName.success) {
      throw new HttpError(400, "unknown_file", "Unknown targeting file.");
    }
    try {
      const result = await withWorkspaceLock(
        options.dataRoot,
        () => readParamFile(options.dataRoot, parsedName.data),
        lockOptions,
      );
      const payload = paramFileReadResponseSchema.parse({
        ok: true,
        ...result,
      });
      sendJson(res, 200, payload);
    } catch (error) {
      rethrowAsHttp(error);
    }
  };

  const postPresetFile = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    if (!isJsonContentType(req.headers["content-type"])) {
      throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
    }
    assertNoQuery(req);
    const rawBody = await readJson(req, MAX_PARAM_FILE_BODY_BYTES);
    const parsed = paramFileWriteBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const msg = parsed.error.issues[0]?.message ?? "Invalid file payload.";
      throw new HttpError(400, "invalid_payload", msg);
    }
    try {
      const result = await writeParamFile(options.dataRoot, parsed.data.name, parsed.data.content, {
        ...(options.engineDir !== undefined ? { engineDir: options.engineDir } : {}),
        expected: {
          expectedActive: parsed.data.expectedActive,
          expectedRevision: parsed.data.expectedRevision,
          expectedGeneration: parsed.data.expectedGeneration,
        },
      });
      sendJson(
        res,
        200,
        paramFileWriteResponseSchema.parse({
          ok: true,
          name: result.name,
          active: result.active,
          revision: result.revision,
          generation: result.generation,
          previousLiveRevision: result.previousLiveRevision,
          liveRevision: result.liveRevision,
        }),
      );
      options.liveHub?.broadcastRefresh();
      return;
    } catch (error) {
      rethrowAsHttp(error);
    }
  };

  const postSavePreset = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    if (!isJsonContentType(req.headers["content-type"])) {
      throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
    }
    assertNoQuery(req);
    const rawBody = await readJson(req, MAX_PRESET_ACTION_BYTES);
    const parsed = savePresetBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const msg = parsed.error.issues[0]?.message ?? "Preset name is required.";
      throw new HttpError(400, "invalid_payload", msg);
    }
    try {
      const result = await savePreset(options.dataRoot, parsed.data.name, {
        now: options.now ? options.now() : new Date(),
        ...(options.engineDir !== undefined ? { engineDir: options.engineDir } : {}),
        ...(parsed.data.overwrite !== undefined ? { overwrite: parsed.data.overwrite } : {}),
        expectedActive: parsed.data.expectedActive,
        expectedLiveRevision: parsed.data.expectedLiveRevision,
        ...(parsed.data.expectedSnapshotRevision !== undefined
          ? { expectedSnapshotRevision: parsed.data.expectedSnapshotRevision }
          : {}),
      });
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, presetMutationResponseSchema.parse(result));
    } catch (error) {
      rethrowAsHttp(error);
    }
  };

  const postSwitchPreset = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    if (!isJsonContentType(req.headers["content-type"])) {
      throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
    }
    assertNoQuery(req);
    const rawBody = await readJson(req, MAX_PRESET_ACTION_BYTES);
    const parsed = switchPresetBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      const msg = parsed.error.issues[0]?.message ?? "Preset slug is required.";
      throw new HttpError(400, "invalid_payload", msg);
    }
    try {
      const result = await switchPreset(options.dataRoot, parsed.data.slug, {
        now: options.now ? options.now() : new Date(),
        expectedActive: parsed.data.expectedActive,
        expectedLiveRevision: parsed.data.expectedLiveRevision,
        ...(options.engineDir !== undefined ? { engineDir: options.engineDir } : {}),
      });
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, presetMutationResponseSchema.parse(result));
    } catch (error) {
      rethrowAsHttp(error);
    }
  };

  const postResetPreset = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    if (!isJsonContentType(req.headers["content-type"])) {
      throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json.");
    }
    assertNoQuery(req);
    const rawBody = await readJson(req, MAX_PRESET_ACTION_BYTES);
    const parsed = resetPresetBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(400, "invalid_payload", "Reset does not accept extra fields.");
    }
    try {
      const result = await resetPreset(options.dataRoot, {
        ...(options.engineDir !== undefined ? { engineDir: options.engineDir } : {}),
        expectedActive: parsed.data.expectedActive,
        expectedLiveRevision: parsed.data.expectedLiveRevision,
      });
      options.liveHub?.broadcastRefresh();
      sendJson(res, 200, presetMutationResponseSchema.parse(result));
    } catch (error) {
      rethrowAsHttp(error);
    }
  };

  const getTargetingRules = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    assertNoQuery(req);
    try {
      const rules = await withWorkspaceLock(
        options.dataRoot,
        () => readTargetingRules(options.dataRoot),
        lockOptions,
      );
      const payload = targetingRulesResponseSchema.parse({
        ok: true,
        ...rules,
      });
      sendJson(res, 200, payload);
    } catch (error) {
      rethrowAsHttp(error);
    }
  };

  return [
    { method: "GET", path: "/api/presets", handler: getPresets },
    { method: "GET", path: "/api/presets/file", handler: getPresetFile },
    { method: "POST", path: "/api/presets/file", handler: postPresetFile },
    { method: "POST", path: "/api/presets/save", handler: postSavePreset },
    { method: "POST", path: "/api/presets/switch", handler: postSwitchPreset },
    { method: "POST", path: "/api/presets/reset", handler: postResetPreset },
    { method: "GET", path: "/api/targeting-rules", handler: getTargetingRules },
  ];
}
