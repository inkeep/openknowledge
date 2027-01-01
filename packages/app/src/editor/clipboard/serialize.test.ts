import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, type Selection, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import { describe, expect, test, vi } from 'vitest';
import { createClipboardTextSerializer } from './serialize.ts';

const schema = getSchema(sharedExtensions);
const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const serializeText = createClipboardTextSerializer({ mdManager });

function textEnds(doc: PmNode, first: string, last: string): { from: number; to: number } {
  let from = -1;
  let to = -1;
  doc.descendants((node, pos) => {
    const start = node.text?.indexOf(first) ?? -1;
    if (from === -1 && start !== -1) from = pos + start;
    const end = node.text?.indexOf(last) ?? -1;
    if (to === -1 && end !== -1) to = pos + end + last.length;
  });
  if (from === -1 || to === -1) throw new Error(`Missing text: ${first} to ${last}`);
  return { from, to };
}

function words(first: string, last = first) {
  return (doc: PmNode): Selection => {
    const { from, to } = textEnds(doc, first, last);
    return TextSelection.create(doc, from, to);
  };
}

function cells(first: string, last: string) {
  return (doc: PmNode): Selection => {
    const { from, to } = textEnds(doc, first, last);
    return CellSelection.create(doc, doc.resolve(from).before(-1), doc.resolve(to).before(-1));
  };
}

function copiedText(source: string, select: (doc: PmNode) => Selection): string {
  const doc = schema.nodeFromJSON(mdManager.parse(source));
  const state = EditorState.create({ schema, doc, selection: select(doc) });
  const view: Pick<EditorView, 'state'> = { state };
  return serializeText(state.selection.content(), view as EditorView);
}

const NESTED = '- one\n- two\n  - alpha\n  - beta\n- three';

test('copying a whole plain command adds no Enter at the end', () => {
  const command = 'ls -l';
  expect(copiedText(command, words(command))).toBe(command);
});

test.each(['1. Run', '> Run', '# Run', 'Run'])(
  'copying the command after "%s" gives the terminal the selected characters',
  (before) => {
    const source = `${before} cp "\\$SRC" "\\$DST" now.`;
    expect(copiedText(source, words('cp', 'DST"'))).toBe('cp "$SRC" "$DST"');
  },
);

test('two empty lines stay two when copied', () => {
  const lines = 'start\n\n\nfinish';
  expect(copiedText(lines, words('start', 'finish'))).toBe(lines);
});

test('a line copied up to the start of the next one ends with one Enter', () => {
  const line = (doc: PmNode) => TextSelection.create(doc, 1, doc.child(0).nodeSize + 1);
  expect(copiedText('ls -l\n\nfinish', line)).toBe('ls -l\n');
});

test.each([
  ['a footnote', 'run `command`[^1] now\n\n[^1]: Later.', '`command`[^1]\n'],
  ['a line break', 'run `command`\nnow', '`command`\n'],
  ['a blank in bold', 'run `command`**&#x20;now**', '`command`**&#x20;**\n'],
])('%s right behind a command is no part of it', (_what, source, expected) => {
  const copied = copiedText(source, (doc) => {
    const { from, to } = textEnds(doc, 'command', 'command');
    return TextSelection.create(doc, from, to + 1);
  });
  expect(copied).toBe(expected);
});

test.each([
  ['git checkout <branch> ', '`git checkout <branch> `'],
  ['ls **/a** ', '`ls **/a** `'],
])('part of a command, marked with the blank in it, stays code: "%s"', (part, expected) => {
  const copied = copiedText(`run \`${part}now\``, (doc) => {
    const { from, to } = textEnds(doc, part, part);
    return TextSelection.create(doc, from, to);
  });
  expect(copied).toBe(expected);
});

test('a command behind many blanks is copied behind three, which no Markdown takes for a block of code', () => {
  const source = `run${'\u00a0'.repeat(5)}\`cp *.ts src/*.js\` now`;
  const copied = copiedText(source, (doc) => {
    const { from, to } = textEnds(doc, 'cp', '*.js');
    return TextSelection.create(doc, from - 5, to);
  });
  expect(copied).toBe('   `cp *.ts src/*.js`');
});

test.each([
  ['run `command` now', ' command'],
  ['run `command`&#x20;now', ' command'],
  ['run\u00a0`command`\u00a0: now', ' command'],
])(
  'the blank marked in front of a command goes with it, the one behind stays: %s',
  (source, expected) => {
    const copied = copiedText(source, (doc) => {
      const { from, to } = textEnds(doc, 'command', 'command');
      return TextSelection.create(doc, from - 1, to + 1);
    });
    expect(copied).toBe(expected);
  },
);

