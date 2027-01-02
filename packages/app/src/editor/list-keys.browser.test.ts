import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor, Extension, getSchema } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { Fragment } from '@tiptap/pm/model';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { assert, expect, onTestFinished, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { mountClipboardEditor } from './clipboard/clipboard-editor.test-helper';
import { createEditorClipboard } from './clipboard/editor-clipboard';
import { dispatchPaste } from './clipboard/paste-event.test-helper';
import { collaborationCursorOverlayPlugin } from './collaboration-cursor-overlay';
import { textPosition } from './editor-rig.test-helper';
import { sharedExtensions } from './extensions/shared';
import { retainBrainHumanPresence } from './human-presence-activity';
import { isAloneOnPage } from './others-on-page';
import { placePeerCaret } from './peer-caret.test-helper';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

function openPage(source: string, extensions = sharedExtensions): Editor {
  const host = document.body.appendChild(document.createElement('div'));
  const editor = new Editor({
    element: host,
    extensions,
    content: markdown.parse(source),
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  editor.view.focus();
  expect(editor.view.hasFocus()).toBe(true);
  return editor;
}

function restoreStoredNumbers(editor: Editor) {
  const { tr } = editor.state;
  tr.doc.descendants((item, pos, parent, index) => {
    if (item.type.name === 'listItem' && parent?.attrs.ordered)
      tr.setNodeAttribute(pos, 'sourceOrdinal', Number(parent.attrs.start) + index);
  });
  editor.view.dispatch(tr);
}

test.each<{ name: string; page: string; caretBefore?: string; keys: string; becomes: string }>([
  {
    name: 'a list typed with Enter, Tab and Shift+Tab',
    page: '',
    keys: '1. one{Enter}two{Tab}{Enter}three{Shift>}{Tab}{/Shift}',
    becomes: '1. one\n   1. two\n2. three\n',
  },
  {
    name: 'matching bullets and numbers repeat only as list markers',
    page: '',
    keys: '4. north{Enter}5. east{Enter}7. west{Enter}{Enter}- sun{Enter}* sky{Enter}- sand',
    becomes: '4. north\n5. east\n6. 7\\. west\n\n- sun\n- sky\n- sand\n',
  },
  {
    name: 'a code block begun in a point and taken back leaves the cursor behind its backticks',
    page: '- Above\n\nblue plum\n',
    caretBefore: 'Above',
    keys: '{End}{Enter}```{Enter}{Backspace}x',
    becomes: '- Above\n- \\`\\`\\`x\n\nblue plum\n',
  },
  {
    name: 'a minus sign stays in a list that began with a plus',
    page: '',
    keys: '+ cheap{Enter}- far away{Enter}+ sunny',
    becomes: '+ cheap\n+ \\- far away\n+ sunny\n',
  },
  {
    name: 'a plus sign stays in a list that began with a dash',
    page: '',
    keys: '- far away{Enter}+ cheap{Enter}- loud',
    becomes: '- far away\n- \\+ cheap\n- loud\n',
  },
  {
    name: 'a minus sign typed after leaving a list of pluses begins a list of its own',
    page: '',
    keys: '+ 40{Enter}{Enter}- 15{Enter}- 3',
    becomes: '+ 40\n\n- 15\n- 3\n',
  },
  {
    name: 'a plus sign typed after leaving a list of dashes begins a list of its own',
    page: '',
    keys: '- first{Enter}{Enter}+ second{Enter}+ third',
    becomes: '- first\n\n+ second\n+ third\n',
  },
  {
    name: 'a minus sign stays in a task among plain points',
    page: '',
    keys: '- one{Enter}[[] two{Enter}- $10 wool',
    becomes: '- one\n- [ ] two\n- [ ] \\- $10 wool\n',
  },
  {
    name: 'plus and minus signs stay in tasks, and a whole typed box counts once',
    page: '',
    keys: '[[ ] Cash box{Enter}+ $15 ticket{Enter}- $10 wool{Enter}- [[ ] Receipt',
    becomes: '- [ ] Cash box\n- [ ] \\+ $15 ticket\n- [ ] \\- $10 wool\n- [ ] Receipt\n',
  },
  {
    name: 'two Enters behind a subtask go on with a task',
    page: '',
    keys: '[[ ] Kitchen{Enter}{Tab}Mugs{Enter}{Enter}Tent{Enter}Rope',
    becomes: '- [ ] Kitchen\n  - [ ] Mugs\n- [ ] Tent\n- [ ] Rope\n',
  },
  {
    name: 'two Enters behind a plain point under a done task go on with an open task',
    page: '- [x] Kitchen\n  - mugs\n',
    caretBefore: 'mugs',
    keys: '{End}{Enter}{Enter}Tent',
    becomes: '- [x] Kitchen\n  - mugs\n- [ ] Tent\n',
  },
  {
    name: 'two Enters behind a subtask of a plain point go on with a plain point',
    page: '',
    keys: '- Kitchen{Enter}{Tab}[[ ] Mugs{Enter}{Enter}Tent',
    becomes: '- Kitchen\n  - [ ] Mugs\n- Tent\n',
  },
  {
    name: 'two Enters in a task that is a note go on in the note',
    page: '- [ ] %% Pay deposit %%\n',
    caretBefore: ' deposit',
    keys: '{Enter}{Enter}today',
    becomes: '- [ ] %% Pay%%\n- [ ] \n- [ ] %%today deposit %%\n',
  },
  {
    name: 'Enter over the last word of a done task adds an open one',
    page: '- [x] Pay deposit today\n- [ ] Sign\n',
    caretBefore: ' today',
    keys: '{End}{Shift>}{ArrowLeft>5/}{/Shift}{Enter}Book taxi',
    becomes: '- [x] Pay deposit\n- [ ] Book taxi\n- [ ] Sign\n',
  },
  {
    name: 'spaced stars and dashes separate paragraphs and keep their spelling',
    page: '',
    keys: 'Dusk{Enter}* * *{Enter}Dawn{Enter}- - -{Enter}Noon',
    becomes: 'Dusk\n\n* * *\n\nDawn\n\n- - -\n\nNoon\n',
  },
  {
    name: 'a spaced divider can end with a blank or have a fourth sign',
    page: '',
    keys: 'Dusk{Enter}* * * {Enter}Dawn{Enter}- - - -{Enter}Noon',
    becomes: 'Dusk\n\n* * *\n\nDawn\n\n- - - -\n\nNoon\n',
  },
  {
    name: 'different signs with blanks between them do not make a divider',
    page: '',
    keys: '* - * *{Enter}x',
    becomes: '* \\*\n* x\n',
  },
  {
    name: 'signs typed into the second point of a list replace no point',
    page: '',
    keys: '- keep{Enter}- -{Enter}x',
    becomes: '- keep\n- \\-\n- x\n',
  },
  {
    name: 'signs typed into a point inside a point replace no point',
    page: '',
    keys: '- keep{Enter}{Tab}- -{Enter}x',
    becomes: '- keep\n  - \\-\n  - x\n',
  },
  {
    name: 'signs typed into a task leave the task',
    page: '',
    keys: '- [[ ] - -{Enter}x',
    becomes: '- [ ] \\- -\n- [ ] x\n',
  },
  {
    name: 'Enter behind an old point cut down to the rest of a divider adds a point',
    page: '- x- -',
    caretBefore: 'x',
    keys: '{Delete}{End}{Enter}y',
    becomes: '- \\- -\n- y\n',
  },
  {
    name: 'signs typed into an old point emptied of its own sign leave its list',
    page: '- \\-',
    keys: '{End}{Backspace}- -{Enter}x',
    becomes: '- \\-\n- x\n',
  },
  {
    name: 'a number typed below a list stays in the next paragraph when it skips ahead',
    page: '',
    keys: '12. May{Enter}{Enter}13. June{Enter}{Enter}28. May{Enter}Notes',
    becomes: '12. May\n13. June\n\n28\\. May\n\nNotes\n',
  },
  {
    name: 'a new month below a list starting at 5 stays in a paragraph',
    page: '',
    keys: '5. April{Enter}{Enter}1. May',
    becomes: '5. April\n\n1\\. May\n',
  },
  {
    name: 'a number typed after a list with a closing bracket can start a paragraph',
    page: '',
    keys: '5) Start{Enter}{Enter}9) Finish',
    becomes: '5) Start\n\n9\\) Finish\n',
  },
  {
    name: 'Backspace and Delete at the ends of an item',
    page: '- top\n  - child\n- next\n- last',
    caretBefore: 'next',
    keys: '{Backspace}{End}{Delete}',
    becomes: '- top\n  - childnextlast\n',
  },
  {
    name: 'Delete inside a word above a nested item takes out one letter',
    page: '- one\n  - next',
    caretBefore: 'ne',
    keys: '{Delete}',
    becomes: '- oe\n  - next\n',
  },
  {
    name: 'Delete twice on the words of a done task takes out its line and ticks nothing',
    page: '- [x] Send proofs\n- [ ] Collect licence',
    caretBefore: 'Send',
    keys: '{Shift>}{End}{/Shift}{Delete}{Delete}Now: ',
    becomes: '- [ ] Now: Collect licence\n',
  },
  {
    name: 'Backspace from the line below an emptied subtask does the same',
    page: '- [ ] Friday\n  - [x] Send proofs\n- [ ] Collect licence',
    caretBefore: 'Send',
    keys: '{Shift>}{End}{/Shift}{Delete}{ArrowDown}{Home}{Backspace}Now: ',
    becomes: '- [ ] Friday\n- [ ] Now: Collect licence\n',
  },
  {
    name: 'Tab below a list leaves the paragraph and the caret where they were',
    page: '- one\n- two\n\nafter',
    caretBefore: 'after',
    keys: '{Tab}X',
    becomes: '- one\n- two\n\nXafter\n',
  },
  {
    name: 'Shift+Tab does the same',
    page: '- one\n- two\n\nafter',
    caretBefore: 'after',
    keys: '{Shift>}{Tab}{/Shift}X',
    becomes: '- one\n- two\n\nXafter\n',
  },
  {
    name: 'Tab indents code in a bullet',
    page: '- Setup\n- Render\n\n  ~~~\n  draw()\n  ~~~',
    caretBefore: 'draw',
    keys: '{Tab}',
    becomes: '- Setup\n- Render\n\n  ~~~\n    draw()\n  ~~~\n',
  },
  {
    name: 'Tab from a header in a bullet edits the next column',
    page: '- Pack\n- Weigh\n\n  | Fruit | Grams |\n  | - | - |\n  | Fig | 80 |',
    caretBefore: 'Fruit',
    keys: '{Tab}{End}!',
    becomes: '- Pack\n- Weigh\n\n  | Fruit | Grams! |\n  | - | - |\n  | Fig | 80 |\n',
  },
  {
    name: 'words typed after moving a paragraph go behind it',
    page: 'One\n\nTwo\n\nThree\n',
    caretBefore: 'Two',
    keys: '{End}{ControlOrMeta>}{Shift>}{ArrowUp}{/Shift}{/ControlOrMeta}!',
    becomes: 'Two!\n\nOne\n\nThree\n',
  },
  {
    name: 'words typed after moving a paragraph past the top of the page go behind it',
    page: 'One\n\nTwo\n\nThree\n',
    caretBefore: 'Two',
    keys: '{End}{ControlOrMeta>}{Shift>}{ArrowUp}{ArrowUp}{/Shift}{/ControlOrMeta}!',
    becomes: 'Two!\n\nOne\n\nThree\n',
  },
  {
    name: 'words typed after moving a paragraph past the end of the page go in front of it',
    page: 'One\n\nTwo\n\nThree\n',
    caretBefore: 'Two',
    keys: '{Home}{ControlOrMeta>}{Shift>}{ArrowDown}{ArrowDown}{/Shift}{/ControlOrMeta}!',
    becomes: 'One\n\nThree\n\n!Two\n',
  },
  {
    name: 'Backspace goes back from the empty line below a task to its label and keeps the picture',
    page: '- [ ] Pack\n\n  ![Tent](tent.png)\n',
    caretBefore: 'Pack',
    keys: '{End}{Enter}{Enter}{Backspace}{Backspace}x',
    becomes: '- [ ] Pacx\n\n  ![Tent](tent.png)\n',
  },
  {
    name: 'Backspace takes back a new step below one with a picture, and the later ones keep their numbers',
    page: '1. Pack\n\n   ![Tent](tent.png)\n2. Drive\n3. Swim\n',
    caretBefore: 'Pack',
    keys: '{End}{Enter}y{Backspace}{Backspace}x',
    becomes: '1. Packx\n\n   ![Tent](tent.png)\n2. Drive\n3. Swim\n',
  },
  {
    name: 'Backspace goes back from the empty line below a step to its label and keeps the table',
    page: '1. Pack\n\n   | A | B |\n   | --- | --- |\n   | cell | last |\n',
    caretBefore: 'Pack',
    keys: '{End}{Enter}{Enter}{Backspace}{Backspace}x',
    becomes: '1. Pacx\n\n   | A | B |\n   | --- | --- |\n   | cell | last |\n',
  },
  {
    name: 'Backspace takes back a new item below a table and a picture, and goes back to the label',
    page: '- Pack\n\n  | A | B |\n  | --- | --- |\n  | cell | last |\n\n  ![Tent](tent.png)\n',
    caretBefore: 'Pack',
    keys: '{End}{Enter}{Backspace}x',
    becomes: '- Packx\n\n  | A | B |\n  | --- | --- |\n  | cell | last |\n\n  ![Tent](tent.png)\n',
  },
  {
    name: 'a second Backspace in front of words below a list deletes the callout that ends the list',
    page: '- Pack\n\n  > [!NOTE]\n  > Dry it\n\nBehind\n',
    caretBefore: 'Behind',
    keys: '{Backspace}{Backspace}',
    becomes: '- Pack\n\nBehind\n',
  },
  {
    name: 'Backspace in front of words below a list leaves them and the callout that ends the list',
    page: '- Pack\n  - Tent\n\n    > [!NOTE]\n    > Dry it\n\nBehind\n',
    caretBefore: 'Behind',
    keys: '{Backspace}',
    becomes: '- Pack\n  - Tent\n\n    > [!NOTE]\n    > Dry it\n\nBehind\n',
  },
  {
    name: 'Backspace goes back from an emptied line below a picture without a label to where one belongs',
    page: '- Maps\n- ![Tent](tent.png)\n\nBehind\n',
    caretBefore: 'Behind',
    keys: '{Shift>}{End}{/Shift}{Delete}{Backspace}x',
    becomes: '- Maps\n- x\n\n  ![Tent](tent.png)\n',
  },
  {
    name: 'Tab in a table goes to the next cell',
    page: '| a | b |\n| - | - |\n| 1 | 2 |',
    caretBefore: '1',
    keys: '{Tab}{End}X',
    becomes: '| a | b |\n| - | - |\n| 1 | 2X |\n',
  },
])('$name', async ({ page, caretBefore, keys, becomes }) => {
  const editor = openPage(page);
  if (caretBefore) editor.commands.setTextSelection(textPosition(editor, caretBefore));

  await userEvent.keyboard(keys);

  expect(markdown.serialize(editor.getJSON())).toBe(becomes);
});

test('a code block begun on a line and taken back leaves the cursor behind its backticks', async () => {
  const editor = openPage('Above\n\nblue plum\n');
  editor.commands.setTextSelection(textPosition(editor, 'Above'));
  await userEvent.keyboard('{End}{Enter}```{Enter}');
  expect(editor.isActive('codeBlock')).toBe(true);
  await userEvent.keyboard('{Backspace}x');
  expect(markdown.serialize(editor.getJSON())).toBe('Above\n\n\\`\\`\\`x\n\nblue plum\n');
});

test.each(['- - -', '* * * '])(
  'Backspace turns the divider from "%s" back into signs that Enter leaves alone',
  async (typed) => {
    const editor = openPage('');
    await userEvent.keyboard(`${typed}{Enter}`);
    expect(editor.state.doc.firstChild?.type.name).toBe('thematicBreak');
    await userEvent.keyboard('{Backspace}{Enter}!');
    expect(editor.getText({ blockSeparator: '\n' })).toBe(`${typed}\n!`);
  },
);

test('a spaced divider can end with a composed star', async () => {
  const editor = openPage('');
  await userEvent.keyboard('* * ');
  await cdp().send('Input.imeSetComposition', { text: '*', selectionStart: 1, selectionEnd: 1 });
  await cdp().send('Input.insertText', { text: '*' });
  await userEvent.keyboard('{Enter}After');
  expect(markdown.serialize(editor.getJSON())).toBe('* * *\n\nAfter\n');
});

test('a spaced divider in a table cell leaves Enter free to move down', async () => {
  const editor = openPage('| Day |\n| - |\n| A |');
  editor.commands.setTextSelection(textPosition(editor, 'A') + 1);
  await userEvent.keyboard('{Backspace}* * *{Enter}B');
  expect(editor.view.dom.querySelector('td hr')).not.toBeNull();
  expect(markdown.serialize(editor.getJSON())).toBe('| Day |\n| - |\n| * * * |\n| B |\n');
});

test.each([
  ['{End}{Enter}new', '5) one\n6) two\n7) new\n8) three\n'],
  ['{Backspace}', '5) onetwo\n6) three\n'],
  ['{Tab}', '5) one\n   1) two\n6) three\n'],
  ['{Shift>}{Tab}{/Shift}', '5) one\n\ntwo\n\n6) three\n'],
])('a saved page with a number on every step counts again after %s', async (keys, expected) => {
  const editor = openPage('5) one\n6) two\n7) three\n');
  restoreStoredNumbers(editor);
  editor.commands.setTextSelection(textPosition(editor, 'two'));
  await userEvent.keyboard(keys);
  expect(markdown.serialize(editor.getJSON())).toBe(expected);
});

test('Enter in front of a done task makes room for an open one above it', async () => {
  const editor = openPage('- [x] Buy tickets\n  - [x] two\n- [ ] Pack food\n');
  const first = textPosition(editor, 'Buy');
  editor.commands.setTextSelection(first);
  await userEvent.keyboard('{Enter}');
  editor.commands.setTextSelection(first);
  await userEvent.keyboard('Collect cash');
  expect(markdown.serialize(editor.getJSON())).toBe(
    '- [ ] Collect cash\n- [x] Buy tickets\n  - [x] two\n- [ ] Pack food\n',
  );
});

test('a note between steps continues the count on the page and in Markdown', async () => {
  const editor = openPage('1. one\n2. two\n3. three\n4. four\n5. five\n');
  editor.commands.setTextSelection(textPosition(editor, 'two') + 3);
  await userEvent.keyboard('{Enter}{Enter}note');
  expect
    .soft([...editor.view.dom.querySelectorAll('ol')].map((list) => list.start))
    .toEqual([1, 3]);
  expect(markdown.serialize(editor.getJSON())).toBe(
    '1. one\n2. two\n\nnote\n\n3. three\n4. four\n5. five\n',
  );
  await userEvent.keyboard('{Backspace>5/}');
  expect(markdown.serialize(editor.getJSON())).toBe('1. one\n2. two\n3. three\n4. four\n5. five\n');
});

test.each<[string, (editor: Editor) => unknown]>([
  ['Enter', () => userEvent.keyboard('{End}{Enter}new')],
  ['Enter twice', () => userEvent.keyboard('{End}{Enter}{Enter}new')],
  ['Shift+Enter', () => userEvent.keyboard('{End}{Shift>}{Enter}{/Shift}new')],
  ['Backspace', () => userEvent.keyboard('{Home}{Backspace}new')],
  ['Delete', () => userEvent.keyboard('{End}{Delete}new')],
  [
    'a heading',
    (editor) => {
      editor.commands.toggleHeading({ level: 2 });
      return userEvent.keyboard('{End}new');
    },
  ],
  ['a typed divider', () => userEvent.keyboard('{End}{Enter}---new')],
  ['a new code block', (editor) => editor.commands.insertContent({ type: 'codeBlock' })],
  [
    'a pasted list',
    (editor) => dispatchPaste(editor, { 'text/html': '<ol><li>red</li><li>blue</li></ol>' }, []),
  ],
])('%s beside the parts of a list changes only their numbers', async (_name, act) => {
  const withoutNumbers = sharedExtensions.filter(({ name }) => name !== 'listNumbering');
  const source = 'top\n\n1. one\n2. two\n\nnote\n\n3. three\n4. four\n\n> quote\n\nend\n';
  const blocks = (editor: Editor) => {
    const saved = markdown.serialize(editor.getJSON());
    const seen = saved.replace(/\d+([.)]) /g, '1$1 ').split(/\n+/);
    editor.state.doc.descendants((block, _pos, parent) => {
      if (block.isTextblock || (block.isBlock && block.isLeaf))
        seen.push(`${parent?.type.name} > ${block.type.name}: ${block.textContent}`);
    });
    return seen;
  };
  for (const place of ['top', 'one', 'two', 'note', 'three', 'four', 'quote', 'end']) {
    const results: string[][] = [];
    for (const extensions of [withoutNumbers, sharedExtensions]) {
      const editor = openPage(source, extensions);
      const before = blocks(editor);
      editor.commands.setTextSelection(textPosition(editor, place));
      await act(editor);
      expect.soft(blocks(editor), place).not.toEqual(before);
      results.push(blocks(editor));
    }
    expect.soft(results[1], place).toEqual(results[0]);
  }
});

test('putting a step back between the two parts rejoins the list', () => {
  const source = '5) one\n6) two\n7) three\n';
  const editor = openPage(source);
  editor.commands.setTextSelection(textPosition(editor, 'two'));
  editor.commands.setParagraph();
  expect(markdown.serialize(editor.getJSON())).toBe('5) one\n\ntwo\n\n6) three\n');
  editor.commands.toggleOrderedList();
  expect(markdown.serialize(editor.getJSON())).toBe(source);
});

test('a list of its own keeps its numbers when the line above it goes', () => {
  const editor = openPage('1. one\n2. two\n\nnote\n\n1. other\n\nline\n\n2. more\n');
  editor.commands.setTextSelection(textPosition(editor, 'note'));
  editor.commands.deleteNode('paragraph');
  expect(editor.state.doc.textContent).toBe('onetwootherlinemore');
  expect([...editor.view.dom.querySelectorAll('ol')].map((list) => list.start)).toEqual([1, 1, 2]);
});

test('a step put into a gap and taken out leaves the original numbers', async () => {
  const editor = openPage('1. one\n3. three\n');
  editor.commands.setTextSelection(textPosition(editor, 'one') + 3);
  await userEvent.keyboard('{Enter}two{Backspace>4/}');
  expect(markdown.serialize(editor.getJSON())).toBe('1. one\n3. three\n');
});

test.each([
  ['its subtask', '- [x] Alpha\n  - [x] Bravo\n'],
  ['its second paragraph', '- [x] Alpha\n\n  Bravo\n'],
])('Enter over words of a done task that reach into %s leaves its tick', async (_where, source) => {
  const editor = openPage(source);
  editor.commands.setTextSelection({
    from: textPosition(editor, 'Alpha'),
    to: textPosition(editor, 'Bravo') + 2,
  });

  await userEvent.keyboard('{Enter}');

  expect(markdown.serialize(editor.getJSON())).toBe('- [x] &#x20;\n\n  avo\n');
});

test('a click on a box leaves the caret where one is writing', async () => {
  const editor = openPage('# Proofs\n\n- [ ] Clear invoice\n- [ ] Send proofs\n');
  editor.commands.setTextSelection(textPosition(editor, 'Send proofs') + 'Send proofs'.length);
  const first = page.getByRole('checkbox').first();

  await userEvent.click(first);
  await expect.element(first).toBeChecked();
  await userEvent.keyboard(' to');
  await userEvent.click(first);
  await expect.element(first).not.toBeChecked();
  await userEvent.keyboard(' Ann');

  expect(markdown.serialize(editor.getJSON())).toBe(
    '# Proofs\n\n- [ ] Clear invoice\n- [ ] Send proofs to Ann\n',
  );
});

function markWords(editor: Editor) {
  const from = textPosition(editor, 'Market Square');
  editor.commands.setTextSelection({ from, to: from + 'Market Square'.length });
}

test.each<[string, (editor: Editor) => void, Parameters<typeof userEvent.click>[1]?]>([
  ['words', markWords],
  [
    'a line',
    (editor) => editor.commands.setNodeSelection(textPosition(editor, 'Market Square') - 1),
  ],
  [
    'table cells',
    (editor) => {
      const anchorCell = textPosition(editor, 'North') - 2;
      editor.commands.setCellSelection({ anchorCell, headCell: textPosition(editor, 'South') - 2 });
    },
  ],
  ['the whole page', (editor) => editor.commands.selectAll()],
  ['words, with Shift held,', markWords, { modifiers: ['Shift'] }],
])(
  'ticking a to-do lets go of %s marked elsewhere and writes in that to-do',
  async (_, mark, press) => {
    const source =
      '# Delivery\n\nMarket Square\n\n| North | South |\n| --- | --- |\n| Oak | Elm |\n\n## Time\n\n- [ ] Arrived\n- [ ] Sent\n';
    const editor = openPage(source);
    mark(editor);
    expect(editor.state.selection.empty).toBe(false);
    const box = page.getByRole('checkbox').first();

    await userEvent.click(box, press);
    await expect.element(box).toBeChecked();
    await userEvent.keyboard('9 am ');

    expect(markdown.serialize(editor.getJSON())).toBe(
      source.replace('- [ ] Arrived', '- [x] 9 am Arrived'),
    );
  },
);

test('Tab moves between checkboxes even when the caret is on a different line', async () => {
  const editor = openPage('- [ ] Open gate\n- [ ] Feed birds');
  editor.commands.setTextSelection(textPosition(editor, 'Feed'));
  const boxes = page.getByRole('checkbox');
  const first = boxes.first().element();
  assert(first instanceof HTMLInputElement);
  await expect.element(boxes.first()).toHaveAccessibleName('Open gate');
  first.focus();
  await userEvent.keyboard('{Tab} ');
  expect.soft(markdown.serialize(editor.getJSON())).toBe('- [ ] Open gate\n- [x] Feed birds\n');
  editor.commands.insertContentAt(textPosition(editor, 'birds'), 'the ');
  await expect.element(boxes.last()).toHaveAccessibleName('Feed the birds');
});

test.each(['\\\n  ', '\n  '])(
  'a checkbox is named by the first line of its task alone, ended by %j',
  async (lineEnd) => {
    openPage(`- [ ] Open the gate${lineEnd}by hand\n  - [ ] Check it\n`);
    const boxes = page.getByRole('checkbox');
    await expect.element(boxes.first()).toHaveAccessibleName('Open the gate');
    await expect.element(boxes.last()).toHaveAccessibleName('Check it');
  },
);

test('a link names the checkbox when the page opens and an empty task has a fallback', async () => {
  const editor = openPage('- [ ] [[Open gate]]\n- [ ] task');
  const boxes = page.getByRole('checkbox');
  await expect.element(boxes.first()).toHaveAccessibleName('Open gate');
  const from = textPosition(editor, 'task');
  editor.commands.deleteRange({ from, to: from + 4 });
  await expect.element(boxes.last()).toHaveAccessibleName('Checkbox');
});

test('each list marker and indent follow the words on that line', async () => {
  const editor = openPage('- שלום\n  1. فارسی\n- English\n- [ ] 12: زراعة النعناع');
  const items = [...editor.view.dom.querySelectorAll('li')];
  expect(items.map((item) => getComputedStyle(item).direction)).toEqual([
    'rtl',
    'rtl',
    'ltr',
    'rtl',
  ]);
  const [bullet, number, english, task] = items.map((item) => item.getBoundingClientRect());
  const list = page.getByRole('list').first().element().getBoundingClientRect();
  expect(bullet.right).toBeLessThan(list.right);
  expect(number.right).toBeLessThan(bullet.right);
  expect(english.left).toBeGreaterThan(list.left);
  const box = editor.view.dom.querySelector('input');
  if (!box) throw new Error('Missing task');
  expect(box.getBoundingClientRect().left).toBeGreaterThan(task.left + task.width / 2);
  await userEvent.click(box);
  expect(box.checked).toBe(true);
});

test.each(['-', '1.', '- [ ]'])(
  'a "%s" item in the other direction is still indented under its parent',
  (marker) => {
    const editor = openPage(
      [`${marker} שלום`, `    ${marker} Call`, `${marker} Report`, `    ${marker} דוח`].join('\n'),
    );
    const [hebrew, call, report, hebrewChild] = [...editor.view.dom.querySelectorAll('li')].map(
      (item) => item.getBoundingClientRect(),
    );
    expect(call.left).toBeGreaterThan(report.left);
    expect(hebrewChild.right).toBeLessThan(hebrew.right);
  },
);

test('a quote keeps its bar and gap beside its first words', () => {
  const editor = openPage('> 🪴 12: اردو\n\n> - שלום\n\n> > مرحبا\n\n> - First\n>\n> فارسی');
  const quotes = [...editor.view.dom.querySelectorAll('blockquote')];
  expect(quotes.map((quote) => getComputedStyle(quote).borderRightWidth)).toEqual([
    '3px',
    '3px',
    '3px',
    '3px',
    '0px',
  ]);
  expect(getComputedStyle(quotes[0]).paddingRight).toBe(getComputedStyle(quotes[0]).fontSize);
});

test('lifting the first stored nested step renumbers the remaining steps', async () => {
  const editor = openPage('- parent\n  1. one\n  2. two\n  3. three\n');
  restoreStoredNumbers(editor);
  editor.commands.setTextSelection(textPosition(editor, 'one'));
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  expect(markdown.serialize(editor.getJSON())).toBe('- parent\n- one\n  1. two\n  2. three\n');
});

test('steps below a lifted middle step count from 1', async () => {
  const editor = openPage('- parent\n  1. one\n  2. two\n  3. three\n');
  editor.commands.setTextSelection(textPosition(editor, 'two'));
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  expect(markdown.serialize(editor.getJSON())).toBe('- parent\n  1. one\n- two\n  1. three\n');
});

function moveStep(editor: Editor, words: string, before: string) {
  const { tr } = editor.state;
  const from = tr.doc.resolve(textPosition(editor, words)).before(-1);
  const step = tr.doc.nodeAt(from);
  assert(step);
  tr.delete(from, from + step.nodeSize);
  tr.insert(tr.doc.resolve(tr.mapping.map(textPosition(editor, before))).before(-1), step);
  editor.view.dispatch(tr.setMeta('uiEvent', 'drop'));
}

test.each([
  ['c', 'x', '4. a\n5. b\n\nNote\n\n12. c\n13. x\n14. y\n'],
  ['x', 'a', '4. x\n5. a\n6. b\n7. c\n\nNote\n\n12. y\n'],
])(
  'a step moved to the front of another list takes its first number: %s',
  (step, before, expected) => {
    const editor = openPage('4. a\n5. b\n6. c\n\nNote\n\n12. x\n13. y\n');
    moveStep(editor, step, before);
    expect(markdown.serialize(editor.getJSON())).toBe(expected);
  },
);

test('a step lifted into a list with a gap leaves the gap', async () => {
  const editor = openPage('1. a\n   1. x\n5. b\n');
  editor.commands.setTextSelection(textPosition(editor, 'x'));
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  expect(markdown.serialize(editor.getJSON())).toBe('1. a\n2. x\n5. b\n');
});

test('bold text leaves the numbers of two lists as they are', async () => {
  const editor = openPage('1. one\n1. two\n1. three\n');
  editor.commands.setTextSelection(textPosition(editor, 'two'));
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  editor.chain().selectAll().toggleBold().run();
  expect(markdown.serialize(editor.getJSON())).toBe('1. **one**\n\n**two**\n\n1. **three**\n');
});

test('a step moved above its list leaves the first number where it was', () => {
  const editor = openPage('Intro\n\n4. one\n5. two\n6. three\n');
  const { tr } = editor.state;
  const list = tr.doc.child(1);
  const from = tr.doc.resolve(textPosition(editor, 'two')).before(-1);
  tr.delete(from, from + list.child(1).nodeSize).insert(0, list.copy(Fragment.from(list.child(1))));
  editor.view.dispatch(tr.setMeta('uiEvent', 'drop'));
  expect(markdown.serialize(editor.getJSON())).toBe('4. two\n\nIntro\n\n4. one\n5. three\n');
});

test.each([
  ['a start of its own', '8. next'],
  ['another sign', '2) next'],
])('a list with %s stays one when the note above it goes', (_what, below) => {
  const editor = openPage(`1. one\n\nnote\n\n${below}\n`);
  const note = editor.state.doc.resolve(textPosition(editor, 'note'));
  editor.commands.deleteRange({ from: note.before(), to: note.after() });
  expect(editor.state.doc.childCount).toBe(2);
  expect(editor.state.doc.child(1).attrs.start).toBe(Number.parseInt(below, 10));
});

test('pasting a paragraph and steps before a stored step continues the list', async () => {
  const editor = await mountClipboardEditor('1. one\n2. two\n3. three\n');
  restoreStoredNumbers(editor);
  editor.commands.setTextSelection(textPosition(editor, 'two'));
  dispatchPaste(editor, { 'text/plain': 'Note\n\n1. red\n2. blue\n' }, []);
  expect(markdown.serialize(editor.getJSON())).toBe(
    '1. one\n\nNote\n\n2. red\n3. blue\n4. two\n5. three\n',
  );
});

function showsCursors(awareness: Awareness) {
  const element = () => document.createElement('span');
  return Extension.create({
    name: 'otherCursors',
    addProseMirrorPlugins: () => [
      collaborationCursorOverlayPlugin(awareness, {
        documentPath: 'page.md',
        caretBuilder: () => ({ caret: element(), label: element() }),
        selectionBuilder: () => ({ class: 'other' }),
      }),
    ],
  });
}

function seesSomeoneAt(person: Parameters<typeof placePeerCaret>[0], after: string) {
  const peer = placePeerCaret(person, after);
  expect(isAloneOnPage(person.editor.state)).toBe(false);
  return peer;
}

function leaves({ editor, provider }: Parameters<typeof placePeerCaret>[0], peer: Awareness) {
  assert(provider.awareness);
  peer.setLocalState(null);
  const left = encodeAwarenessUpdate(peer, [peer.clientID]);
  applyAwarenessUpdate(provider.awareness, left, 'remote');
  expect(isAloneOnPage(editor.state)).toBe(true);
}

function writers(source: ReturnType<typeof markdown.parse>, caret: string) {
  const brain = new Awareness(new Y.Doc());
  onTestFinished(retainBrainHumanPresence({ awareness: brain }));
  onTestFinished(() => brain.destroy());
  const docs = [new Y.Doc(), new Y.Doc()].sort((a, b) => a.clientID - b.clientID);
  prosemirrorJSONToYXmlFragment(
    getSchema(sharedExtensions),
    source,
    docs[0].getXmlFragment('default'),
  );
  const sync = () => {
    Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0]), 'peer');
    Y.applyUpdate(docs[0], Y.encodeStateAsUpdate(docs[1]), 'peer');
  };
  sync();
  const people = docs.map((doc) => {
    const stored = Y.encodeStateAsUpdate(doc);
    const awareness = new Awareness(doc);
    const clipboard = createEditorClipboard({});
    const host = document.body.appendChild(document.createElement('div'));
    const editor = new Editor({
      element: host,
      extensions: [
        ...sharedExtensions,
        Collaboration.configure({ document: doc }),
        showsCursors(awareness),
      ],
      editorProps: clipboard.editorProps,
    });
    clipboard.attach(editor.view);
    onTestFinished(() => {
      editor.destroy();
      host.remove();
      awareness.destroy();
      doc.destroy();
    });
    expect(Y.encodeStateAsUpdate(doc)).toEqual(stored);
    editor.commands.setTextSelection(textPosition(editor, caret));
    return { editor, provider: { awareness } };
  });
  const expectBoth = async (expected: string) => {
    sync();
    await expect.poll(() => markdown.serialize(people[0].editor.getJSON())).toBe(expected);
    sync();
    for (const { editor } of people)
      expect.soft(markdown.serialize(editor.getJSON())).toBe(expected);
  };
  return { first: people[0], second: people[1], expectBoth };
}

