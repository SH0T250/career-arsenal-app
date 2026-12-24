import { z } from "zod";

export const DEFAULT_PROFILE_ID = "all" as const;

export const topbarProfileSchema = z
  .object({
    id: z.string().min(1).max(32),
    label: z.string().min(1).max(40),
    description: z.string().max(240),
  })
  .strict();

export type TopbarProfile = z.infer<typeof topbarProfileSchema>;

export const topbarNextInterviewSchema = z
  .object({
    id: z.string().min(1),
    company: z.string(),
    role: z.string(),
    date: z.string(),
    time: z.string().nullable(),
  })
  .strict();

export type TopbarNextInterview = z.infer<typeof topbarNextInterviewSchema>;

export const topbarResponseSchema = z
  .object({
    ok: z.literal(true),
    readyCount: z.number().int().min(0),
    upcomingInterviewsCount: z.number().int().min(0),
    nextInterview: topbarNextInterviewSchema.nullable(),
    lastScanAt: z.string().nullable(),
    profiles: z.array(topbarProfileSchema).min(1),
  })
  .strict();

export type TopbarResponse = z.infer<typeof topbarResponseSchema>;

export const SEARCH_RESULT_KINDS = ["application", "lead", "interview"] as const;
export type SearchResultKind = (typeof SEARCH_RESULT_KINDS)[number];

export const searchQuerySchema = z
  .object({
    q: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(20).optional(),
  })
  .strict();

export type SearchQueryInput = z.infer<typeof searchQuerySchema>;

export const searchResultItemSchema = z
  .object({
    kind: z.enum(SEARCH_RESULT_KINDS),
    id: z.string().min(1),
    title: z.string(),
    subtitle: z.string(),
    meta: z.string(),
    href: z.string().min(1),
  })
  .strict();

export type SearchResultItem = z.infer<typeof searchResultItemSchema>;

export const searchResponseSchema = z
  .object({
    ok: z.literal(true),
    query: z.string(),
    total: z.number().int().min(0),
    items: z.array(searchResultItemSchema),
  })
  .strict();

export type SearchResponse = z.infer<typeof searchResponseSchema>;

export const DEFAULT_TOPBAR_PROFILES: readonly TopbarProfile[] = Object.freeze([
  Object.freeze({
    id: "all",
    label: "All",
    description: "Every tracked role across your search.",
  }),
  Object.freeze({
    id: "career",
    label: "Career",
    description: "Primary career search roles.",
  }),
  Object.freeze({
    id: "gigs",
    label: "Gigs",
    description: "Freelance, contract, and platform gigs.",
  }),
  Object.freeze({
    id: "coord",
    label: "Coord + AI",
    description: "Coordinator and entry AI implementation roles.",
  }),
]);
