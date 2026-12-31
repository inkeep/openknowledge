import { findCommentThreadRanges, setCommentThreadMark } from '@inkeep/openknowledge-core';
import { history, undo } from '@tiptap/pm/history';
import type { Editor } from '@tiptap/react';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { textPosition } from '../editor-rig.test-helper';
import { layOutEveryBlock } from '../lay-out-every-block.test-helper';
import { markdown, mountClipboardEditor } from './clipboard-editor.test-helper';

interface Point {
  readonly x: number;
  readonly y: number;
}
type Place = (editor: Editor) => Point;

beforeEach(() => layOutEveryBlock());

const before =
  (text: string): Place =>
  (editor) => {
    const { left, top, bottom } = editor.view.coordsAtPos(textPosition(editor, text));
    return { x: left, y: (top + bottom) / 2 };
  };

const middleOf =
  (selector: string): Place =>
  (editor) => {
    const box = editor.view.dom.querySelector(selector)?.getBoundingClientRect();
    if (!box) throw new Error(`${selector} is not shown`);
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  };

const middleOfWord =
  (text: string): Place =>
  (editor) => {
    const from = textPosition(editor, text);
    const { left, top, bottom } = editor.view.coordsAtPos(from, 1);
    const { left: right } = editor.view.coordsAtPos(from + text.length, -1);
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
  };

const aboveTheLettersOf =
  (text: string): Place =>
  (editor) => {
    editor.view.dom.style.lineHeight = '3';
    const line = editor.view.domAtPos(textPosition(editor, text)).node.parentElement;
    if (!line) throw new Error(`${text} is not on a line`);
    return { x: before(text)(editor).x + 1, y: line.getBoundingClientRect().top + 2 };
  };

const leftEdgeOf =
  (text: string): Place =>
  (editor) => {
    const { x, y } = before(text)(editor);
    return { x: x + 1, y };
  };

const gapIn =
  (parent: string, index: number, near: string): Place =>
  (editor) => {
    const page = editor.view.dom.parentElement;
    if (!page) throw new Error('The editor is not on a page');
    page.style.paddingInline = '60px';
    const { left, right } = page.getBoundingClientRect();
    const middle = Math.round(before(near)(editor).y);
    for (let away = 0; away < 24; away += 1) {
      for (const y of [middle + away, middle - away]) {
        for (let x = Math.ceil(left); x < right; x += 2) {
          const hit = editor.view.posAtCoords({ left: x, top: y });
          const $hit = hit && editor.state.doc.resolve(hit.pos);
          if ($hit?.parent.type.name === parent && $hit.index() === index) return { x, y };
        }
      }
    }
    throw new Error(`No gap ${index} of a ${parent} beside ${near}`);
  };

function drop(
  editor: Editor,
  place: Place,
  data: Readonly<Record<string, string>>,
  keys: Pick<DragEventInit, 'shiftKey'> = {},
): void {
  const dataTransfer = new DataTransfer();
  for (const [type, value] of Object.entries(data)) dataTransfer.setData(type, value);
  const { x, y } = place(editor);
  const event = new DragEvent('drop', {
    dataTransfer,
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    ...keys,
  });
  editor.view.dom.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
}

function dragText(editor: Editor, text: string, destination: Editor, place: Place): void {
  editor.view.focus();
  const dataTransfer = new DataTransfer();
  const at = ({ x, y }: Point) => ({
    dataTransfer,
    bubbles: true,
    cancelable: true,
    clientX: x + 1,
    clientY: y,
  });
  editor.view.dom.dispatchEvent(new DragEvent('dragstart', at(before(text)(editor))));
  const target = at(place(destination));
  destination.view.dom.dispatchEvent(new DragEvent('drop', target));
  editor.view.dom.dispatchEvent(new DragEvent('dragend', target));
}

function select(editor: Editor, text: string): void {
  const from = textPosition(editor, text);
  editor.commands.setTextSelection({ from, to: from + text.length });
}

