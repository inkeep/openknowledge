import {
  type AttachmentPart,
  type AttachmentSource,
  isCommentRequestAttachment,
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
import { composeCommentRequestPrompt } from '@inkeep/openknowledge-core/handoff';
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
  readonly shownAs?: string;
  readonly attachments: readonly AttachmentPart[];
}

function stripUnchangedCommentParagraphs(
  words: string,
  commentBodies: readonly string[],
): { readonly matched: number; readonly remaining: string } {
  const remainingBodies = commentBodies
    .map((body) => body.replaceAll('\r\n', '\n').trim())
    .filter((body) => body !== '')
    .map((body) => ({ body, span: body.split('\n\n').length }));
  const paragraphs = words.replaceAll('\r\n', '\n').split('\n\n');
  const kept: string[] = [];
  let matched = 0;
  let index = 0;
  while (index < paragraphs.length) {
    let bestCandidate = -1;
    let bestSpan = 0;
    for (let candidateIndex = 0; candidateIndex < remainingBodies.length; candidateIndex += 1) {
      const candidate = remainingBodies[candidateIndex];
      if (candidate === undefined || candidate.span <= bestSpan) continue;
      if (index + candidate.span > paragraphs.length) continue;
      const slice = paragraphs
        .slice(index, index + candidate.span)
        .join('\n\n')
        .trim();
      if (slice === candidate.body) {
        bestCandidate = candidateIndex;
        bestSpan = candidate.span;
      }
    }
    if (bestCandidate !== -1) {
      remainingBodies.splice(bestCandidate, 1);
      matched += 1;
      index += bestSpan;
      continue;
    }
    const paragraph = paragraphs[index] ?? '';
    if (paragraph.trim() !== '') kept.push(paragraph);
    index += 1;
  }
  return { matched, remaining: kept.join('\n\n').trim() };
}

export function outgoingMessage(
  words: string,
  selected: readonly AttachmentPart[],
  options: { readonly supportsCommentRequests?: boolean } = {},
): OutgoingMessage {
  const commentRequests = selected.filter(isCommentRequestAttachment);
  if (commentRequests.length > 0) {
    const trimmedWords = words.trim();
    const commentBodies = commentRequests.map((part) => part.request.body);
    const { matched, remaining } = stripUnchangedCommentParagraphs(words, commentBodies);
    const isRecoveredWithExtras =
      matched > 0 &&
      remaining !== '' &&
      matched === commentBodies.filter((b) => b.trim() !== '').length;
    if (options.supportsCommentRequests !== false) {
      if (commentRequests.length === 1 && !isRecoveredWithExtras) {
        const updated = selected.map((part) => {
          if (isCommentRequestAttachment(part)) {
            return trimmedWords === ''
              ? part
              : { ...part, request: { ...part.request, body: words } };
          }
          return part;
        });
        const first = commentRequests[0];
        const shownAs =
          trimmedWords !== ''
            ? words
            : first !== undefined
              ? first.request.body || first.docTitle
              : '';
        return { text: '', shownAs, attachments: updated };
      }
      if (trimmedWords === '' || (matched > 0 && remaining === '')) {
        const shownAs =
          words ||
          commentBodies
            .map((body) => body.trim())
            .filter((body) => body !== '')
            .join('\n\n');
        return { text: '', shownAs, attachments: selected };
      }
      if (matched > 0) {
        return { text: remaining, shownAs: words, attachments: selected };
      }
      return { text: words, attachments: selected };
    }
    const paragraphs: string[] = [];
    const attachments: AttachmentPart[] = [];
    for (const part of selected) {
      if (isCommentRequestAttachment(part)) {
        const nextPart =
          commentRequests.length === 1 && !isRecoveredWithExtras && trimmedWords !== ''
            ? { ...part, request: { ...part.request, body: words } }
            : part;
        paragraphs.push(composeCommentRequestPrompt(nextPart));
        if (nextPart.passage.kind === 'current') {
          attachments.push(commentPassageAttachment(nextPart.docPath, nextPart.passage.text));
        }
        continue;
      }
      attachments.push(part);
    }
    if (matched > 0 && remaining !== '') {
      paragraphs.push(remaining);
    } else if (commentRequests.length > 1 && trimmedWords !== '' && matched === 0) {
      paragraphs.push(words);
    }
    return { text: paragraphs.join('\n\n'), attachments };
  }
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