const betweenSteps: Record<string, (editor: Editor) => unknown> = {
  'made a step with the button': (editor) => editor.commands.toggleOrderedList(),
  'made a step by typing its number': () => userEvent.keyboard('{Home}3. '),
  'taken out': () => userEvent.keyboard('{End}{Backspace>5/}'),
  'replaced by pasted steps': (editor) => {
    editor.commands.selectParentNode();
    dispatchPaste(editor, { 'text/html': '<ol><li>red</li><li>blue</li></ol>' }, []);
  },
};

test.each([
  ['made a step with the button', 'three', '3. note\n\n4. last three\n5. four'],
  ['made a step by typing its number', 'three', '3. note\n\n4. last three\n5. four'],
  ['taken out', 'three', '\n3. last three\n4. four'],
  ['replaced by pasted steps', 'three', '3. red\n4. blue\n\n5. last three\n6. four'],
  ['made a step with the button', 'two', '3. note\n\n4. three\n5. four'],
  ['taken out', 'two', '\n3. three\n4. four'],
])(
  'a line between two parts of a list %s keeps what someone else writes at "%s"',
  async (how, writtenAt, rest) => {
    const source = '1. one\n2. two\n\nnote\n\n3. three\n4. four\n';
    for (const isReversed of [false, true]) {
      const { first, second, expectBoth } = writers(markdown.parse(source), 'note');
      const [mine, theirs] = isReversed ? [second, first] : [first, second];
      seesSomeoneAt(mine, writtenAt);
      mine.editor.view.focus();
      await betweenSteps[how](mine.editor);
      theirs.editor.commands.insertContentAt(textPosition(theirs.editor, writtenAt), 'last ');
      const above = writtenAt === 'two' ? 'last two' : 'two';
      await expectBoth(`1. one\n2. ${above}\n${rest}\n`);
    }
  },
);