const saved = (editor: Editor) => markdown.serialize(editor.getJSON());

test('undoing words dragged to another page leaves the original sentence intact', async () => {
  const source = await mountClipboardEditor('Cut oak boards.\n', 'workshop');
  const destination = await mountClipboardEditor('Use boards.\n', 'studio');
  destination.registerPlugin(history());
  select(source, 'oak ');

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  dragText(source, 'oak', destination, before('boards'));
  vi.advanceTimersByTime(50);

  expect(saved(source)).toBe('Cut oak boards.\n');
  expect(saved(destination)).toBe('Use oak boards.\n');
  expect(destination.view.hasFocus()).toBe(true);
  undo(destination.state, destination.view.dispatch);
  expect(saved(destination)).toBe('Use boards.\n');
  expect(saved(source)).toBe('Cut oak boards.\n');
});

const WEB = { 'text/html': '<p>new <b>words</b></p>', 'text/plain': 'new words' };
const ADDRESS = { 'text/plain': 'https://example.com/' };
const IMAGE = {
  'text/uri-list': 'http://localhost:9/cat.png',
  'text/html': '<img src="http://localhost:9/cat.png" alt="cat">',
};
const CODE = 'First line.\n\n```\nlet a = 1;\n```\n';
const TABLE = 'First line.\n\n| Left | Right |\n| --- | --- |\n| one | two |\n';
const TABS =
  'First line.\n\n<Tabs>\n  <Tab label="One">\n    ---\n\n    Inside.\n  </Tab>\n</Tabs>\n\nLast part.\n';

test.each<[string, string, string, Place, Readonly<Record<string, string>>, string]>([
  [
    'words from a web page, in a sentence',
    'First line.\n\nLast part.',
    'First',
    before('part'),
    WEB,
    'First line.\n\nLast new **words**part.\n',
  ],
  [
    'plain words, in a sentence',
    'First line.\n\nLast part.',
    'First',
    before('part'),
    { 'text/plain': 'new ' },
    'First line.\n\nLast new part.\n',
  ],
  [
    'an address, in a sentence below the selected words',
    'First line.\n\nLast part.',
    'First line',
    before('part'),
    ADDRESS,
    'First line.\n\nLast <https://example.com/>part.\n',
  ],
  [
    'words onto code, as text',
    CODE,
    'First',
    before('a = 1'),
    WEB,
    'First line.\n\n```\nlet new wordsa = 1;\n```\n',
  ],
  [
    'words onto a sentence while code is selected, with their formatting',
    CODE,
    'let',
    before('line'),
    WEB,
    'First new **words**line.\n\n```\nlet a = 1;\n```\n',
  ],
  [
    'words onto a rule, on a line of their own',
    'First line.\n\n---\n\nLast part.',
    'First',
    middleOf('hr'),
    WEB,
    'First line.\n\nnew **words**\n\n---\n\nLast part.\n',
  ],
  [
    'words onto an embedded file, after it',
    'First line.\n\n![[plan.pdf]]\n\nLast part.',
    'First',
    middleOf('[data-jsx-component]'),
    WEB,
    'First line.\n\n![[plan.pdf]]\n\nnew **words**\n\nLast part.\n',
  ],
  [
    'words onto the names of tabs, before the rule the open tab starts with',
    TABS,
    'First',
    middleOf('.tabs-strip'),
    WEB,
    TABS.replace('---', 'new **words**\n\n    ---'),
  ],
  [
    'an image from a web page onto code, as its address',
    CODE,
    'First',
    before('a = 1'),
    IMAGE,
    'First line.\n\n```\nlet http://localhost:9/cat.pnga = 1;\n```\n',
  ],
  [
    'an image from a web page into a table cell',
    TABLE,
    'First',
    before('two'),
    IMAGE,
    TABLE.replace('two', '![cat](http://localhost:9/cat.png)two'),
  ],
  [
    'plain words between two rows of a table, above the table',
    `${TABLE}| three | four |\n`,
    'First',
    gapIn('tableRow', 0, 'three'),
    { 'text/plain': 'new words' },
    `${TABLE}| three | four |\n`.replace('| Left', 'new words\n\n| Left'),
  ],
  [
    'plain words between two paragraphs of a list item, between them',
    'First line.\n\n- two\n\n  more\n',
    'First',
    gapIn('listItem', 1, 'two'),
    { 'text/plain': 'new words' },
    'First line.\n\n- two\n\n  new words\n\n  more\n',
  ],
  [
    'plain words onto the selected words',
    'First line.\n\nLast part.',
    'First',
    before('irst'),
    { 'text/plain': 'new ' },
    'Fnew irst line.\n\nLast part.\n',
  ],
  [
    'a file name onto the selected words, where it is dropped',
    'First line.\n\nLast part.',
    'First',
    before('irst'),
    { 'text/plain': 'build.sh' },
    'Fbuild.shirst line.\n\nLast part.\n',
  ],
  [
    'an address before the selected words, on their line',
    'First line.\n\nLast part.',
    'part',
    before('ast'),
    ADDRESS,
    'First line.\n\nL<https://example.com/>ast part.\n',
  ],
  [
    'an address behind the selected words, on their line',
    'First line.\n\nLast part.',
    'First',
    before('ine'),
    ADDRESS,
    'First l<https://example.com/>ine.\n\nLast part.\n',
  ],
  [
    'plain words beside a table, above it',
    TABLE,
    'First',
    gapIn('table', 0, 'Left'),
    { 'text/plain': 'new words' },
    TABLE.replace('| Left', 'new words\n\n| Left'),
  ],
  [
    'a list onto the checkbox of a to-do, above it',
    'First line.\n\n- [ ] Buy milk\n- [ ] Call Ann\n',
    'First',
    gapIn('listItem', 0, 'Call Ann'),
    { 'text/html': '<ul><li>one</li><li>two</li></ul>', 'text/plain': 'one\ntwo' },
    'First line.\n\n- [ ] Buy milk\n\n- one\n- two\n\n- [ ] Call Ann\n',
  ],
])('%s, where they are dropped, and the selected words stay', async (...row) => {
  const [_what, source, selected, place, data, expected] = row;
  const editor = await mountClipboardEditor(source);
  select(editor, selected);

  drop(editor, place, data);

  expect(saved(editor)).toBe(expected);
});

