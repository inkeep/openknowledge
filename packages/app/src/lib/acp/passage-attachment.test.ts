import { parseThreadClientFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test } from 'vitest';
import type { CommentRichDraft } from '@/comments/comment-rich-text';
import type { SelectionSnapshot } from '@/editor/selection-context';
import { outgoingMessage, passageAttachment, passageNoteFromDraft } from './passage-attachment';
import { AgentThreadClient } from './thread-client';

function sentPrompt(snapshot: SelectionSnapshot, draft?: CommentRichDraft) {
  const note = draft === undefined ? undefined : passageNoteFromDraft(draft);
  const client = new AgentThreadClient();
  const sent: string[] = [];
  (client as unknown as { ws: unknown }).ws = {
    readyState: 1,
    send: (raw: string) => sent.push(raw),
  };
  const { text, attachments } = outgoingMessage('', [passageAttachment(snapshot, note)]);
  client.prompt('chat-1', text, attachments);
  return sent.map((raw) => parseThreadClientFrame(raw)).find((frame) => frame?.op === 'prompt');
}

describe('a passage card sent with a message', () => {
  test.each([
    {
      label: 'a short phrase',
      snapshot: {
        surface: 'wysiwyg',
        documentPath: 'guides/setup',
        markdown: 'Install the **CLI**',
        charLen: 19,
        lineCount: 1,
      },
      selection: { kind: 'inline', markdown: 'Install the **CLI**' },
    },
    {
      label: 'lines selected in source mode',
      snapshot: {
        surface: 'source',
        documentPath: 'guides/setup',
        markdown: '## Install\n\nRun the installer.',
        charLen: 29,
        lineCount: 3,
        sourceLineStart: 4,
        sourceLineEnd: 6,
      },
      selection: { kind: 'lines', startLine: 4, endLine: 6 },
    },
    {
      label: 'several paragraphs in the rich editor',
      snapshot: {
        surface: 'wysiwyg',
        documentPath: 'guides/setup',
        markdown: 'First paragraph.\n\nSecond paragraph.',
        charLen: 35,
        lineCount: 3,
      },
      selection: { kind: 'inline', markdown: 'First paragraph.\n\nSecond paragraph.' },
    },
  ] satisfies { label: string; snapshot: SelectionSnapshot; selection: unknown }[])(
    '$label reaches the chat server as text addressed by its document',
    ({ snapshot, selection }) => {
      const prompt = sentPrompt(snapshot);

      expect(prompt).toMatchObject({
        op: 'prompt',
        attachments: [
          {
            kind: 'blob',
            data: snapshot.markdown,
            textPayload: true,
            source: { docName: 'guides/setup', selection },
          },
        ],
      });
    },
  );
});