test.each(['two', 'three', 'elsewhere'])(
  'two parts of a list join once the one at "%s" has left the page',
  async (place) => {
    const { first, expectBoth } = writers(
      markdown.parse('1) one\n2) two\n\nnote\n\n3) three\n4) four\n\nelsewhere\n'),
      'note',
    );
    const { editor } = first;
    const peer = seesSomeoneAt(first, place);
    editor.commands.toggleOrderedList();
    editor.view.focus();
    await userEvent.keyboard('{End}{Enter}new');
    await expectBoth('1) one\n2) two\n3) note\n4) new\n\n5) three\n6) four\n\nelsewhere\n');

    leaves(first, peer);
    await userEvent.keyboard('{Enter}last');
    await expectBoth('1) one\n2) two\n3) note\n4) new\n5) last\n6) three\n7) four\n\nelsewhere\n');
  },
);

test('bullets between two parts of a list become steps where they stand while someone else is there', async () => {
  const { first, second, expectBoth } = writers(
    markdown.parse('1. one\n\n- red\n- note\n- blue\n\n2. two\n'),
    'note',
  );
  const peer = seesSomeoneAt(first, 'one');
  first.editor.commands.toggleOrderedList();
  second.editor.commands.insertContentAt(textPosition(second.editor, 'one'), 'last ');
  second.editor.commands.insertContentAt(textPosition(second.editor, 'blue'), 'last ');
  await expectBoth('1. last one\n\n2. red\n3. note\n4. last blue\n\n5. two\n');

  leaves(first, peer);
  first.editor.commands.setTextSelection(textPosition(first.editor, 'note') + 4);
  first.editor.view.focus();
  await userEvent.keyboard('{Enter}new');
  await expectBoth('1. last one\n2. red\n3. note\n4. new\n5. last blue\n6. two\n');
});

