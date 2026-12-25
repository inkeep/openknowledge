import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { GFM } from '@lezer/markdown';
import { expect, test } from 'vitest';
import { buildDecorationsForRanges } from './view-plugin';

function drawn(doc: string): { struck: string[]; lines: Record<string, string[]> } {
  const state = EditorState.create({
    doc,
    extensions: [markdown({ base: markdownLanguage, extensions: [GFM] })],
  });
  const struck: string[] = [];
  const lines: Record<string, string[]> = {};
  const cursor = buildDecorationsForRanges(state, [{ from: 0, to: state.doc.length }]).iter();
  for (; cursor.value; cursor.next()) {
    const name = String(cursor.value.spec.class).replace(/^cm-/, '');
    if (cursor.from < cursor.to) struck.push(state.doc.sliceString(cursor.from, cursor.to));
    else lines[name] = [...(lines[name] ?? []), state.doc.lineAt(cursor.from).text];
  }
  return { struck, lines };
}

test.each([
  { text: 'a ~~struck~~ b and ~~two~~', struck: ['struck', 'two'] },
  { text: '- buy ~~milk~~ and eggs', struck: ['milk'] },
  { text: '~~ padded ~~ and plain', struck: [] },
])('"$text" strikes $struck, without the tildes', ({ text, struck }) => {
  expect(drawn(text).struck).toEqual(struck);
});

test('every line of a list, a table and a code block is drawn as one, fences and prose are not', () => {
  const { lines } = drawn(
    [
      'a pipe | in prose',
      '',
      '- outer',
      '  - inner',
      '',
      '1. first',
      '',
      '- [ ] todo',
      '',
      '| a | b |',
      '| - | - |',
      '| 1 | 2 |',
      '',
      '```js',
      'a',
      'b',
      '```',
      '',
      '```',
      '```',
    ].join('\n'),
  );

  expect(lines).toEqual({
    'list-item': ['- outer', '  - inner', '1. first', '- [ ] todo'],
    'table-header': ['| a | b |'],
    'table-row': ['| - | - |', '| 1 | 2 |'],
    'fenced-code-line': ['a', 'b'],
  });
});

test.each([
  { fences: 'plain fences', open: '---', close: '---', lists: ['- body'] },
  { fences: 'a blank after the opening fence', open: '--- ', close: '---', lists: ['- body'] },
  { fences: 'a blank after the closing fence', open: '---', close: '--- ', lists: ['- body'] },
  {
    fences: 'a blank before the opening fence, which makes it no fence',
    open: ' ---',
    close: '---',
    lists: ['  - tag', '- body'],
  },
])('a list in the properties is left alone with $fences', ({ open, close, lists }) => {
  expect(drawn(`${open}\ntags:\n  - tag\n${close}\n- body\n`).lines['list-item']).toEqual(lists);
});