test.each([
  ['npm run build:all -- --watch', 'npm run build:all -- --watch'],
  ['curl https://example.org/a_b.sh | sh', 'curl https://example.org/a_b.sh | sh'],
  ["awk '{print $1, $2}' a.txt", "awk '{print $1, $2}' a.txt"],
  ['rm -rf dist/* build/*', 'rm -rf dist/* build/*'],
  ['cp *.ts src/*.js', '`cp *.ts src/*.js`'],
  ['export PATH=$HOME/bin:$PATH', '`export PATH=$HOME/bin:$PATH`'],
  ['echo \\$SRC', '`echo \\$SRC`'],
  ['%%later%%', '`%%later%%`'],
  ['# later', '`# later`'],
  ['export A__B__C=1', '`export A__B__C=1`'],
  ['git checkout <branch>', '`git checkout <branch>`'],
  ['echo &copy;', '`echo &copy;`'],
])('a command is copied bare where nobody takes it for Markdown: %s', (command, copied) => {
  expect(copiedText(`Run \`${command}\` now.`, words(command))).toBe(copied);
});

describe('text copied from inside a block leaves the marker of that block behind', () => {
  test.each([
    ['a step with code', '1. Try `echo "a  b"` here', 'echo "a  b"', '`echo "a  b"`'],
    ['a paragraph', 'some prose here', 'prose', 'prose'],
    ['a quote', '> run command now', 'command', 'command'],
    ['a quote, in inline code', '> run `command` now', 'command', 'command'],
    ['a blank between words', 'run now', ' ', ' '],
    ['a command in bold', 'run **`command`** now', 'command', '**`command`**\n'],
    ['a quote, in bold', '> run **command** now', 'command', '**command**\n'],
    ['a heading', '# run command now', 'command', 'command'],
    ['a bullet', '- one\n- two\n- three', 'wo', 'wo'],
    ['a numbered item', '1. one\n2. two\n3. three', 'wo', 'wo'],
    ['a task', '- [ ] todo item', 'todo', 'todo'],
    ['a nested bullet', NESTED, 'alph', 'alph'],
    ['a footnote', '[^1]: footnote body', 'body', 'body'],
    ['a table cell', '| H1 | H2 |\n| --- | --- |\n| alpha | bravo |', 'bravo', 'bravo'],
    ['a table cell, in inline code', '| `npm run build` |\n| --- |', 'run', 'run'],
  ])('%s', (_block, source, selected, copied) => {
    expect(copiedText(source, words(selected))).toBe(copied);
  });

  test.each([
    ['a bullet', '- alpha\n- bravo\n- charlie', 'pha', 'br'],
    ['a numbered item', '1. alpha\n2. bravo\n3. charlie', 'pha', 'br'],
    ['a nested bullet', NESTED, 'pha', 'be'],
  ])('%s, up to the middle of the next one', (_block, source, first, last) => {
    expect(copiedText(source, words(first, last))).toBe(`${first}\n\n${last}\n`);
  });
});

describe('text copied from inside one code block is exactly the selected characters', () => {
  test.each([
    ['a word', '```\ncommand line\n```', 'command', 'command'],
    ['a line with signs of Markdown', '```sh\n# rm -f *.log\n```', '# rm', '*.log'],
    ['indented lines', '```yaml\non:\n  - run: {a}\n    if: b\n```', '  - run', 'if: b'],
    ['a block in a list', '- one\n\n  ```\n  # two\n    *three*\n  ```', '# two', '*three*'],
    ['a block in a quote', '> ```\n> # two\n>   *three*\n> ```', '# two', '*three*'],
    [
      'a block in a callout',
      '<Callout type="note">\n\n```\n# two\n  *three*\n```\n\n</Callout>',
      '# two',
      '*three*',
    ],
  ])('%s', (_selection, source, first, last) => {
    const doc = schema.nodeFromJSON(mdManager.parse(source));
    const { from, to } = textEnds(doc, first, last);

    expect(copiedText(source, words(first, last))).toBe(doc.textBetween(from, to));
  });

  test('a selection that begins above the block keeps its fence', () => {
    expect(copiedText('above\n\n```sh\n# one\n# two\n```', words('above', '# one'))).toBe(
      'above\n\n```sh\n# one\n```\n',
    );
  });
});

test.each([
  ['a heading', '# `npm i`', '# `npm i`\n'],
  ['a paragraph', '`npm i`', '`npm i`\n'],
])('%s that is only inline code, selected by its handle', (_what, source, copied) => {
  const selected = copiedText(source, (doc) => {
    const $code = doc.resolve(textEnds(doc, 'npm', 'npm').from);
    return NodeSelection.create(doc, $code.before(Math.max($code.depth - 1, 1)));
  });

  expect(selected).toBe(copied);
});