test('two people who change other lines leave two parts of a list as they are', async () => {
  const { first, second, expectBoth } = writers(
    markdown.parse('red\n\nblue\n\n1. one\n\nnote\n\n2. two\n\nred\n\nblue\n'),
    'note',
  );
  const peer = seesSomeoneAt(first, 'two');
  first.editor.commands.deleteNode('paragraph');
  await expectBoth('red\n\nblue\n\n1. one\n\n2. two\n\nred\n\nblue\n');

  leaves(first, peer);
  for (const [{ editor }, word] of [
    [first, 'red'],
    [second, 'blue'],
  ] as const) {
    const { tr, doc } = editor.state;
    doc.descendants((node, pos) => {
      if (node.text === word) tr.insertText('x', tr.mapping.map(pos), tr.mapping.map(pos + 1));
    });
    editor.view.dispatch(tr);
  }
  await expectBoth('xed\n\nxlue\n\n1. one\n\n2. two\n\nxed\n\nxlue\n');
});

test('two people who take out the line between two parts at once keep each step once', async () => {
  const { first, second, expectBoth } = writers(
    markdown.parse('1. one\n\nnote\n\n2. two\n'),
    'note',
  );
  for (const person of [first, second]) seesSomeoneAt(person, 'note');
  for (const { editor } of [first, second]) {
    editor.commands.deleteNode('paragraph');
    expect(editor.state.doc.textContent).toBe('onetwo');
  }
  await expectBoth('1. one\n\n2. two\n');
});

