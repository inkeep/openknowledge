import { z } from 'zod';
import { DeviceBrainIdSchema } from '../names/schemas.ts';
import { isSafePathSegment } from '../resource-id-format.ts';
import { TRASH_ITEM_REFUSAL_REASONS } from './trash-item-refusal.ts';

const folder = z.string().min(1);
const message = z.string().min(1);
export const LocalBrainRecordIdSchema = DeviceBrainIdSchema.refine(isSafePathSegment);

export const BrainDeleteRequestSchema = z.strictObject({
  brainId: LocalBrainRecordIdSchema,
  moveFolderToTrash: z.boolean().meta({
    description:
      '`true` requests a move to the system Trash before local deletion. `false` leaves the folder alone.',
  }),
});
export type BrainDeleteRequest = z.output<typeof BrainDeleteRequestSchema>;

export const BRAIN_DELETE_FOLDER_OUTCOMES = [
  'kept',
  'moved_to_trash',
  'already_gone',
  'unconfirmed',
] as const;
export type BrainDeleteFolderOutcome = (typeof BRAIN_DELETE_FOLDER_OUTCOMES)[number];

export const DeletedBrainFolderSchema = z
  .strictObject({
    path: folder,
    outcome: z.enum(BRAIN_DELETE_FOLDER_OUTCOMES).meta({
      description:
        '`kept` leaves the folder alone. `moved_to_trash` confirms a move to the Trash. `already_gone` means the recorded path was missing. `unconfirmed` means the folder’s identity or location could not be verified.',
    }),
  })
  .nullable()
  .meta({
    description: 'The brain’s folder and what was done with it, or `null` when none is known.',
  });
export type DeletedBrainFolder = z.output<typeof DeletedBrainFolderSchema>;

export const WaitingPagesOutcomeSchema = z.strictObject({
  savedPages: z.strictObject({ folder, count: z.number().int().positive() }).optional().meta({
    description:
      'Pages with changes that the brain’s folder was missing. They were saved in `folder` before the brain was deleted.',
  }),
  uncheckedPages: z.literal(true).optional().meta({
    description:
      'Some of the brain’s pages could not be read, so its folder may be missing changes that were not saved either.',
  }),
});
export type WaitingPagesOutcome = z.output<typeof WaitingPagesOutcomeSchema>;

export function addWaitingPages(
  earlier: WaitingPagesOutcome,
  later: WaitingPagesOutcome,
): WaitingPagesOutcome {
  const savedPages =
    earlier.savedPages && later.savedPages
      ? { ...later.savedPages, count: earlier.savedPages.count + later.savedPages.count }
      : (earlier.savedPages ?? later.savedPages);
  return {
    ...(savedPages === undefined ? {} : { savedPages }),
    ...(earlier.uncheckedPages || later.uncheckedPages ? { uncheckedPages: true } : {}),
  };
}

export const BRAIN_DELETE_FOLDER_FINDINGS = [
  'changed',
  'cannot-tell',
  'unreadable',
  'no-folder',
  'unanswered',
] as const;

export const BRAIN_DELETE_STOP_CAUSES = ['git-operation'] as const;

export const BrainDeleteRefusalSchema = z.discriminatedUnion('reason', [
  z.strictObject({
    reason: z.literal('not-deleted').meta({
      description:
        'The local store could not be removed. Check `folder` for a completed Trash move before retrying with the same brain ID.',
    }),
    folder: DeletedBrainFolderSchema,
    message,
  }),
  z.strictObject({
    reason: z.literal('edits-not-saved').meta({
      description:
        'Changes that the brain’s folder may be missing could not be saved first, so nothing was moved or deleted. `message` says why.',
    }),
    message,
  }),
  z.strictObject({
    reason: z.literal('busy').meta({
      description:
        'A delete of this brain is already running, or a move of it to the Cloud is under way. Nothing was stopped, moved or deleted.',
    }),
    message,
  }),
  z.strictObject({
    reason: z.literal('cloud-move-incomplete').meta({
      description: 'The brain’s move to Cloud needs recovery before deletion.',
    }),
    message,
  }),
  z.strictObject({
    reason: z.literal('cloud-move-status-unknown').meta({
      description: 'OpenKnowledge could not verify whether this brain moved to Cloud.',
    }),
    message,
  }),
  z.strictObject({
    reason: z.literal('folder-not-confirmed').meta({
      description:
        'The folder could not be confirmed as this brain’s, so nothing was moved or deleted. The brain’s server may have been stopped.',
    }),
    finding: z.enum(BRAIN_DELETE_FOLDER_FINDINGS).meta({
      description:
        '`changed` means something else is at the folder’s path. `cannot-tell` means a folder is there but its full identity could not be confirmed. `unreadable` means the path could not be read. `no-folder` means the record names no folder or cannot be read. `unanswered` means the check gave no answer in time.',
    }),
    message,
  }),
  z.strictObject({
    reason: z.literal('not-stopped').meta({
      description:
        'The brain’s server did not stop the ordinary way, or something else keeps the brain open or its folder busy, so nothing was moved or deleted.',
    }),
    cause: z.enum(BRAIN_DELETE_STOP_CAUSES).nullable().meta({
      description:
        '`git-operation`: a Git operation is in progress in the brain’s folder. Null when the stop reported no cause.',
    }),
    message,
  }),
  z.strictObject({
    reason: z.literal('trash-refused').meta({
      description: 'The Trash move failed or could not be confirmed. The local store remains.',
    }),
    trash: z.enum(TRASH_ITEM_REFUSAL_REASONS),
    detail: z.string().min(1).nullable().meta({
      description: 'Why the move failed or is uncertain, when known.',
    }),
    message,
  }),
  z.strictObject({
    reason: z.literal('trash-unavailable').meta({
      description:
        'This computer has no Trash that OpenKnowledge can move the folder to from here, so nothing was moved or deleted.',
    }),
    message,
  }),
  z.strictObject({
    reason: z.literal('not-on-this-computer').meta({
      description: 'No brain with this id is on this computer.',
    }),
    message,
  }),
]);
export type BrainDeleteRefusal = z.output<typeof BrainDeleteRefusalSchema>;