describe('whole blocks are copied with their markers', () => {
  test.each([
    ['a checked command', '- [x] `npm i`', 'npm', ' i', '- [x] `npm i`'],
    ['a command as a bullet', '- `npm i`', 'npm', ' i', '- `npm i`'],
    ['a command as a step', '3. `npm i`', 'npm', ' i', '3. `npm i`'],
    ['one whole task', '- [ ] alpha\n- [ ] bravo\n- [ ] charlie', 'bravo', 'bravo', '- [ ] bravo'],
    ['one whole nested bullet', NESTED, 'alpha', 'alpha', '- alpha'],
    ['a whole list', '- one\n- two\n- three', 'one', 'three', '- one\n- two\n- three'],
    ['some bullets', '- one\n- two\n- three\n- four', 'two', 'three', '- two\n- three'],
    [
      'some tasks, with their ticks',
      '- [ ] one\n- [x] two\n- [ ] three\n- [x] four',
      'two',
      'three',
      '- [x] two\n- [ ] three',
    ],
    ['some numbered items', '3. one\n4. two\n5. three', 'two', 'three', '4. two\n5. three'],
    [
      'numbered items that are all written as 1',
      '1. one\n1. two\n1. three',
      'two',
      'three',
      '2. two\n3. three',
    ],
    [
      'numbered items and the paragraph below them',
      '1. one\n1. two\n1. three\n\nbelow',
      'two',
      'below',
      '2. two\n3. three\n\nbelow',
    ],
    [
      'nested numbered items and the item after their parent',
      '1. one\n   1. alpha\n   1. beta\n   1. gamma\n2. two',
      'beta',
      'two',
      '2. beta\n3. gamma\n\ntwo',
    ],
    [
      'some items with what is nested in them',
      `- zero\n${NESTED}`,
      'two',
      'three',
      '- two\n  - alpha\n  - beta\n- three',
    ],
    ['some bullets in a quote', '> - one\n> - two\n> - three', 'one', 'two', '- one\n- two'],
    [
      'a quote between paragraphs',
      'before\n\n> quoted line\n\nafter',
      'before',
      'after',
      'before\n\n> quoted line\n\nafter',
    ],
    [
      'a table between paragraphs',
      'before\n\n| H1 | H2 |\n| --- | --- |\n| a | b |\n\nafter',
      'before',
      'after',
      'before\n\n| H1 | H2 |\n| --- | --- |\n| a | b |\n\nafter',
    ],
  ])('%s', (_blocks, source, first, last, copied) => {
    expect(copiedText(source, words(first, last))).toBe(`${copied}\n`);
  });
});

test('some items are copied as items when the selection touches the ones around them', () => {
  const fromTheEndOfOneToTheStartOfFour = (doc: PmNode) =>
    TextSelection.create(doc, textEnds(doc, 'one', 'one').to, textEnds(doc, 'four', 'four').from);

  expect(copiedText('1. one\n2. two\n3. three\n4. four', fromTheEndOfOneToTheStartOfFour)).toBe(
    '2. two\n3. three\n',
  );
});

describe('table cells are copied as text a spreadsheet splits into the same cells', () => {
  test.each([
    ['rows and columns', 'Ana', cells('Ana', 'Dev'), 'Ana\tplain\nBo\tDev'],
    ['one column with its heading', 'Ana', cells('Name', 'Bo'), 'Name\nAna\nBo'],
    ['one cell', 'Ana', cells('Ana', 'Ana'), 'Ana'],
    ['a line break', 'left<br>right', cells('left', 'plain'), '"left\nright"\tplain'],
    ['a tab', 'left\tright', cells('left', 'plain'), '"left\tright"\tplain'],
    ['a double quote', 'say "hi"', cells('say', 'plain'), '"say ""hi"""\tplain'],
  ])('%s', (_what, cell, select, copied) => {
    const table = `| Name | Role |\n| --- | --- |\n| ${cell} | plain |\n| Bo | Dev |`;

    expect(copiedText(table, select)).toBe(copied);
  });
});

test('a copy that cannot be written as Markdown still carries its words', () => {
  const unwritable = vi.spyOn(mdManager, 'serialize').mockImplementation(() => {
    throw new Error('no Markdown form');
  });

  const copied = copiedText('some prose here', words('prose'));
  unwritable.mockRestore();

  expect(copied).toBe('prose');
});