test('two people in the first of three parts leave the others as they are', async () => {
  const { first, second, expectBoth } = writers(
    markdown.parse('1. one\n2. two\n\nnote\n\n3. three\n\nline\n\n4. four\n'),
    'note',
  );
  const peer = seesSomeoneAt(first, 'three');
  for (const line of ['note', 'line']) {
    first.editor.commands.setTextSelection(textPosition(first.editor, line));
    first.editor.commands.deleteNode('paragraph');
  }
  await expectBoth('1. one\n2. two\n\n3. three\n\n4. four\n');

  leaves(first, peer);
  const other = seesSomeoneAt(first, 'two');
  seesSomeoneAt(second, 'one');
  for (const [{ editor }, step] of [
    [first, 'one'],
    [second, 'two'],
  ] as const) {
    const end = textPosition(editor, step) + step.length;
    editor.view.dispatch(editor.state.tr.delete(end - 1, end));
  }
  await expectBoth('1. on\n2. tw\n\n3. three\n\n4. four\n');

  leaves(first, other);
  first.editor.commands.setTextSelection(textPosition(first.editor, 'tw') + 2);
  first.editor.view.focus();
  await userEvent.keyboard('{Enter}new');
  await expectBoth('1. on\n2. tw\n3. new\n4. three\n5. four\n');
});

