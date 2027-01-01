import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import type { Editor } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { headlessEditor } from '../headless-editor.test-helper';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

function open(source: string): Editor {
  return headlessEditor({ content: markdown.parse(source), extensions: sharedExtensions });
}

function positionOf(editor: Editor, nodeName: string): number {
  let position: number | undefined;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === nodeName) position ??= pos;
  });
  if (position === undefined) throw new Error(`No ${nodeName} on the page`);
  return position;
}

const saved = (editor: Editor) => markdown.serialize(editor.getJSON());

describe.each([
  { nodeName: 'wikiLink', source: '[[Alpha]]', betweenLetters: 'Y[[Alpha]]**X**' },
  { nodeName: 'image', source: '![pic](pic.png)', betweenLetters: 'Y**![pic](pic.png)X**' },
])('bold on a $nodeName in the saved page', ({ nodeName, source, betweenLetters }) => {
  test('stays through typing on both sides and Enter after it', () => {
    const editor = open(`lead **${source}** trail\n`);

    editor.commands.insertContentAt(positionOf(editor, nodeName) + 1, { type: 'text', text: 'X' });
    editor.commands.insertContentAt(positionOf(editor, nodeName), { type: 'text', text: 'Y' });
    expect(saved(editor)).toBe(`lead ${betweenLetters} trail\n`);

    editor
      .chain()
      .setTextSelection(positionOf(editor, nodeName) + 1)
      .splitBlock()
      .run();
    expect(saved(editor)).toBe(`lead Y**${source}**\n\n**X** trail\n`);
  });

  test('goes on and off with the node selected', () => {
    const editor = open(`lead ${source} trail\n`);
    editor.commands.setNodeSelection(positionOf(editor, nodeName));

    expect(editor.commands.toggleBold()).toBe(true);
    expect(saved(editor)).toBe(`lead **${source}** trail\n`);

    editor.commands.setNodeSelection(positionOf(editor, nodeName));
    expect(editor.commands.toggleBold()).toBe(true);
    expect(saved(editor)).toBe(`lead ${source} trail\n`);
  });
});
