import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import type { Editor } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { AllSelection } from '@tiptap/pm/state';
import { expect, test } from 'vitest';
import { headlessEditor } from '../headless-editor.test-helper';
import { createHandlePaste } from './handle-paste';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

function emptyNote(): Editor {
  return headlessEditor({ content: mdManager.parse(''), extensions: sharedExtensions });
}

function pasteText(editor: Editor, text: string): boolean {
  const event = {
    clipboardData: {
      types: ['text/plain'],
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    },
  } as unknown as ClipboardEvent;
  return createHandlePaste({ mdManager })(editor.view, event);
}

const pasteImage = (editor: Editor, src: string) => pasteText(editor, `![shot](${src})`);

function imageSources(editor: Editor): unknown[] {
  const sources: unknown[] = [];
  editor.state.doc.forEach((block) => {
    const props = block.attrs.props as { src?: unknown } | undefined;
    sources.push(props?.src ?? block.type.name);
  });
  return sources;
}

test('images pasted one after another into an empty note all stay, in order, with a caret after the newest', () => {
  const editor = emptyNote();
  const pasted = [
    'https://img.test/one.png',
    'https://img.test/two.png',
    'https://img.test/three.png',
  ];

  for (const [index, src] of pasted.entries()) {
    expect(pasteImage(editor, src)).toBe(true);
    expect(imageSources(editor)).toEqual(pasted.slice(0, index + 1));
    expect(editor.state.selection).not.toBeInstanceOf(AllSelection);
    expect(editor.state.selection.from).toBe(editor.state.doc.content.size);
  }
});

test('a pasted wiki-embedded image counts as an image, so the next paste lands after it', () => {
  const editor = emptyNote();
  expect(pasteText(editor, '![one](https://img.test/one.png)\n\n![[two.png]]')).toBe(true);
  expect(editor.state.selection).not.toBeInstanceOf(AllSelection);
  expect(pasteImage(editor, 'https://img.test/three.png')).toBe(true);
  expect(imageSources(editor)).toEqual([
    'https://img.test/one.png',
    'two.png',
    'https://img.test/three.png',
  ]);
});

test('images pasted at the gap between two images stay there, in paste order', () => {
  const editor = emptyNote();
  pasteImage(editor, 'https://img.test/one.png');
  pasteImage(editor, 'https://img.test/two.png');
  const gap = editor.state.doc.child(0).nodeSize;
  editor.view.dispatch(editor.state.tr.setSelection(new GapCursor(editor.state.doc.resolve(gap))));
  expect(pasteImage(editor, 'https://img.test/three.png')).toBe(true);
  expect(pasteImage(editor, 'https://img.test/four.png')).toBe(true);
  expect(imageSources(editor)).toEqual([
    'https://img.test/one.png',
    'https://img.test/three.png',
    'https://img.test/four.png',
    'https://img.test/two.png',
  ]);
});