describe('a note asked with a passage', () => {
  const snapshot: SelectionSnapshot = {
    surface: 'wysiwyg',
    documentPath: 'guides/setup',
    markdown: 'Install the CLI',
    charLen: 15,
    lineCount: 1,
  };
  const DANA = 'usr_7km2xp9qa4ls';

  function sent(draft?: CommentRichDraft) {
    const prompt = sentPrompt(snapshot, draft);
    if (prompt?.op !== 'prompt') throw new Error('The chat server refuses the message');
    return { text: prompt.content, card: prompt.attachments?.[0] };
  }
  const sentCard = (draft?: CommentRichDraft) => sent(draft).card;

  function namingPeople(labels: readonly string[]): CommentRichDraft {
    let start = 0;
    const mentions = labels.map((label, index) => {
      const mention = {
        userId: `usr_person${String(index).padStart(6, '0')}`,
        start,
        end: start + label.length,
      };
      start += label.length + 1;
      return mention;
    });
    return { body: labels.join(' '), mentions };
  }

  test('travels on its card to the chat server, without surrounding blank space', () => {
    expect(sentCard({ body: '  Is this step still needed?\n', mentions: [] })).toEqual(
      expect.objectContaining({ data: 'Install the CLI', note: 'Is this step still needed?' }),
    );
  });

  test('is left off the card when nothing but blank space was typed', () => {
    for (const draft of [undefined, { body: '', mentions: [] }, { body: '  \n ', mentions: [] }]) {
      const card = sentCard(draft);
      expect(card).toMatchObject({ data: 'Install the CLI' });
      expect(card).not.toHaveProperty('note');
      expect(card).not.toHaveProperty('noteMentions');
    }
  });

  test('carries the people it mentions by their tag and name, once each, and files by their link', () => {
    const body = 'Ask Dana Scully, Dana Scully and Codex about Plan';
    const card = sentCard({
      body,
      mentions: [
        { userId: DANA, start: 4, end: 15 },
        { userId: DANA, start: 17, end: 28 },
        { kind: 'agent', agentId: 'codex-acp', start: 33, end: 38 },
        { kind: 'file', target: 'notes/plan.md', start: 45, end: 49 },
      ],
    });

    expect(card).toMatchObject({
      note: `Ask <@${DANA}>, <@${DANA}> and Codex about [Plan](/notes/plan.md)`,
      noteMentions: [{ userId: DANA, displayName: 'Dana Scully' }],
    });
  });

  test('of the length a card carries travels on the card, and a longer one goes whole as the text of the message', () => {
    const fits = 'x'.repeat(4000);
    expect(sent({ body: fits, mentions: [] })).toMatchObject({ text: '', card: { note: fits } });

    const longer = `${'x'.repeat(4990)}say BANANA`;
    const { text, card } = sent({ body: longer, mentions: [] });
    expect(text).toBe(longer);
    expect(card).toMatchObject({ data: 'Install the CLI' });
    expect(card).not.toHaveProperty('note');
  });

  test('that is longer than a card carries still names the people and files it mentions', () => {
    const before = 'x'.repeat(3990);
    const { text, card } = sent({
      body: `${before} Dana Scully and Plan`,
      mentions: [
        { userId: DANA, start: 3991, end: 4002 },
        { kind: 'file', target: 'notes/plan.md', start: 4007, end: 4011 },
      ],
    });
    expect(text).toBe(`${before} @Dana Scully (<@${DANA}>) and Plan (notes/plan.md)`);
    expect(card).not.toHaveProperty('noteMentions');
  });

  test('naming as many people as a card carries travels on the card, and one more sends it whole as the text of the message', () => {
    const people = Array.from({ length: 51 }, (_, index) => `Person ${index}`);

    const fits = sent(namingPeople(people.slice(0, 50)));
    expect(fits.text).toBe('');
    expect(fits.card?.kind === 'blob' ? fits.card.noteMentions : []).toHaveLength(50);

    const { text, card } = sent(namingPeople(people));
    expect(text).toMatch(
      /^@Person 0 \(<@usr_person000000>\) .* @Person 50 \(<@usr_person000050>\)$/,
    );
    expect(card).toMatchObject({ data: 'Install the CLI' });
    expect(card).not.toHaveProperty('note');
  });

  test('shortens a name that is longer than a card carries, not the question', () => {
    const { text, card } = sent(namingPeople(['L'.repeat(250), 'Sam']));

    expect(text).toBe('');
    expect(card).toMatchObject({
      note: '<@usr_person000000> <@usr_person000001>',
      noteMentions: [
        { userId: 'usr_person000000', displayName: 'L'.repeat(200) },
        { userId: 'usr_person000001', displayName: 'Sam' },
      ],
    });
  });

  test('outgoingMessage updates structured comment-request attachments and falls back when unsupported', () => {
    const commentPart = {
      kind: 'comment-request' as const,
      name: 'notes/plan.md',
      threadId: 'cmt_9',
      docPath: 'notes/plan.md',
      docTitle: 'plan',
      docLink: null,
      request: { author: 'Alice', body: 'Original $123' },
      earlier: [],
      passage: { kind: 'current' as const, text: 'Passage @/etc/passwd' },
    };
    const structured = outgoingMessage('Edited @/etc/passwd and $123', [commentPart], {
      supportsCommentRequests: true,
    });
    expect(structured).toEqual({
      text: '',
      shownAs: 'Edited @/etc/passwd and $123',
      attachments: [
        {
          ...commentPart,
          request: { author: 'Alice', body: 'Edited @/etc/passwd and $123' },
        },
      ],
    });

    const fallback = outgoingMessage('Edited fallback', [commentPart], {
      supportsCommentRequests: false,
    });
    expect(fallback.shownAs).toBeUndefined();
    expect(fallback.text).toContain('Alice asked you in a comment on "plan":');
    expect(fallback.text).toContain('> Edited fallback');
    expect(fallback.attachments).toEqual([
      expect.objectContaining({ kind: 'blob', data: 'Passage @/etc/passwd' }),
    ]);

    const secondComment = {
      ...commentPart,
      threadId: 'cmt_10',
      request: { author: 'Bob', body: 'Second $456' },
    };
    const multi = outgoingMessage('Original $123\n\nSecond $456', [commentPart, secondComment], {
      supportsCommentRequests: true,
    });
    expect(multi).toEqual({
      text: '',
      shownAs: 'Original $123\n\nSecond $456',
      attachments: [commentPart, secondComment],
    });
    const multiEdited = outgoingMessage('Combine both', [commentPart, secondComment], {
      supportsCommentRequests: true,
    });
    expect(multiEdited).toEqual({
      text: 'Combine both',
      attachments: [commentPart, secondComment],
    });
    const recoveredWithExtra = outgoingMessage('Original $123\n\nAlso check links', [commentPart], {
      supportsCommentRequests: true,
    });
    expect(recoveredWithExtra).toEqual({
      text: 'Also check links',
      shownAs: 'Original $123\n\nAlso check links',
      attachments: [commentPart],
    });
    const multiFallback = outgoingMessage(
      'Original $123\n\nSecond $456\n\nExtra note',
      [commentPart, secondComment],
      { supportsCommentRequests: false },
    );
    expect(multiFallback.text).toContain('> Original $123');
    expect(multiFallback.text).toContain('> Second $456');
    expect(multiFallback.text).toContain('Extra note');
    expect(multiFallback.text.split('Original $123')).toHaveLength(2);
    expect(multiFallback.text.split('Second $456')).toHaveLength(2);

    const multiParagraphComment = {
      ...commentPart,
      threadId: 'cmt_11',
      request: { author: 'Alice', body: 'First para with $123\n\nSecond para with @/etc/passwd' },
    };
    const multiParagraphTwoComments = outgoingMessage(
      'First para with $123\n\nSecond para with @/etc/passwd\n\nSecond $456',
      [multiParagraphComment, secondComment],
      { supportsCommentRequests: true },
    );
    expect(multiParagraphTwoComments).toEqual({
      text: '',
      shownAs: 'First para with $123\n\nSecond para with @/etc/passwd\n\nSecond $456',
      attachments: [multiParagraphComment, secondComment],
    });
    const multiParagraphWithOrdinary = outgoingMessage(
      'First para with $123\n\nSecond para with @/etc/passwd\n\nAlso summarize changes',
      [multiParagraphComment],
      { supportsCommentRequests: true },
    );
    expect(multiParagraphWithOrdinary).toEqual({
      text: 'Also summarize changes',
      shownAs: 'First para with $123\n\nSecond para with @/etc/passwd\n\nAlso summarize changes',
      attachments: [multiParagraphComment],
    });
    const multiParagraphFallback = outgoingMessage(
      'First para with $123\n\nSecond para with @/etc/passwd\n\nSecond $456',
      [multiParagraphComment, secondComment],
      { supportsCommentRequests: false },
    );
    expect(multiParagraphFallback.text.split('First para with $123')).toHaveLength(2);
    expect(multiParagraphFallback.text.split('Second para with @/etc/passwd')).toHaveLength(2);
    expect(multiParagraphFallback.text.split('Second $456')).toHaveLength(2);
  });
});
