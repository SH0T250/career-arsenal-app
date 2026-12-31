import { z } from "zod";

export const MAX_TOPIC_NAME_LEN = 80;
export const MAX_TOPIC_WHY_LEN = 160;
export const MAX_TOPIC_ID_LEN = 60;
export const MAX_STEP_ID_LEN = 20;
export const MAX_STEP_TITLE_LEN = 200;
export const MAX_STEPS_PER_TOPIC = 12;
export const MAX_URL_LEN = 2048;

export const LEARN_STEP_KINDS = [
  "course",
  "reading",
  "project",
  "practice",
  "exam",
  "setup",
] as const;

export const learnStepKindSchema = z.enum(LEARN_STEP_KINDS);
export type LearnStepKind = z.infer<typeof learnStepKindSchema>;

export const LEARN_CERT_STATUSES = ["", "planned", "studying", "booked", "passed"] as const;
export const learnCertStatusSchema = z.enum(LEARN_CERT_STATUSES);
export type LearnCertStatus = z.infer<typeof learnCertStatusSchema>;

export const LEARN_GAP_TIERS = ["critical", "high", "medium", "low"] as const;
export const learnGapTierSchema = z.enum(LEARN_GAP_TIERS);
export type LearnGapTier = z.infer<typeof learnGapTierSchema>;

export const slugIdRegex = /^[a-z0-9-]{1,60}$/;

export const learnStepSchema = z.strictObject({
  id: z.string().min(1).max(MAX_STEP_ID_LEN),
  title: z.string().min(1).max(MAX_STEP_TITLE_LEN),
  url: z.string().max(MAX_URL_LEN),
  kind: learnStepKindSchema,
  done: z.string().length(10).nullable(),
});
export type LearnStep = z.infer<typeof learnStepSchema>;

export const learnTopicSchema = z.strictObject({
  id: z.string().min(1).max(MAX_TOPIC_ID_LEN),
  name: z.string().min(1).max(MAX_TOPIC_NAME_LEN),
  why: z.string().max(MAX_TOPIC_WHY_LEN),
  addedAt: z.string().min(10).max(40),
  steps: z.array(learnStepSchema),
  doneCount: z.number().int().min(0),
});
export type LearnTopic = z.infer<typeof learnTopicSchema>;

export const learnNextStepSchema = z.strictObject({
  topic: z.string().min(1).max(MAX_TOPIC_ID_LEN),
  topicName: z.string().min(1).max(MAX_TOPIC_NAME_LEN),
  id: z.string().min(1).max(MAX_STEP_ID_LEN),
  title: z.string().min(1).max(MAX_STEP_TITLE_LEN),
  url: z.string().max(MAX_URL_LEN),
  kind: learnStepKindSchema,
  done: z.null(),
});
export type LearnNextStep = z.infer<typeof learnNextStepSchema>;

export const learnSkillGapSchema = z.strictObject({
  skill: z.string().min(1).max(120),
  postings: z.number().int().min(1),
  tier: learnGapTierSchema,
  onPath: z.boolean(),
});
export type LearnSkillGap = z.infer<typeof learnSkillGapSchema>;

export const learnCertSchema = z.strictObject({
  id: z.string().min(1).max(MAX_TOPIC_ID_LEN),
  name: z.string().min(1).max(200),
  issuer: z.string().max(120),
  kind: z.string().min(1).max(40),
  cost: z.string().max(120),
  format: z.string().max(200),
  fit: z.string().max(400),
  plan: z.string().max(300),
  url: z.string().max(MAX_URL_LEN),
  status: learnCertStatusSchema,
  statusAt: z.string().length(10).nullable(),
});
export type LearnCert = z.infer<typeof learnCertSchema>;

export const learnStudyBlockSchema = z.strictObject({
  start: z.string().min(1).max(20),
  end: z.string().min(1).max(20),
});
export type LearnStudyBlock = z.infer<typeof learnStudyBlockSchema>;

export const learnResponseSchema = z.strictObject({
  topics: z.array(learnTopicSchema),
  next: learnNextStepSchema.nullable(),
  gaps: z.array(learnSkillGapSchema),
  certs: z.array(learnCertSchema),
  certsChecked: z.string().max(40).nullable(),
  study: learnStudyBlockSchema.nullable(),
});
export type LearnResponse = z.infer<typeof learnResponseSchema>;

export const awesomeListItemSchema = z.strictObject({
  section: z.string().min(1).max(160),
  name: z.string().min(1).max(200),
  url: z.string().min(8).max(MAX_URL_LEN),
  desc: z.string().max(300),
});
export type AwesomeListItem = z.infer<typeof awesomeListItemSchema>;

export const awesomeIndexResponseSchema = z.strictObject({
  at: z.string().max(40).nullable(),
  source: z.string().max(MAX_URL_LEN).optional(),
  lists: z.array(awesomeListItemSchema),
  stale: z.boolean().optional(),
  error: z.string().max(300).optional(),
});
export type AwesomeIndexResponse = z.infer<typeof awesomeIndexResponseSchema>;

export const rawStepInputSchema = z.strictObject({
  title: z.string().max(400),
  url: z.string().max(MAX_URL_LEN).optional(),
  kind: z.string().max(40).optional(),
});

export const learnPostActionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("addTopic"),
    name: z.string().max(200),
    why: z.string().max(300).optional(),
  }),
  z.strictObject({
    action: z.literal("removeTopic"),
    topic: z.string().min(1).max(MAX_TOPIC_ID_LEN),
  }),
  z.strictObject({
    action: z.literal("toggleStep"),
    topic: z.string().min(1).max(MAX_TOPIC_ID_LEN),
    step: z.string().min(1).max(MAX_STEP_ID_LEN),
    done: z.boolean(),
  }),
  z.strictObject({
    action: z.literal("certStatus"),
    id: z
      .string()
      .regex(slugIdRegex, "Certification id must be lowercase letters, numbers, and hyphens."),
    status: learnCertStatusSchema,
  }),
  z.strictObject({
    action: z.literal("setPath"),
    topic: z.string().min(1).max(MAX_TOPIC_ID_LEN),
    steps: z.array(rawStepInputSchema).min(1).max(50),
  }),
]);
export type LearnPostAction = z.infer<typeof learnPostActionSchema>;