test.each([
  [
    'words',
    'into a sentence',
    'Take **this** away.\n\nLast part.',
    'part',
    'Take  away.\n\nLast **this**part.\n',
  ],
  [
    'code',
    'into a sentence',
    '```\nTake this away.\n```\n\nLast part.',
    'part',
    '```\nTake  away.\n```\n\nLast thispart.\n',
  ],
  [
    'code',
    'to the start of a sentence',
    '```\nTake this away.\n```\n\nLast part.',
    'Last',
    '```\nTake  away.\n```\n\nthisLast part.\n',
  ],
  [
    'code',
    'to the start of a quote',
    '```\nTake this away.\n```\n\n> Last part.',
    'Last',
    '```\nTake  away.\n```\n\n> thisLast part.\n',
  ],
])('%s dragged within the page %s still move', async (...row) => {
  const [_what, _where, source, target, expected] = row;
  const editor = await mountClipboardEditor(source);
  select(editor, 'this');

  dragText(editor, 'this', editor, before(target));

  expect(saved(editor)).toBe(expected);
});

test.each<[string, (editor: Editor) => void, Place, string]>([
  [
    'words of it and of the sentence below',
    (editor) =>
      editor.commands.setTextSelection({
        from: textPosition(editor, 'this'),
        to: textPosition(editor, 'one.'),
      }),
    before('part'),
    '```\nTake one.\n```\n\n---\n\nLast this away.\n\nNext part.\n',
  ],
  [
    'all of it, onto a sentence, as a block',
    (editor) => editor.commands.setNodeSelection(0),
    before('part'),
    'Next one.\n\n---\n\n```\nTake this away.\n```\n\nLast part.\n',
  ],
  [
    'words of it, onto a rule, as a block',
    (editor) => select(editor, 'this'),
    middleOf('hr'),
    '```\nTake  away.\n```\n\nNext one.\n\n```\nthis\n```\n\n---\n\nLast part.\n',
  ],
])('code dragged within the page arrives whole: %s', async (_what, selectIt, place, expected) => {
  const editor = await mountClipboardEditor(
    '```\nTake this away.\n```\n\nNext one.\n\n---\n\nLast part.',
  );
  selectIt(editor);

  dragText(editor, 'this', editor, place);

  expect(saved(editor)).toBe(expected);
});