test('a new step joins the part above while someone else changes the next ones', async () => {
  const { first, second, expectBoth } = writers(
    markdown.parse('1. one\n2. two\n\nnote\n\n3. three\n\nline\n\n4. four\n'),
    'note',
  );
  seesSomeoneAt(first, 'four');
  first.editor.commands.setTextSelection(textPosition(first.editor, 'line'));
  first.editor.commands.deleteNode('paragraph');
  await expectBoth('1. one\n2. two\n\nnote\n\n3. three\n\n4. four\n');

  seesSomeoneAt(second, 'note');
  first.editor.commands.setTextSelection(textPosition(first.editor, 'note'));
  first.editor.commands.toggleOrderedList();
  const end = textPosition(second.editor, 'four') + 'four'.length;
  second.editor.view.dispatch(second.editor.state.tr.delete(end - 1, end));
  await expectBoth('1. one\n2. two\n3. note\n\n4. three\n\n5. fou\n');
});

test('parts of a list join together with those of the list inside it', async () => {
  const { first, expectBoth } = writers(
    markdown.parse('1. one\n\nnote\n\n2. two\n   1. red\n\n   line\n\n   2. blue\n3. three\n'),
    'note',
  );
  const { editor } = first;
  const peer = seesSomeoneAt(first, 'three');
  editor.commands.deleteNode('paragraph');
  await expectBoth('1. one\n\n2. two\n\n   1. red\n\n   line\n\n   2. blue\n3. three\n');

  leaves(first, peer);
  const line = editor.state.doc.resolve(textPosition(editor, 'line'));
  editor.view.dispatch(editor.state.tr.delete(line.before(), line.after()));
  await expectBoth('1. one\n2. two\n\n   1. red\n   2. blue\n3. three\n');
});

