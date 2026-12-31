import * as z from 'zod';
import { CREATE_NEW_BRAIN_FAILURE_REASONS } from '../constants/create-new-brain-reason.ts';
import { ALL_EDITOR_IDS } from '../constants/editors.ts';
import {
  BrainIdentitySchema,
  CloudBrainIdentitySchema,
  DeviceBrainIdSchema,
} from '../names/schemas.ts';
import { NameSchema } from '../schemas/api/name.ts';
import {
  BRAIN_DELETION_CHECK_RESULTS,
  BrainDeletedSchema,
  BrainDeleteRefusalSchema,
  BrainDeleteRequestSchema,
  CheckBrainDeletionRequestSchema,
  DeleteUnavailableBrainRequestSchema,
  LocalBrainRecordIdSchema,
  UnavailableBrainDeletedSchema,
  UnavailableBrainDeleteRefusalReasonSchema,
} from '../schemas/local-brain-deletion.ts';
import {
  conversionNoticeFields,
  LocalImportProgressSchema,
  openRefusalDetails,
} from '../schemas/local-import-progress.ts';

export const HOLD_TYPING_FOR_MOVE = 'ok:hold-typing-for-move';
export const MOVE_TO_CLOUD_ENDED = 'ok:move-to-cloud-ended';

export const WaiterIdSchema = z.string().min(1);

export const LocalServerOriginSchema = z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);

export const ImportProgressSchema = LocalImportProgressSchema;
export type ImportProgress = z.output<typeof ImportProgressSchema>;

const message = z.string().min(1);
const folder = z.string().min(1);

export const BrainOpenFailureSchema = z.union([
  z.object({ kind: z.literal('held-by-another-app'), message, canStopHolder: z.boolean() }),
  z.object({
    kind: z.literal('cannot-open'),
    message: message.nullable(),
    retryable: z.literal(false).optional(),
    openElsewhere: z.object({ holderFolder: folder.optional() }).optional(),
    ...openRefusalDetails[0],
  }),
  z.object({
    kind: z.literal('cannot-open'),
    message: message.nullable(),
    retryable: z.never().optional(),
    openElsewhere: z.never().optional(),
    ...openRefusalDetails[1],
  }),
  z.object({ kind: z.literal('folder-not-found'), folder }),
  z.object({
    kind: z.literal('not-on-this-computer'),
    reason: z.literal('absent').optional(),
    message,
  }),
  z.object({ kind: z.literal('could-not-start'), message }),
  z.object({ kind: z.literal('moved-to-cloud'), conversion: z.object(conversionNoticeFields) }),
  z.object({ kind: z.literal('background-process-needs-you') }),
]);
export type BrainOpenFailure = z.output<typeof BrainOpenFailureSchema>;

const ready = { kind: z.literal('ready'), origin: LocalServerOriginSchema };
const failed = z.object({ kind: z.literal('failed'), failure: BrainOpenFailureSchema });
const stoppedWaiting = z.object({ kind: z.literal('stopped-waiting') });
const readyAsNewBrain = z.object({ ...ready, brainId: DeviceBrainIdSchema });

export const BrainOpenRequestSchema = z.strictObject({
  waiterId: WaiterIdSchema,
  brainId: DeviceBrainIdSchema,
  stopHolder: z.literal(true).optional(),
});
export type BrainOpenRequest = z.output<typeof BrainOpenRequestSchema>;

export const BrainOpenAnswerSchema = z.discriminatedUnion('kind', [
  z.object(ready),
  failed,
  stoppedWaiting,
]);
export type BrainOpenAnswer = z.output<typeof BrainOpenAnswerSchema>;

export const OpenWaitRequestSchema = z.strictObject({ waiterId: WaiterIdSchema });
export type OpenWaitRequest = z.output<typeof OpenWaitRequestSchema>;

const folderBrowse = {
  waiterId: WaiterIdSchema,
  startAt: folder.optional(),
  selection: z.never().optional(),
};
const folderConfirm = {
  waiterId: WaiterIdSchema,
  startAt: z.never().optional(),
  selection: z.strictObject({ id: z.string().min(1), initialName: NameSchema.optional() }),
};

export const FolderOpenRequestSchema = z.union([
  z.strictObject(folderBrowse),
  z.strictObject(folderConfirm),
]);
export type FolderOpenRequest = z.output<typeof FolderOpenRequestSchema>;

export const FolderOpenAnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('selected'), id: z.string().min(1), folder }),
  z.object({ kind: z.literal('dismissed') }),
  z.object({ kind: z.literal('brain'), brain: BrainIdentitySchema, enclosing: z.boolean() }),
  z.object({ kind: z.literal('needs-sign-in'), folder, brain: CloudBrainIdentitySchema }),
  readyAsNewBrain,
  failed,
  stoppedWaiting,
]);
export type FolderOpenAnswer = z.output<typeof FolderOpenAnswerSchema>;

