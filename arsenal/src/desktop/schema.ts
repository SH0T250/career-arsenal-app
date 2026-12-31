import { z } from "zod";

export const APP_IDENTITY = "career-arsenal" as const;

export const DEFAULT_APP_VERSION = "0.1.0" as const;

export const LAUNCHER_STATE_VERSION = 1 as const;

export const instanceIdSchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/, "Instance ID must use URL-safe identifier characters.");

export const shutdownTokenSchema = z
  .string()
  .min(32)
  .max(256)
  .regex(/^[A-Za-z0-9._-]+$/, "Shutdown token must use URL-safe identifier characters.");

export const workspaceIdSchema = z
  .string()
  .regex(/^[a-f0-9]{16,64}$/, "Workspace ID must be a lowercase hex digest.");

export const portSchema = z
  .number()
  .int()
  .min(1)
  .max(65535)
  .refine((port) => port !== 80, "Port 80 is not supported.");

export const healthResponseSchema = z
  .object({
    ok: z.literal(true),
    app: z.literal(APP_IDENTITY),
    version: z.string().min(1).max(64),
    instanceId: instanceIdSchema,
    workspaceId: workspaceIdSchema.optional(),
  })
  .strict();

export type HealthResponse = z.infer<typeof healthResponseSchema>;

export const shutdownRequestSchema = z
  .object({
    instanceId: instanceIdSchema,
    shutdownToken: shutdownTokenSchema,
  })
  .strict();

export type ShutdownRequest = z.infer<typeof shutdownRequestSchema>;

export const launcherStateSchema = z
  .object({
    version: z.literal(LAUNCHER_STATE_VERSION),
    pid: z.number().int().positive(),
    startedAt: z.string().datetime(),
    instanceId: instanceIdSchema,
    shutdownToken: shutdownTokenSchema,
    port: portSchema,
    dataRoot: z.string().min(1),
    workspaceId: workspaceIdSchema,
  })
  .strict();

export type LauncherState = z.infer<typeof launcherStateSchema>;

export const launcherLockSchema = z
  .object({
    pid: z.number().int().positive(),
    acquiredAt: z.string().datetime(),
    token: z.string().min(8).max(128),
  })
  .strict();

export type LauncherLock = z.infer<typeof launcherLockSchema>;

export const launcherCommandSchema = z.enum([
  "open",
  "start",
  "stop",
  "toggle",
  "status",
  "shortcut",
]);

export type LauncherCommand = z.infer<typeof launcherCommandSchema>;

export const launcherCliOptionsSchema = z
  .object({
    command: launcherCommandSchema,
    port: portSchema.optional(),
    headless: z.boolean(),
    dryRun: z.boolean(),
    targetDir: z.string().min(1).optional(),
    iconPath: z.string().min(1).optional(),
  })
  .strict();

export type LauncherCliOptions = z.infer<typeof launcherCliOptionsSchema>;

export const desktopPlatformSchema = z.enum(["win32", "darwin", "linux"]);

export type DesktopPlatform = z.infer<typeof desktopPlatformSchema>;

export const shortcutOptionsSchema = z
  .object({
    platform: desktopPlatformSchema,
    repoRoot: z.string().min(1),
    targetDir: z.string().min(1).optional(),
    iconPath: z.string().min(1),
    nodePath: z.string().min(1),
    dryRun: z.boolean(),
  })
  .strict();

export type ShortcutOptions = z.infer<typeof shortcutOptionsSchema>;