test.each([
  [
    '{Delete}',
    '- Pack\n- Bring |tools\n\n## Then\n\n1. Find |wood\n2. Sand\n',
    '- Pack\n- Bring wood\n\n2. Sand\n',
  ],
  [
    '{Backspace}',
    '- [x] Bring |tools\n\n## Then\n\n6) Find\n7) Glue |wood\n8) Sand\n',
    '- [x] Bring wood\n\n8) Sand\n',
  ],
  [
    '{ControlOrMeta>}x{/ControlOrMeta}',
    '1. Bring |tools\n\n- [ ] Find |wood\n- [x] Sand\n',
    '1. Bring wood\n\n- [x] Sand\n',
  ],
  ['a', '- Bring |tools\n\n1. Find |wood\n2. Sand\n', '- Bring awood\n\n2. Sand\n'],
  [
    '{Delete}',
    '- Pack\n- |Bring tools\n\n1. Find wood\n2. |Glue\n3. Sand\n',
    '- Pack\n\n2. Glue\n3. Sand\n',
  ],
  [
    '{Delete}',
    '- Pack\n  - Bring |tools\n\n## Then\n\n6. Find |wood\n7. Sand\n',
    '- Pack\n  - Bring wood\n\n7. Sand\n',
  ],
  [
    '{Delete}',
    '- Bring |tools\n\n## Then\n\n- [ ] Find |wood\n- [x] Sand\n',
    '- Bring wood\n- [x] Sand\n',
  ],
  [
    '{Delete}',
    '1. Bring |tools\n\n## Then\n\n6) Find |wood\n7) Sand\n',
    '1. Bring wood\n2. Sand\n',
  ],
])(
  '%s across two lists leaves the items below their kind and the other writer’s edit (#%#)',
  async (keys, marked, expected) => {
    const source = marked.replaceAll('|', '');
    const [, cut, rest] = marked.split('|').map((words) => words.split(/[ \n]/)[0]);
    const { first, second, expectBoth } = writers(markdown.parse(source), cut);
    seesSomeoneAt(first, 'Sand');
    const { editor } = first;
    editor.commands.setTextSelection({
      from: textPosition(editor, cut),
      to: textPosition(editor, rest),
    });
    editor.view.focus();
    await userEvent.keyboard(keys);
    second.editor.commands.insertContentAt(textPosition(second.editor, 'Sand'), 'Then ');
    await expectBoth(expected.replace('Sand', 'Then Sand'));
    editor.commands.undo();
    await expectBoth(source.replace('Sand', 'Then Sand'));
  },
);

