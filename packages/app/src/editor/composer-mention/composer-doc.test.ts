import { describe, expect, test } from 'vitest';
import { composerDocOf, readComposerPromptDoc } from './composer-doc';

describe('readComposerPromptDoc and composerDocOf', () => {
  test('replaces trigger-containing mention chips with numbered placeholders and matching refIndex while preserving typed text and indentation', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Replace ' },
            {
              type: 'composerMention',
              attrs: { path: '$old.md', label: '$old', mentionKind: 'file' },
            },
            { type: 'text', text: ' with ' },
            {
              type: 'composerMention',
              attrs: { path: '$new.md', label: '$new', mentionKind: 'file' },
            },
            { type: 'text', text: ' inside ' },
            {
              type: 'composerMention',
              attrs: { path: 'team$west', label: 'team$west', mentionKind: 'folder' },
            },
            { type: 'text', text: ' and keep ' },
            {
              type: 'composerMention',
              attrs: { path: '$old.md', label: '$old', mentionKind: 'file' },
            },
            { type: 'text', text: ' beside ' },
            {
              type: 'composerMention',
              attrs: { path: 'notes/plain.md', label: 'plain', mentionKind: 'file' },
            },
          ],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '    indented: @$literal/keep' }],
        },
      ],
    };

    const result = readComposerPromptDoc(doc);
    expect(result.displayInstruction).toBe(
      'Replace @$old.md with @$new.md inside @team$west and keep @$old.md beside @notes/plain.md\n    indented: @$literal/keep',
    );
    expect(result.titleHint).toBe(result.displayInstruction);
    expect(result.instruction).toBe(
      'Replace [attached file 1] with [attached file 2] inside [attached folder 3] and keep [attached file 1] beside @notes/plain.md\n    indented: @$literal/keep',
    );
    expect(result.attachments).toEqual([
      { kind: 'project-file', path: '$old.md', name: '$old', refIndex: 1 },
      { kind: 'project-file', path: '$new.md', name: '$new', refIndex: 2 },
      { kind: 'folder', path: 'team$west', name: 'team$west', refIndex: 3 },
      { kind: 'project-file', path: 'notes/plain.md', name: 'plain' },
    ]);

    const restored = composerDocOf(result.displayInstruction, result.attachments);
    const resent = readComposerPromptDoc(restored);
    expect(resent.instruction).toBe(result.instruction);
    expect(resent.titleHint).toBe(result.displayInstruction);
    expect(resent.attachments).toEqual([
      { kind: 'project-file', path: '$old.md', name: '$old', refIndex: 1 },
      { kind: 'project-file', path: '$new.md', name: '$new', refIndex: 2 },
      { kind: 'folder', path: 'team$west', name: 'team$west', refIndex: 3 },
    ]);
  });
});
