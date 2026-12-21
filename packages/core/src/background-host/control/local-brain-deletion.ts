import { z } from 'zod';
import {
  BRAIN_DELETION_CHECK_RESULTS,
  BrainDeleteRequestSchema,
  DeleteUnavailableBrainRequestSchema,
  UnavailableBrainDeletedSchema,
  UnavailableBrainDeleteRefusalReasonSchema,
} from '../../schemas/local-brain-deletion.ts';
import { TRASH_ITEM_REFUSAL_REASONS } from '../../schemas/trash-item-refusal.ts';
import { AbsolutePathSchema } from './brain-server.ts';

export const DELETE_OPEN_LOCAL_BRAIN_REQUEST = 'delete-open-local-brain';
export const CHECK_LOCAL_BRAIN_DELETION_REQUEST = 'check-local-brain-deletion';
export const DELETE_UNAVAILABLE_LOCAL_BRAIN_REQUEST = 'delete-unavailable-local-brain';
export const TRASH_BRAIN_FOLDER_ASK = 'trash-brain-folder';

const RequestIdSchema = z.string().min(1);

export const DeleteOpenLocalBrainRequestSchema = BrainDeleteRequestSchema.extend({
  requestId: RequestIdSchema,
});
export type DeleteOpenLocalBrainRequest = z.output<typeof DeleteOpenLocalBrainRequestSchema>;

export const CheckLocalBrainDeletionReplySchema = z.discriminatedUnion('kind', [
  ...BRAIN_DELETION_CHECK_RESULTS,
  z.strictObject({ kind: z.literal('in-use') }),
]);
export type CheckLocalBrainDeletionReply = z.output<typeof CheckLocalBrainDeletionReplySchema>;

export const DeleteUnavailableLocalBrainRequestSchema = DeleteUnavailableBrainRequestSchema.extend({
  requestId: RequestIdSchema,
});
export type DeleteUnavailableLocalBrainRequest = z.output<
  typeof DeleteUnavailableLocalBrainRequestSchema
>;

export const DeleteUnavailableLocalBrainReplySchema = z.discriminatedUnion('kind', [
  UnavailableBrainDeletedSchema,
  z.strictObject({ kind: z.literal('refused'), reason: UnavailableBrainDeleteRefusalReasonSchema }),
]);
export type DeleteUnavailableLocalBrainReply = z.output<
  typeof DeleteUnavailableLocalBrainReplySchema
>;

export const TrashBrainFolderAskSchema = z.strictObject({
  requestId: RequestIdSchema,
  folder: AbsolutePathSchema,
});
export type TrashBrainFolderAsk = z.output<typeof TrashBrainFolderAskSchema>;

export const TrashBrainFolderAnswerSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(TRASH_ITEM_REFUSAL_REASONS),
    detail: z.string().optional(),
  }),
]);
export type TrashBrainFolderAnswer = z.output<typeof TrashBrainFolderAnswerSchema>;
