import { z } from "zod";

export const profileHeadingSchema = z.object({
  level: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  text: z.string(),
  id: z.string(),
});

export const profileDocumentBlockSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("heading"),
    level: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
    text: z.string(),
    id: z.string(),
  }),
  z.object({
    type: z.literal("paragraph"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("list"),
    ordered: z.boolean(),
    items: z.array(z.string()),
  }),
  z.object({
    type: z.literal("table"),
    headers: z.array(z.string()),
    rows: z.array(z.array(z.string())),
  }),
  z.object({
    type: z.literal("code"),
    language: z.string().nullable(),
    text: z.string(),
  }),
  z.object({
    type: z.literal("quote"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("rule"),
  }),
]);

export const profileDocumentSchema = z.object({
  path: z.string(),
  present: z.boolean(),
  readable: z.boolean(),
  error: z.string().nullable(),
  truncated: z.boolean(),
  updatedAt: z.string().nullable(),
  wordCount: z.number().int().nonnegative(),
  sectionCount: z.number().int().nonnegative(),
  headings: z.array(profileHeadingSchema),
  blocks: z.array(profileDocumentBlockSchema),
});

export const profileLinkSchema = z.object({
  label: z.string(),
  url: z.string(),
});

export const profileArchetypeSchema = z.object({
  name: z.string(),
  level: z.string().nullable(),
  fit: z.string().nullable(),
});

export const profileProofPointSchema = z.object({
  name: z.string(),
  url: z.string().nullable(),
  heroMetric: z.string().nullable(),
});

export const profileIdentitySchema = z.object({
  name: z.string().nullable(),
  title: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  location: z.string().nullable(),
  timezone: z.string().nullable(),
  yearsOfExperience: z.number().nullable(),
  visaStatus: z.string().nullable(),
  authorizedIn: z.array(z.string()),
  needsSponsorship: z.boolean().nullable(),
  outputLanguage: z.string().nullable(),
  links: z.array(profileLinkSchema),
});

export const profileTargetRolesSchema = z.object({
  primary: z.array(z.string()),
  archetypes: z.array(profileArchetypeSchema),
});

export const profileCompensationSchema = z.object({
  targetRange: z.string().nullable(),
  min: z.number().nullable(),
  max: z.number().nullable(),
  currency: z.string().nullable(),
  minimum: z.string().nullable(),
  locationFlexibility: z.string().nullable(),
});

export const profileNarrativeSchema = z.object({
  headline: z.string().nullable(),
  summary: z.string().nullable(),
  superpowers: z.array(z.string()),
  proofPoints: z.array(profileProofPointSchema),
});

export const profileConfigSchema = z.object({
  path: z.literal("config/profile.yml"),
  present: z.boolean(),
  readable: z.boolean(),
  parseError: z.string().nullable(),
  updatedAt: z.string().nullable(),
  identity: profileIdentitySchema,
  targetRoles: profileTargetRolesSchema,
  compensation: profileCompensationSchema,
  narrative: profileNarrativeSchema,
});

export const profileResponseSchema = z.object({
  filesLoaded: z.number().int().min(0).max(4),
  filesTotal: z.literal(4),
  hasAnyFile: z.boolean(),
  config: profileConfigSchema,
  documents: z.object({
    cv: profileDocumentSchema,
    narrative: profileDocumentSchema,
    brief: profileDocumentSchema,
  }),
});

export type ProfileHeading = z.infer<typeof profileHeadingSchema>;
export type ProfileDocumentBlock = z.infer<typeof profileDocumentBlockSchema>;
export type ProfileDocument = z.infer<typeof profileDocumentSchema>;
export type ProfileLink = z.infer<typeof profileLinkSchema>;
export type ProfileArchetype = z.infer<typeof profileArchetypeSchema>;
export type ProfileProofPoint = z.infer<typeof profileProofPointSchema>;
export type ProfileConfig = z.infer<typeof profileConfigSchema>;
export type ProfileResponse = z.infer<typeof profileResponseSchema>;