export const CREATE_FROM_FOLDER_REFUSALS = [
  'folder-gone',
  'folder-in-use',
  'folder-not-supported',
  'folder-unreadable',
  'brain-already-made',
  'brain-gone',
  'git-branches',
  'sign-in',
  'no-permission',
  'update-app',
  'try-again',
] as const;
export type CreateFromFolderRefusal = (typeof CREATE_FROM_FOLDER_REFUSALS)[number];

export const CreateFromFolderRequestSchema = z.strictObject({
  waiterId: WaiterIdSchema,
  selection: z.strictObject({ id: z.string().min(1) }),
  name: NameSchema,
  workspaceId: z.string().min(1),
  uploadConsent: z.boolean(),
  approvalId: z.string().min(1).optional(),
});
export type CreateFromFolderRequest = z.output<typeof CreateFromFolderRequestSchema>;

export const CreateFromFolderAnswerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('consent-needed'),
    approvalId: z.string().min(1).optional(),
    files: z.number().int().min(0),
    bytes: z.number().int().min(0),
    countComplete: z.boolean(),
  }),
  z.object({ kind: z.literal('created'), brain: CloudBrainIdentitySchema }),
  z.object({ kind: z.literal('refused'), reason: z.enum(CREATE_FROM_FOLDER_REFUSALS) }),
  z.object({
    kind: z.literal('made-not-syncing'),
    reason: z.enum(CREATE_FROM_FOLDER_REFUSALS),
    needsApproval: z.boolean().optional(),
  }),
  failed,
  stoppedWaiting,
]);
export type CreateFromFolderAnswer = z.output<typeof CreateFromFolderAnswerSchema>;

export const BrainCreateRequestSchema = z.strictObject({
  waiterId: WaiterIdSchema,
  parent: folder,
  name: z.string().min(1),
  initialName: NameSchema,
  editors: z.array(z.enum(ALL_EDITOR_IDS)),
});
export type BrainCreateRequest = z.output<typeof BrainCreateRequestSchema>;

export const BrainCreateAnswerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('create-failed'),
    reason: z.enum(CREATE_NEW_BRAIN_FAILURE_REASONS),
    message,
  }),
  readyAsNewBrain,
  failed,
  stoppedWaiting,
]);
export type BrainCreateAnswer = z.output<typeof BrainCreateAnswerSchema>;

export const BrainCreateCheckRequestSchema = BrainCreateRequestSchema.pick({
  parent: true,
  name: true,
});
export type BrainCreateCheckRequest = z.output<typeof BrainCreateCheckRequestSchema>;

export const BrainCreateCheckAnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('free') }),
  z.object({ kind: z.literal('invalid-args') }),
  z.object({ kind: z.literal('nested-project'), brain: BrainIdentitySchema, folder }),
  z.object({ kind: z.literal('unsafe-location') }),
  z.object({ kind: z.literal('discovery-failed') }),
  z.object({ kind: z.literal('target-not-empty') }),
]);
export type BrainCreateCheckAnswer = z.output<typeof BrainCreateCheckAnswerSchema>;

export const BrainFolderRevealRequestSchema = z.strictObject({ brainId: DeviceBrainIdSchema });
export type BrainFolderRevealRequest = z.output<typeof BrainFolderRevealRequestSchema>;

export const BrainFolderRevealAnswerSchema = z.enum(['revealed', 'not-found']);
export type BrainFolderRevealAnswer = z.output<typeof BrainFolderRevealAnswerSchema>;

const updateRequired = z.strictObject({ reason: z.literal('host-update-required') });
const transportError = z.strictObject({ kind: z.literal('error'), message });

export const CheckBrainDeletionAnswerSchema = z.discriminatedUnion('kind', [
  ...BRAIN_DELETION_CHECK_RESULTS,
  z.strictObject({ kind: z.literal('in-use'), otherWindow: z.boolean() }),
  z.strictObject({ kind: z.literal('refused'), ...updateRequired.shape }),
  transportError,
]);
export type CheckBrainDeletionAnswer = z.output<typeof CheckBrainDeletionAnswerSchema>;

