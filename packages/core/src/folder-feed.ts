import { z } from 'zod';
import { BrainIdSchema } from './public-api/brain-reference.ts';

export const FOLDER_FEED_BATCH_LIMIT = 32;
export const FOLDER_FEED_REQUEST_MAX_LENGTH = 16 * 1024;

const FolderFeedRequestSchema = z.strictObject({
  id: z.int().positive(),
  action: z.enum(['subscribe', 'unsubscribe']),
  brainIds: z
    .array(BrainIdSchema)
    .min(1)
    .max(FOLDER_FEED_BATCH_LIMIT)
    .refine((ids) => new Set(ids).size === ids.length),
});
export type FolderFeedRequest = z.infer<typeof FolderFeedRequestSchema>;

export function parseFolderFeedRequest(message: string): FolderFeedRequest | undefined {
  try {
    return FolderFeedRequestSchema.parse(JSON.parse(message));
  } catch {
    return undefined;
  }
}

const FolderFeedOutcomeSchema = z.enum([
  'subscribed',
  'unsubscribed',
  'denied',
  'full',
  'unavailable',
]);
export type FolderFeedOutcome = z.infer<typeof FolderFeedOutcomeSchema>;

const FolderFeedReplySchema = z.object({
  id: z.int().positive(),
  results: z.array(
    z.object({ brainId: z.string(), outcome: FolderFeedOutcomeSchema.catch('unavailable') }),
  ),
});
export type FolderFeedReply = z.infer<typeof FolderFeedReplySchema>;

const FolderFeedChangeSchema = z.object({
  brainId: z.string(),
  docs: z.array(z.string()).optional(),
  restarted: z.literal(true).optional(),
  revoked: z.literal(true).optional(),
});
type FolderFeedChange = z.infer<typeof FolderFeedChangeSchema>;

const FolderFeedFrameSchema = z.union([FolderFeedReplySchema, FolderFeedChangeSchema]);

export function parseFolderFeedFrame(
  message: string,
): FolderFeedReply | FolderFeedChange | undefined {
  try {
    return FolderFeedFrameSchema.parse(JSON.parse(message));
  } catch {
    return undefined;
  }
}