test.each([
  ['in the line where the cut ends', '- Bring tools\n\n1. Find wood\n2. Sand\n', 'wood', 'wood'],
  [
    'in a step below that line, later',
    '- Bring tools\n\n1. Find wood\n   1. Glue\n2. Sand\n',
    'Glue',
    'Sand',
  ],
])(
  'words someone else writes %s outlast a cut across two lists and its undo',
  async (_where, source, line, seenAt) => {
    const { first, second, expectBoth } = writers(markdown.parse(source), line);
    seesSomeoneAt(first, seenAt);
    const { editor } = first;
    second.editor.commands.setTextSelection(textPosition(second.editor, line) + line.length);
    editor.commands.setTextSelection({
      from: textPosition(editor, 'tools'),
      to: textPosition(editor, 'wood'),
    });
    editor.view.focus();
    await userEvent.keyboard('{Delete}');
    const joined = markdown.serialize(editor.getJSON());
    await expectBoth(joined);
    second.editor.commands.insertContent(' twice');
    await expectBoth(joined.replace(line, `${line} twice`));
    editor.commands.undo();
    await expectBoth(source.replace(line, `${line} twice`));
  },
);

test.each([
  [
    'moving a bullet marked down into its steps',
    '- Pack\n- Bring tools\n  1. Find wood\n  2. Saw\n- Sand\n',
    'Bring',
    'wood',
    () => userEvent.keyboard('{ControlOrMeta>}{Shift>}{ArrowDown}{/Shift}{/ControlOrMeta}'),
    '- Pack\n- Sand\n- Bring tools\n  1. Find wood\n  2. Saw\n',
  ],
  [
    'making steps of bullets that are marked from the line above',
    'Then\n\n- Bring tools\n- Find wood\n- Sand\n',
    'Then',
    'wood',
    async (editor: Editor) => editor.commands.toggleOrderedList(),
    'Then\n\n1. Bring tools\n2. Find wood\n3. Sand\n',
  ],
])('%s leaves every item in its list', async (_what, source, start, end, act, expected) => {
  const { first, expectBoth } = writers(markdown.parse(source), start);
  const { editor } = first;
  const from = textPosition(editor, start) + (start === 'Then' ? start.length : 0);
  editor.commands.setTextSelection({ from, to: textPosition(editor, end) });
  editor.view.focus();
  await act(editor);
  await expectBoth(expected);
});

test.each([
  [
    'a bullet into a step below another item',
    '- Pack\n  - Bring |tools\n- Build\n  1. Find |wood\n  2. Sand\n',
    '- Pack\n  - Bring wood\n  2. Sand\n',
  ],
  [
    'a step into bullets, with steps below that go on',
    '1. Bring |tools\n\n- Find |wood\n- Glue\n\n2. Sand\n3. Saw\n',
    '1. Bring wood\n\n- Glue\n\n2. Sand\n3. Saw\n',
  ],
  [
    'the end of a bullet to the beginning of a step',
    '- Bring tools|\n\n1. |Find wood\n2. Sand\n',
    '- Bring toolsFind wood\n\n2. Sand\n',
  ],
])('deleting from %s leaves what stands below it', async (_what, marked, expected) => {
  const [above, cut, below] = marked.split('|');
  const { first, expectBoth } = writers(markdown.parse(above + cut + below), 'Bring');
  const { editor } = first;
  const from = cut.startsWith('\n')
    ? textPosition(editor, 'tools') + 'tools'.length
    : textPosition(editor, 'tools');
  editor.commands.setTextSelection({ from, to: textPosition(editor, below.slice(0, 4)) });
  editor.view.focus();
  await userEvent.keyboard('{Delete}');
  await expectBoth(expected);
});

test('undoing a deletion on a stored list keeps the other writer’s words', async () => {
  const source = markdown.parse('1. one\n2. two\n3. three\n4. four\n');
  const steps = source.content?.[0].content;
  assert(steps);
  steps.forEach((item, i) => {
    item.attrs = { ...item.attrs, sourceOrdinal: i + 1 };
  });
  const { first, second, expectBoth } = writers(source, 'four');
  const { editor } = first;
  const step = editor.state.doc.resolve(textPosition(editor, 'two'));
  editor.view.dispatch(editor.state.tr.delete(step.before(-1), step.after(-1)));
  second.editor.commands.insertContentAt(textPosition(second.editor, 'four'), 'last ');
  await expectBoth('1. one\n2. three\n3. last four\n');
  editor.commands.undo();
  await expectBoth('1. one\n2. two\n3. three\n4. last four\n');
  editor.commands.redo();
  await expectBoth('1. one\n2. three\n3. last four\n');
});

test('lifting a checked task on a stored page closes the gap', () => {
  const editor = openPage('5. [x] one\n6. [x] two\n7. [x] three\n');
  restoreStoredNumbers(editor);
  const from = textPosition(editor, 'two');
  editor
    .chain()
    .setTextSelection({ from, to: from + 3 })
    .toggleTaskList()
    .run();
  expect(markdown.serialize(editor.getJSON())).toBe('5. [x] one\n\ntwo\n\n6. [x] three\n');
});

test('dropping a paragraph between two steps carries the count into the new list', () => {
  const editor = openPage('5) one\n6) two\n7) three\n\nNote\n');
  const { tr } = editor.state;
  const note = tr.doc.child(1);
  const between = tr.doc.resolve(textPosition(editor, 'two')).before(-1);
  tr.delete(tr.doc.child(0).nodeSize, tr.doc.content.size).insert(between, note);
  editor.view.dispatch(tr.setMeta('uiEvent', 'drop'));
  expect(markdown.serialize(editor.getJSON())).toBe('5) one\n\nNote\n\n6) two\n7) three\n');
});

test('typing the next number adds a lifted step back to the list', async () => {
  const source = '1. one\n2. two\n3. three\n';
  const editor = openPage(source);
  editor.commands.setTextSelection(textPosition(editor, 'two'));
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}2. ');
  expect(markdown.serialize(editor.getJSON())).toBe(source);
});

test('splitting the first part again keeps both continuations in order', async () => {
  const editor = openPage('1. one\n2. two\n3. three\n4. four\n');
  editor.commands.setTextSelection(textPosition(editor, 'three'));
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  editor.commands.setTextSelection(textPosition(editor, 'one') + 3);
  await userEvent.keyboard('{Enter}{Enter}note');
  expect(markdown.serialize(editor.getJSON())).toBe(
    '1. one\n\nnote\n\n2. two\n\nthree\n\n3. four\n',
  );
});

test.each(['-', '+', '*', '1.', '2)', '[ ]', '[x]', '- [ ]'])(
  'typing %s and a space in a cell keeps the marker as text',
  async (marker) => {
    const editor = openPage('| Notes |\n| --- |\n| |\n');
    const cell = editor.view.dom.querySelector('td');
    assert(cell);
    await userEvent.click(cell);
    await userEvent.keyboard(`${marker.replaceAll('[', '[[')} 12 pens`);

    expect(cell.textContent).toBe(`${marker} 12 pens`);
  },
);
