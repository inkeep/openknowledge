import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import { describe, expect, test } from 'vitest';
import { headlessEditor } from '../headless-editor.test-helper';
import { createHandlePaste } from './handle-paste';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

function editorWith(md: string): Editor {
  return headlessEditor({ content: mdManager.parse(md), extensions: sharedExtensions });
}

function pasteMarkdown(editor: Editor, markdown: string): boolean {
  const event = {
    clipboardData: {
      types: ['text/plain'],
      getData: (type: string) => (type === 'text/plain' ? markdown : ''),
    },
  } as unknown as ClipboardEvent;
  return createHandlePaste({ mdManager })(editor.view, event);
}

function itemParaRange(doc: ProseMirrorNode, n: number): { start: number; end: number } {
  let i = 0;
  let found: { start: number; end: number } | null = null;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.type.name === 'listItem') {
      if (i === n) {
        const para = node.firstChild;
        const start = pos + 2;
        found = { start, end: start + (para ? para.content.size : 0) };
        return false;
      }
      i++;
    }
    return true;
  });
  if (!found) throw new Error(`listItem ${n} not found`);
  return found;
}

function setCaret(editor: Editor, pos: number): void {
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)));
}

function placeCaret(editor: Editor, item: number, at: 'start' | 'middle' | 'end'): void {
  const { start, end } = itemParaRange(editor.state.doc, item);
  setCaret(editor, at === 'start' ? start : at === 'end' ? end : Math.floor((start + end) / 2));
}

test.each([
  ['![Gull](gull.png)', '\n\n'],
  ['<img src="gull.png" />', '\n'],
])('pasting %s into a nested item keeps the following item at the same level', (picture, gap) => {
  const editor = editorWith('- Birds\n  - Shore\n  - Forest\n- Fish\n');
  placeCaret(editor, 1, 'end');
  pasteMarkdown(editor, picture);
  expect(mdManager.serialize(editor.getJSON())).toBe(
    `- Birds\n  - Shore${gap}    ${picture}\n\n  - Forest\n- Fish\n`,
  );
  editor.destroy();
});

test('pictures pasted together leave the next paragraph in the same numbered step', () => {
  const editor = editorWith('1. Fold\n\n   Press firmly\n\n2. Cut\n');
  placeCaret(editor, 0, 'end');
  pasteMarkdown(editor, '![Front](a.png)\n\n![[b.png]]');
  expect(mdManager.serialize(editor.getJSON())).toBe(
    '1. Fold\n\n   ![Front](a.png)\n\n   ![[b.png]]\n\n\n   Press firmly\n\n2. Cut\n',
  );
  editor.destroy();
});

const LIST = '- alpha\n- beta\n- gamma\n';
const HEADING_THEN_LIST = '## Section\n\n- one\n- two\n';
const LIST_THEN_HEADING = '- one\n- two\n\n## Section\n';
const TWO_HEADINGS = '## A\n\n## B\n';

describe('blocks pasted inside a list land beside it, a list among them joins it, and the caret ends behind them', () => {
  test.each([
    {
      payload: 'a heading and a list',
      markdown: HEADING_THEN_LIST,
      firstStart: '## Section\n\n- one\n- two\n- alpha\n- beta\n- gamma\n',
      firstMiddle: '- al\n\n## Section\n\n- one\n- two\n- pha\n- beta\n- gamma\n',
      firstEnd: '- alpha\n\n## Section\n\n- one\n- two\n- beta\n- gamma\n',
      secondMiddle: '- alpha\n- be\n\n## Section\n\n- one\n- two\n- ta\n- gamma\n',
      lastEnd: '- alpha\n- beta\n- gamma\n\n## Section\n\n- one\n- two\n',
    },
    {
      payload: 'a list and a heading',
      markdown: LIST_THEN_HEADING,
      firstStart: '- one\n- two\n\n## Section\n\n- alpha\n- beta\n- gamma\n',
      firstMiddle: '- al\n- one\n- two\n\n## Section\n\n- pha\n- beta\n- gamma\n',
      firstEnd: '- alpha\n- one\n- two\n\n## Section\n\n- beta\n- gamma\n',
      secondMiddle: '- alpha\n- be\n- one\n- two\n\n## Section\n\n- ta\n- gamma\n',
      lastEnd: '- alpha\n- beta\n- gamma\n- one\n- two\n\n## Section\n',
    },
    {
      payload: 'two headings',
      markdown: TWO_HEADINGS,
      firstStart: '## A\n\n## B\n\n- alpha\n- beta\n- gamma\n',
      firstMiddle: '- al\n\n## A\n\n## B\n\n- pha\n- beta\n- gamma\n',
      firstEnd: '- alpha\n\n## A\n\n## B\n\n- beta\n- gamma\n',
      secondMiddle: '- alpha\n- be\n\n## A\n\n## B\n\n- ta\n- gamma\n',
      lastEnd: '- alpha\n- beta\n- gamma\n\n## A\n\n## B\n',
    },
  ])('$payload', ({ markdown, firstStart, firstMiddle, firstEnd, secondMiddle, lastEnd }) => {
    for (const [item, at, expected] of [
      [0, 'start', firstStart],
      [0, 'middle', firstMiddle],
      [0, 'end', firstEnd],
      [1, 'middle', secondMiddle],
      [2, 'end', lastEnd],
    ] as const) {
      const editor = editorWith(LIST);
      placeCaret(editor, item, at);

      expect(pasteMarkdown(editor, markdown)).toBe(true);
      expect
        .soft(mdManager.serialize(editor.getJSON()), `caret at the ${at} of item ${item + 1}`)
        .toBe(expected);
      const { parent, parentOffset } = editor.state.selection.$from;
      const lastWord = markdown.trimEnd().split(' ').at(-1);
      expect.soft([parent.textContent, parentOffset]).toEqual([lastWord, parent.content.size]);
    }
  });

  test('a sentence before a list lands beside it too', () => {
    const editor = editorWith(LIST);
    placeCaret(editor, 0, 'middle');

    expect(pasteMarkdown(editor, 'Intro\n\n- one\n- two\n')).toBe(true);
    expect(mdManager.serialize(editor.getJSON())).toBe(
      '- al\n\nIntro\n\n- one\n- two\n- pha\n- beta\n- gamma\n',
    );
  });

  test('inside a nested item they split both levels', () => {
    const editor = editorWith('- alpha\n  - child\n- beta\n');
    placeCaret(editor, 1, 'middle');

    expect(pasteMarkdown(editor, '## Section\n\n- one\n')).toBe(true);
    expect(mdManager.serialize(editor.getJSON())).toBe(
      '- alpha\n  - ch\n\n## Section\n\n- one\n- ild\n- beta\n',
    );
  });
});