test('code dragged into a sentence stays these words, with the comment on them', async () => {
  const code = 'dig<br>water';
  const editor = await mountClipboardEditor(`\`\`\`\n${code} \n\`\`\`\n\nLast part.`);
  const from = textPosition(editor, code);
  select(editor, 'g<br');
  setCommentThreadMark('thread-1')(editor.state, editor.view.dispatch);
  editor.commands.setTextSelection({ from, to: from + code.length });

  dragText(editor, 'di', editor, before('part'));

  expect(saved(editor)).toBe('```\n \n```\n\nLast dig\\<br>waterpart.\n');
  const comments = findCommentThreadRanges(editor.state.doc);
  expect(comments.map(({ from, to }) => editor.state.doc.textBetween(from, to)).join('')).toBe(
    'g<br',
  );
});

test('code dragged into another code block goes in where one drops it, as it is', async () => {
  const code = 'echo "$bed$row"';
  const editor = await mountClipboardEditor(
    `\`\`\`\n${code} more\n\`\`\`\n\n\`\`\`\nif true; then ; fi\n\`\`\`\n`,
  );
  select(editor, code);

  dragText(editor, 'echo', editor, before('; fi'));

  expect(saved(editor)).toBe(
    `\`\`\`\n more\n\`\`\`\n\n\`\`\`\nif true; then ${code}; fi\n\`\`\`\n`,
  );
});

test('code dragged onto an empty line stays code', async () => {
  const editor = await mountClipboardEditor('```\nTake this away.\n```\n\nLast part.\n\n\nEnd.');
  select(editor, 'this');
  const emptyLine: Place = () => {
    const box = [...editor.view.dom.querySelectorAll('p')]
      .find(({ textContent }) => textContent === '')
      ?.getBoundingClientRect();
    if (!box) throw new Error('No empty line is shown');
    return { x: box.left, y: box.top + box.height / 2 };
  };

  dragText(editor, 'this', editor, emptyLine);

  expect(saved(editor)).toBe('```\nTake  away.\n```\n\nLast part.\n\n```\nthis\n```\n\nEnd.\n');
});

test.each<[string, string, string, Place, string]>([
  [
    'the middle of the selected words',
    'First line.',
    'First',
    before('rst'),
    '[First](https://example.com/) line.\n',
  ],
  [
    'the line above the selected letters',
    'First line.',
    'First',
    aboveTheLettersOf('First'),
    '[First](https://example.com/) line.\n',
  ],
  [
    'the middle of a selected letter',
    'First x line.',
    'x',
    middleOfWord('x'),
    'First [x](https://example.com/) line.\n',
  ],
  [
    'the first letter of the selected words',
    'First line.',
    'First',
    leftEdgeOf('First'),
    '[First](https://example.com/) line.\n',
  ],
])('an address dropped onto %s links what is selected', async (...row) => {
  const [_where, source, selected, place, expected] = row;
  const editor = await mountClipboardEditor(source);
  select(editor, selected);

  drop(editor, place, ADDRESS);

  expect(saved(editor)).toBe(expected);
});