export const BrainDeletedSchema = z.strictObject({
  kind: z.literal('deleted').meta({
    description: 'The brain is deleted: no list holds it and no open finds it.',
  }),
  folder: DeletedBrainFolderSchema,
  ...WaitingPagesOutcomeSchema.shape,
});
export type BrainDeleted = z.output<typeof BrainDeletedSchema>;
const brainDeleteRefused = z.strictObject({
  kind: z.literal('refused'),
  refusal: BrainDeleteRefusalSchema,
});

export const BrainDeletionSchema = z.discriminatedUnion('kind', [
  BrainDeletedSchema,
  brainDeleteRefused,
]);
export type BrainDeletion = z.output<typeof BrainDeletionSchema>;

export const UNOPENABLE_CAUSES = ['damaged', 'newer-version'] as const;
export type UnopenableCause = (typeof UNOPENABLE_CAUSES)[number];
export const UnavailableBrainDeleteCauseSchema = z.enum([
  'folder-missing',
  'setup-incomplete',
  ...UNOPENABLE_CAUSES,
]);
export type UnavailableBrainDeleteCause = z.output<typeof UnavailableBrainDeleteCauseSchema>;

export const CheckBrainDeletionRequestSchema = z.strictObject({
  brainId: LocalBrainRecordIdSchema,
  hintCause: UnavailableBrainDeleteCauseSchema.optional(),
});
export type CheckBrainDeletionRequest = z.output<typeof CheckBrainDeletionRequestSchema>;

export const DeleteUnavailableBrainRequestSchema = z.strictObject({
  brainId: LocalBrainRecordIdSchema,
  expectedCause: UnavailableBrainDeleteCauseSchema,
});
export type DeleteUnavailableBrainRequest = z.output<typeof DeleteUnavailableBrainRequestSchema>;

const nonblank = z.string().refine((value) => value.trim().length > 0);
export const BRAIN_DELETION_CHECK_RESULTS = [
  z.strictObject({
    kind: z.literal('eligible'),
    brainId: LocalBrainRecordIdSchema,
    cause: UnavailableBrainDeleteCauseSchema,
    name: nonblank,
    confirmationValue: nonblank,
    lastKnownFolder: folder.nullable(),
  }),
  z.strictObject({ kind: z.literal('absent') }),
  z.strictObject({ kind: z.literal('recovered') }),
  z.strictObject({ kind: z.literal('unavailable'), message }),
] as const;

export const UnavailableBrainDeleteRefusalReasonSchema = z.enum([
  'stale-target',
  'in-use',
  'busy',
  'unanswered',
  'cloud-move-incomplete',
  'cloud-move-status-unknown',
  'not-on-this-computer',
  'not-deleted',
]);
export type UnavailableBrainDeleteRefusalReason = z.output<
  typeof UnavailableBrainDeleteRefusalReasonSchema
>;
export const UnavailableBrainDeletedSchema = z.strictObject({
  kind: z.literal('deleted'),
  ...WaitingPagesOutcomeSchema.shape,
});

export const BrainDeletedEventSchema = z.strictObject({
  kind: z.literal('brain-deleted'),
  brainId: LocalBrainRecordIdSchema,
  requestId: z.string().min(1).optional(),
});
export type BrainDeletedEvent = z.output<typeof BrainDeletedEventSchema>;
