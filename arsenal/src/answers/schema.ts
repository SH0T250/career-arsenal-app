import { z } from "zod";

export const MAX_QUESTION_LEN = 400;
/**
 * Saved answers may keep a longer harvested form question so the saved text
 * stays identical to the learned question and coverage keys still match.
 * Agent-logged need and learn questions stay capped at MAX_QUESTION_LEN.
 */
export const MAX_SAVED_QUESTION_LEN = 4000;
export const MAX_ANSWER_LEN = 2000;
export const MAX_COMPANY_LEN = 120;
export const MAX_KEY_LEN = 300;

export const answerStatusSchema = z.enum(["saved", "needed", "review"]);
export type AnswerStatus = z.infer<typeof answerStatusSchema>;

export const answerSourceSchema = z.enum(["user", "agent"]);
export type AnswerSource = z.infer<typeof answerSourceSchema>;

export const answerWhereSchema = z
  .object({
    row: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
    company: z.string().max(MAX_COMPANY_LEN).nullable(),
    date: z.string(),
  })
  .strict();
export type AnswerWhere = z.infer<typeof answerWhereSchema>;

export const answerEntrySchema = z
  .object({
    id: z.string().min(1),
    question: z.string().min(1).max(MAX_SAVED_QUESTION_LEN),
    topic: z.string().nullable(),
    answer: z.string().max(MAX_ANSWER_LEN),
    status: answerStatusSchema,
    source: answerSourceSchema,
    where: z.array(answerWhereSchema),
    at: z.string(),
  })
  .strict();
export type AnswerEntry = z.infer<typeof answerEntrySchema>;

export const standingAnswerSchema = z
  .object({
    topic: z.string().min(1),
    question: z.string().min(1),
    answer: z.string().min(1),
    eeo: z.boolean(),
  })
  .strict();
export type StandingAnswer = z.infer<typeof standingAnswerSchema>;

export const learnedAnswerCountSchema = z
  .object({
    answer: z.string().min(1),
    count: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export const learnedSeenSchema = z
  .object({
    report: z.number().int().nullable(),
    company: z.string(),
    date: z.string().nullable(),
  })
  .strict();

export const learnedQuestionSchema = z
  .object({
    key: z.string().min(1),
    topic: z.string().nullable(),
    question: z.string().min(1),
    wordings: z.array(z.string()),
    answers: z.array(learnedAnswerCountSchema),
    blank: z.number().int().nonnegative(),
    count: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    seen: z.array(learnedSeenSchema),
    covered: z.boolean(),
    mixed: z.boolean(),
  })
  .strict();
export type LearnedQuestion = z.infer<typeof learnedQuestionSchema>;

export const answerRulesSchema = z
  .object({
    can: z.array(z.string()),
    ask: z.array(z.string()),
    never: z.array(z.string()),
  })
  .strict();
export type AnswerRules = z.infer<typeof answerRulesSchema>;

export const answerBankResponseSchema = z
  .object({
    rules: answerRulesSchema,
    standing: z.array(standingAnswerSchema),
    saved: z.array(answerEntrySchema),
    needed: z.array(answerEntrySchema),
    review: z.array(answerEntrySchema),
    learned: z.array(learnedQuestionSchema),
  })
  .strict();
export type AnswerBankResponse = z.infer<typeof answerBankResponseSchema>;

export const answerSaveActionSchema = z
  .object({
    action: z.literal("save"),
    id: z.string().min(1).max(120).optional(),
    question: z.string().max(MAX_SAVED_QUESTION_LEN).optional(),
    answer: z.string().max(MAX_ANSWER_LEN),
  })
  .strict();

export const answerDeleteActionSchema = z
  .object({
    action: z.literal("delete"),
    id: z.string().min(1).max(120),
  })
  .strict();

export const answerHideActionSchema = z
  .object({
    action: z.literal("hide"),
    key: z.string().min(1).max(MAX_KEY_LEN),
  })
  .strict();

export const answerNeedActionSchema = z
  .object({
    action: z.literal("need"),
    question: z.string().min(1).max(MAX_QUESTION_LEN),
    row: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    company: z.string().max(MAX_COMPANY_LEN).optional(),
  })
  .strict();

export const answerLearnActionSchema = z
  .object({
    action: z.literal("learn"),
    question: z.string().min(1).max(MAX_QUESTION_LEN),
    answer: z.string().min(1).max(MAX_ANSWER_LEN),
    row: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    company: z.string().max(MAX_COMPANY_LEN).optional(),
  })
  .strict();

/** Dashboard HTTP POST only allows save, delete, and hide. */
export const answerPostActionSchema = z.discriminatedUnion("action", [
  answerSaveActionSchema,
  answerDeleteActionSchema,
  answerHideActionSchema,
]);
export type AnswerPostAction = z.infer<typeof answerPostActionSchema>;

/** Store and CLI actions include agent-side need and learn. */
export const answerActionSchema = z.discriminatedUnion("action", [
  answerSaveActionSchema,
  answerDeleteActionSchema,
  answerHideActionSchema,
  answerNeedActionSchema,
  answerLearnActionSchema,
]);
export type AnswerAction = z.infer<typeof answerActionSchema>;
