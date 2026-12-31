import { z } from "zod";

export const websiteRowSchema = z
  .object({
    category: z.string(),
    name: z.string(),
    does: z.string(),
    url: z.string(),
    notes: z.string(),
    noteLinks: z.array(z.string()),
    demo: z.string(),
    status: z.string(),
    checked: z.string(),
  })
  .strict();

export type WebsiteRow = z.infer<typeof websiteRowSchema>;

export const websitesDirectorySchema = z
  .object({
    generated: z.string(),
    categories: z.array(z.string()),
    rows: z.array(websiteRowSchema),
  })
  .strict();

export type WebsitesDirectory = z.infer<typeof websitesDirectorySchema>;
