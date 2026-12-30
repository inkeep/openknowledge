import {
  type AttachmentPart,
  type AttachmentSource,
  isValidPassageNote,
  isValidPassageNoteMentions,
  PASSAGE_NOTE_MAX_NAME_LENGTH,
  type PassageNoteMention,
  passageNoteText,
  THREAD_DOCUMENT_PATH,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type CommentMention,
  passageNoteForAgent,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import type { CommentRichDraft } from '@/comments/comment-rich-text';
import {
  type SelectionSnapshot,
  selectionChipLabel,
  selectionSnapshotToCompose,
} from '@/editor/selection-context';
import { pageTitleOf } from '@/lib/listed-entry';

export type PassageAttachment = Extract<AttachmentPart, { kind: 'blob' }> & {
  readonly textPayload: true;
  readonly source: AttachmentSource;
};

export interface PassageNote {
  readonly text: string;
  readonly mentions: readonly PassageNoteMention[];
}

type NoteMention = Exclude<CommentMention, { kind: 'agent' }>;

export function passageNoteFromDraft({
  body,
  mentions,
}: CommentRichDraft): PassageNote | undefined {
  const noteMentions = mentions.filter(
    (mention): mention is NoteMention => !('kind' in mention && mention.kind === 'agent'),
  );
  const text = serializeCommentDraft(body, noteMentions).trim();
  if (text === '') return undefined;
  const people = new Map<string, string>();
  for (const mention of noteMentions) {
    if (!('userId' in mention) || people.has(mention.userId)) continue;
    people.set(
      mention.userId,
      body.slice(mention.start, mention.end).slice(0, PASSAGE_NOTE_MAX_NAME_LENGTH),
    );
  }
  return {
    text,
    mentions: [...people].map(([userId, displayName]) => ({ userId, displayName })),
  };
}

export function passageAttachment(
  snapshot: SelectionSnapshot,
  note?: PassageNote,
): PassageAttachment {
  return {
    kind: 'blob',
    data: snapshot.markdown,
    textPayload: true,
    mimeType: 'text/markdown',
    name: selectionChipLabel(snapshot, snapshot.documentPath),
    source: {
      [THREAD_DOCUMENT_PATH]: snapshot.documentPath,
      selection: selectionSnapshotToCompose(snapshot),
    },
    ...(note === undefined ? {} : { note: note.text }),
    ...(note === undefined || note.mentions.length === 0 ? {} : { noteMentions: note.mentions }),
  };
}

export interface OutgoingMessage {
  readonly text: string;
  readonly attachments: readonly AttachmentPart[];
}

export function outgoingMessage(
  words: string,
  selected: readonly AttachmentPart[],
): OutgoingMessage {
  const paragraphs = words === '' ? [] : [words];
  const attachments = selected.map((part) => {
    if (part.kind !== 'blob' || part.note === undefined) return part;
    const { note, noteMentions = [], ...passage } = part;
    if (isValidPassageNote(note) && isValidPassageNoteMentions(noteMentions)) return part;
    paragraphs.push(passageNoteForAgent(note, noteMentions));
    return passage;
  });
  return { text: paragraphs.join('\n\n'), attachments };
}

export function commentPassageAttachment(documentPath: string, text: string): PassageAttachment {
  return {
    kind: 'blob',
    data: text,
    textPayload: true,
    mimeType: 'text/markdown',
    name: pageTitleOf(documentPath),
    source: { [THREAD_DOCUMENT_PATH]: documentPath, selection: { kind: 'anchor', markdown: text } },
  };
}

export function isPassageAttachment(part: AttachmentPart): part is PassageAttachment {
  return part.kind === 'blob' && part.textPayload && part.source !== undefined;
}

export function asksAboutPassage(part: AttachmentPart): part is PassageAttachment {
  return isPassageAttachment(part) && passageNoteText(part.note) !== undefined;
}
