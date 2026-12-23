import { z } from "zod";

export const PLATFORM_STATES = [
  "",
  "watching",
  "applied",
  "assessment",
  "active",
  "dropped",
] as const;

export type PlatformState = (typeof PLATFORM_STATES)[number];

export const MAX_URL_LEN = 2048;
export const platformIdRegex = /^[a-z0-9-]{1,40}$/;

export const platformSearchLinkSchema = z
  .object({
    label: z.string(),
    url: z.string(),
  })
  .strict();

export type PlatformSearchLink = z.infer<typeof platformSearchLinkSchema>;

export const platformCardSchema = z
  .object({
    id: z.string().regex(platformIdRegex),
    name: z.string(),
    url: z.string(),
    kind: z.string().optional(),
    rating: z.number().nullable().optional(),
    ratingNote: z.string().optional(),
    evidence: z.string().optional(),
    priority: z.number().int().nullable().optional(),
    what: z.string().optional(),
    why: z.string().optional(),
    howIn: z.string().optional(),
    pay: z.string().optional(),
    steady: z.string().optional(),
    fit: z.string().optional(),
    signal: z.string().optional(),
    take: z.string().optional(),
    redditGood: z.array(z.string()).optional(),
    redditBad: z.array(z.string()).optional(),
    warn: z.string().optional(),
    searches: z.array(platformSearchLinkSchema),
    sources: z.array(z.string()),
    status: z.enum(PLATFORM_STATES),
    statusAt: z.string().nullable(),
  })
  .strict();

export type PlatformCard = z.infer<typeof platformCardSchema>;

export const platformGuideSchema = z
  .object({
    checked: z.string().optional(),
    status: z.string().optional(),
    method: z.string().optional(),
  })
  .strict();

export type PlatformGuide = z.infer<typeof platformGuideSchema>;

export const craigslistRowSchema = z
  .object({
    url: z.string(),
    date: z.string(),
    title: z.string(),
    location: z.string(),
  })
  .strict();

export type CraigslistRow = z.infer<typeof craigslistRowSchema>;

export const platformsResponseSchema = z
  .object({
    checked: z.string().nullable(),
    guide: platformGuideSchema.nullable(),
    note: z.string(),
    ai: z.array(platformCardSchema),
    local: z.array(platformCardSchema),
    craigslist: z.array(craigslistRowSchema),
  })
  .strict();

export type PlatformsResponse = z.infer<typeof platformsResponseSchema>;

export const platformStatusPostSchema = z
  .object({
    id: z.string().regex(platformIdRegex, "Unknown platform id."),
    status: z.enum(PLATFORM_STATES),
  })
  .strict();

export type PlatformStatusPost = z.infer<typeof platformStatusPostSchema>;

export const platformStatusMutationResponseSchema = z
  .object({
    ok: z.literal(true),
    id: z.string().regex(platformIdRegex),
    status: z.enum(PLATFORM_STATES),
    statusAt: z.string().nullable(),
  })
  .strict();

export type PlatformStatusMutationResponse = z.infer<typeof platformStatusMutationResponseSchema>;