test('an address dropped with Shift onto the selected words goes in as text', async () => {
  const editor = await mountClipboardEditor('First line.\n\nLast part.');
  select(editor, 'First');

  drop(editor, before('irst'), ADDRESS, { shiftKey: true });

  expect(editor.state.doc.firstChild?.textContent).toBe('Fhttps://example.com/irst line.');
});

const CALLOUT = '<Callout type="info">\n  Stay inside.\n</Callout>\n';

test.each<[string, string, (editor: Editor) => void, string, string]>([
  [
    'a selected callout',
    CALLOUT,
    (editor) => editor.commands.setNodeSelection(0),
    'inside',
    CALLOUT.replace('inside', '<https://example.com/>inside'),
  ],
  [
    'one of several selected paragraphs',
    'First line.\n\nLast part.',
    (editor) =>
      editor.commands.setTextSelection({
        from: textPosition(editor, 'line'),
        to: textPosition(editor, 'part') + 'part'.length,
      }),
    'part',
    'First line.\n\nLast <https://example.com/>part.\n',
  ],
  [
    'selected code',
    'First line.\n\nLast `code words` here.',
    (editor) => select(editor, 'code words'),
    'words',
    'First line.\n\nLast `code `<https://example.com/>`words` here.\n',
  ],
  [
    'selected words of a code block',
    CODE,
    (editor) => select(editor, 'a = 1'),
    '= 1',
    CODE.replace('= 1', 'https://example.com/= 1'),
  ],
])('an address dropped into %s takes nothing away', async (...row) => {
  const [_where, source, selectIt, target, expected] = row;
  const editor = await mountClipboardEditor(source);
  selectIt(editor);

  drop(editor, before(target), ADDRESS);

  expect(saved(editor)).toBe(expected);
});

test('a closing tag dropped from a code editor goes in at the pointer', async () => {
  const editor = await mountClipboardEditor('Insert here.');
  select(editor, 'Insert');
  drop(editor, before('here'), { 'text/plain': '</Panel> ' });
  expect(editor.state.doc.children.map((block) => block.textContent)).toEqual([
    'Insert </Panel> here.',
  ]);
});

test('a drop the page refuses leaves the selected words selected', async () => {
  const editor = await mountClipboardEditor('First line.\n\nLast part.');
  select(editor, 'First');
  const selected = editor.state.selection;

  drop(editor, before('part'), { 'text/plain': 'ok-local-asset://window/staging/shot.png' });

  expect(saved(editor)).toBe('First line.\n\nLast part.\n');
  expect(editor.state.selection.eq(selected)).toBe(true);
  expect(editor.view.hasFocus()).toBe(false);
});

test('the next key goes after what was dropped, also when the page did not have the focus', async () => {
  const editor = await mountClipboardEditor('First line.\n\nLast part.');
  expect(editor.view.hasFocus()).toBe(false);

  drop(editor, before('part'), { 'text/plain': 'new ' });
  await userEvent.keyboard('and ');

  await expect.poll(() => saved(editor)).toBe('First line.\n\nLast new and part.\n');
});

test.each([
  ['a component', '<Accordion title="More">\n  Folded part.\n</Accordion>\n'],
  ['HTML', '<details>\n<summary>More</summary>\n\nFolded part.\n\n</details>\n'],
])(
  'words dropped on a closed accordion written as %s go above it, where they can be seen',
  async (_how, accordion) => {
    const editor = await mountClipboardEditor(`First line.\n\n${accordion}`);
    select(editor, 'line');
    const paragraphWith = (text: string) =>
      [...editor.view.dom.querySelectorAll('p')].find((line) => line.textContent?.includes(text));
    expect(paragraphWith('Folded')?.checkVisibility()).toBe(false);

    drop(editor, middleOf('[data-jsx-component]'), { 'text/plain': 'new words' });

    expect(saved(editor)).toBe(`First line.\n\nnew words\n\n${accordion}`);
    expect(paragraphWith('new words')?.checkVisibility()).toBe(true);
  },
);