export const DeleteUnavailableBrainAnswerSchema = z.discriminatedUnion('kind', [
  UnavailableBrainDeletedSchema,
  z.strictObject({
    kind: z.literal('refused'),
    refusal: z.discriminatedUnion('reason', [
      z.strictObject({ reason: UnavailableBrainDeleteRefusalReasonSchema.exclude(['in-use']) }),
      z.strictObject({ reason: z.literal('in-use'), otherWindow: z.boolean() }),
      updateRequired,
    ]),
  }),
  transportError,
]);
export type DeleteUnavailableBrainAnswer = z.output<typeof DeleteUnavailableBrainAnswerSchema>;

export const DeleteOpenBrainRequestSchema = BrainDeleteRequestSchema.extend({
  confirmedFolder: folder,
});
export type DeleteOpenBrainRequest = z.output<typeof DeleteOpenBrainRequestSchema>;

export const DeleteOpenBrainAnswerSchema = z.discriminatedUnion('kind', [
  BrainDeletedSchema,
  z.strictObject({
    kind: z.literal('refused'),
    refusal: z.discriminatedUnion('reason', [
      ...BrainDeleteRefusalSchema.options,
      z.strictObject({ reason: z.literal('in-use'), otherWindow: z.boolean(), message }),
      z.strictObject({ reason: z.literal('unanswered') }),
      updateRequired,
    ]),
  }),
  transportError,
]);
export type DeleteOpenBrainAnswer = z.output<typeof DeleteOpenBrainAnswerSchema>;

export const BrainOpenEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('importing'), waiterId: WaiterIdSchema, folder }),
  z.object({
    kind: z.literal('progress'),
    waiterId: WaiterIdSchema,
    progress: ImportProgressSchema,
  }),
  z.object({
    kind: z.literal('identified'),
    waiterId: WaiterIdSchema,
    brainId: DeviceBrainIdSchema,
  }),
]);
export type BrainOpenEvent = z.output<typeof BrainOpenEventSchema>;

export const LocalBrainsRequestSchema = z.union([
  z.strictObject({ kind: z.literal('open'), ...BrainOpenRequestSchema.shape }),
  z.strictObject({ kind: z.literal('leave'), ...OpenWaitRequestSchema.shape }),
  z.strictObject({ kind: z.literal('cancel'), ...OpenWaitRequestSchema.shape }),
  z.strictObject({ kind: z.literal('open-folder'), ...folderBrowse }),
  z.strictObject({ kind: z.literal('open-folder'), ...folderConfirm }),
  z.strictObject({ kind: z.literal('create-from-folder'), ...CreateFromFolderRequestSchema.shape }),
  z.strictObject({ kind: z.literal('create'), ...BrainCreateRequestSchema.shape }),
  z.strictObject({ kind: z.literal('check-create'), ...BrainCreateCheckRequestSchema.shape }),
  z.strictObject({ kind: z.literal('reveal-folder'), ...BrainFolderRevealRequestSchema.shape }),
  z.strictObject({ kind: z.literal('focus-other-window'), brainId: LocalBrainRecordIdSchema }),
  z.strictObject({
    kind: z.literal('check-deletion'),
    ...CheckBrainDeletionRequestSchema.shape,
  }),
  z.strictObject({
    kind: z.literal('delete-unavailable'),
    ...DeleteUnavailableBrainRequestSchema.shape,
  }),
  z.strictObject({ kind: z.literal('delete-open'), ...DeleteOpenBrainRequestSchema.shape }),
]);
export type LocalBrainsRequest = z.output<typeof LocalBrainsRequestSchema>;
export type LocalBrainsRequestInput = z.input<typeof LocalBrainsRequestSchema>;

export const LocalBrainsResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('open'), result: BrainOpenAnswerSchema }),
  z.object({ kind: z.literal('leave'), result: z.null() }),
  z.object({ kind: z.literal('cancel'), result: z.null() }),
  z.object({ kind: z.literal('open-folder'), result: FolderOpenAnswerSchema }),
  z.object({ kind: z.literal('create-from-folder'), result: CreateFromFolderAnswerSchema }),
  z.object({ kind: z.literal('create'), result: BrainCreateAnswerSchema }),
  z.object({ kind: z.literal('check-create'), result: BrainCreateCheckAnswerSchema }),
  z.object({ kind: z.literal('reveal-folder'), result: BrainFolderRevealAnswerSchema }),
  z.object({ kind: z.literal('focus-other-window'), result: z.null() }),
  z.object({
    kind: z.literal('check-deletion'),
    result: CheckBrainDeletionAnswerSchema,
  }),
  z.object({ kind: z.literal('delete-unavailable'), result: DeleteUnavailableBrainAnswerSchema }),
  z.object({ kind: z.literal('delete-open'), result: DeleteOpenBrainAnswerSchema }),
]);
export type LocalBrainsResult = z.output<typeof LocalBrainsResultSchema>;
