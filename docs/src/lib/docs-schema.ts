import { pageSchema } from 'fumadocs-core/source/schema';
import { z } from 'zod';

export const docsSchema = pageSchema.extend({
  title: z.string(),
  sidebarTitle: z.string().optional(),
  keywords: z.string().optional(),
  footer: z.boolean().optional(),
});
