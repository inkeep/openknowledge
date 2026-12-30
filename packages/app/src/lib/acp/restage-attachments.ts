import {
  type AttachmentPart,
  isChatAttachmentDraftId,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ChatAttachmentRefusal,
  ChatAttachmentRequest,
  ChatAttachmentResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { getBrainScopeSignal } from '@/lib/brain-scope';

export interface AttachmentBridge {
  dispatch(request: ChatAttachmentRequest): Promise<ChatAttachmentResult>;
}

export type RestageFailure = ChatAttachmentRefusal | 'changed' | 'unavailable';

export type RestagedAttachmentsFailure =
  | { readonly kind: 'failed'; readonly name: null; readonly reason: RestageFailure }
  | {
      readonly kind: 'failed';
      readonly name: string;
      readonly reason: RestageFailure;
      readonly part: AttachmentPart;
    };

export type RestagedAttachments =
  | { readonly kind: 'kept'; readonly attachments: readonly AttachmentPart[] | undefined }
  | {
      readonly kind: 'restaged';
      readonly attachments: readonly AttachmentPart[];
      readonly attachmentDraftId: string;
    }
  | RestagedAttachmentsFailure;

export function unsentFilesOwner(threadId: string): string {
  return `unsent:${threadId}`;
}

function digestOf(path: string, separator: '/' | '\\'): string | undefined {
  return path
    .split(separator)
    .at(-2)
    ?.match(/^[0-9a-f]{64}(?=-|$)/)?.[0];
}

export function stagedCopyPath(
  part: AttachmentPart,
  separator: '/' | '\\',
  destinationId?: string,
): string | undefined {
  if (!('path' in part) || part.path === undefined) return undefined;
  const draftId = part.path.split(separator).at(-3);
  if (draftId === undefined || draftId === destinationId || !isChatAttachmentDraftId(draftId))
    return undefined;
  return digestOf(part.path, separator) === undefined ? undefined : part.path;
}

export async function restageAttachments(
  attachments: readonly AttachmentPart[] | undefined,
  bridge: AttachmentBridge | undefined,
  separator: '/' | '\\',
  destination?: { readonly draftId: string | undefined },
): Promise<RestagedAttachments> {
  const stagedPath = (part: AttachmentPart) =>
    stagedCopyPath(part, separator, destination?.draftId);
  if (
    attachments === undefined ||
    bridge === undefined ||
    !attachments.some((part) => stagedPath(part) !== undefined)
  )
    return { kind: 'kept', attachments };
  const scope = getBrainScopeSignal();
  let draftId = destination?.draftId;
  if (destination === undefined) {
    const draft = await bridge.dispatch({ kind: 'create' }).catch(() => null);
    if (scope.aborted || draft?.ok !== true || draft.kind !== 'create')
      return {
        kind: 'failed',
        name: null,
        reason: draft?.ok === false ? draft.reason : 'unavailable',
      };
    draftId = draft.draftId;
  }
  if (draftId === undefined) return { kind: 'failed', name: null, reason: 'unavailable' };
  const restaged: AttachmentPart[] = [];
  for (const part of attachments) {
    const path = stagedPath(part);
    if (part.kind === 'comment-request' || path === undefined) {
      restaged.push(part);
      continue;
    }
    const staged = await bridge.dispatch({ kind: 'stage-path', draftId, path }).catch(() => null);
    if (scope.aborted) return { kind: 'failed', name: part.name, reason: 'unavailable', part };
    const attached = digestOf(path, separator);
    if (
      staged === null ||
      !staged.ok ||
      staged.kind !== 'stage' ||
      (attached !== undefined && digestOf(staged.path, separator) !== attached)
    ) {
      if (destination === undefined)
        await bridge.dispatch({ kind: 'discard', draftId }).catch(() => null);
      const reason: RestageFailure =
        staged === null
          ? 'unavailable'
          : !staged.ok
            ? staged.reason
            : staged.kind !== 'stage'
              ? 'unavailable'
              : 'changed';
      return { kind: 'failed', name: part.name, reason, part };
    }
    restaged.push({ ...part, path: staged.path });
  }
  return { kind: 'restaged', attachments: restaged, attachmentDraftId: draftId };
}