const CELLS = {
  'text/html': '<table><tr><td>a1</td><td>b1</td></tr><tr><td>a2</td><td>b2</td></tr></table>',
  'text/plain': 'a1\tb1\na2\tb2',
};
const ONE_CELL = { 'text/html': '<table><tr><td>12</td></tr></table>', 'text/plain': '12' };
const CALLOUT_OF_NOTION = {
  'text/html': '<p>&lt;aside&gt;<br>\n💡 Rest</p>\n<p>&lt;/aside&gt;</p><!-- notionvc: 1 -->',
};
const OWN_TABLE = '| a1 | b1 |\n| -- | -- |\n| a2 | b2 |\n';
const NOTE = '> [!note]\n> Rest\n';
const LONG_CELL = '| Crop | Month |\n| --- | --- |\n| peas | May<br />June<br />July |\n';
const LIST = '- two\n\n  more\n';
const ACCORDION = '<Accordion title="More">\n  Folded part.\n</Accordion>\n';
const indented = (block: string) => block.replace(/^(?=.)/gm, '  ');
const underTheWordsOf =
  (text: string): Place =>
  (editor) => {
    const { x, y } = before(text)(editor);
    return { x: x + 4, y: y + 40 };
  };

test.each<[string, string, Place, Readonly<Record<string, string>>, string]>([
  [
    'cells onto a cell fill it and its neighbors',
    `${TABLE}| three | four |\n`,
    before('one'),
    CELLS,
    `${TABLE.replace('| one | two |', '| a1 | b1 |')}| a2 | b2 |\n`,
  ],
  [
    'cells under the words of a cell fill it and its neighbors',
    LONG_CELL,
    underTheWordsOf('peas'),
    CELLS,
    '| Crop | Month |\n| --- | --- |\n| a1 | b1 |\n| a2 | b2 |\n',
  ],
  [
    'cells beside a table become one above it',
    TABLE,
    gapIn('table', 0, 'Left'),
    CELLS,
    TABLE.replace('| Left', `${OWN_TABLE}\n| Left`),
  ],
  [
    'cells into a sentence become a table there',
    'Last part.\n',
    before('part'),
    CELLS,
    `Last\n\n${OWN_TABLE}\npart.\n`,
  ],
  [
    'cells into a list item become a table there',
    LIST,
    gapIn('listItem', 1, 'two'),
    CELLS,
    `- two\n\n${indented(OWN_TABLE)}\n  more\n`,
  ],
  [
    'cells onto a closed accordion become a table above it',
    ACCORDION,
    middleOf('[data-jsx-component]'),
    CELLS,
    `${OWN_TABLE}\n${ACCORDION}`,
  ],
  [
    'one cell onto a cell goes in there',
    TABLE,
    before('two'),
    ONE_CELL,
    TABLE.replace('two', '12two'),
  ],
  [
    'a callout from Notion between the rows of a table goes above it',
    `${TABLE}| three | four |\n`,
    gapIn('tableRow', 0, 'three'),
    CALLOUT_OF_NOTION,
    `${TABLE}| three | four |\n`.replace('| Left', `${NOTE}\n| Left`),
  ],
  [
    'a callout from Notion into a list item is one there',
    LIST,
    gapIn('listItem', 1, 'two'),
    CALLOUT_OF_NOTION,
    `- two\n\n${indented(NOTE)}\n  more\n`,
  ],
  [
    'a callout from Notion onto a closed accordion goes above it',
    ACCORDION,
    middleOf('[data-jsx-component]'),
    CALLOUT_OF_NOTION,
    `${NOTE}\n${ACCORDION}`,
  ],
])(
  '%s, and the table with the cursor stays as it is',
  async (_what, source, place, data, expected) => {
    const own = '| Here | There |\n| --- | --- |\n| is | mine |\n\nBetween.\n\n';
    const editor = await mountClipboardEditor(own + source);
    editor.commands.setTextSelection(textPosition(editor, 'Here'));

    drop(editor, place, data);

    expect(saved(editor)).toBe(own + expected);
  },
);
