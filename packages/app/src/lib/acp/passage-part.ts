import type {
  AttachmentPart,
  AttachmentSource,
} from '@inkeep/openknowledge-core/acp/thread-protocol';

export type PassageAttachment = Extract<AttachmentPart, { kind: 'blob' }> & {
  readonly textPayload: true;
  readonly source: AttachmentSource;
};

export function isPassageAttachment(part: AttachmentPart): part is PassageAttachment {
  return part.kind === 'blob' && part.textPayload && part.source !== undefined;
}
