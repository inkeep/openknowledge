import type { Editor } from '@tiptap/core';
import { Slice } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import { expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from '../clipboard/clipboard-editor.test-helper';
import {
  joinQuickChangesIntoOneUndoStep,
  readUndoManager,
  textPosition,
} from '../editor-rig.test-helper';
import { putDroppedPiece } from './put-dropped-piece';

const page = `<Callout>
  <Tabs>
    <Tab label="Spring">
      ## Sow carrots
    </Tab>

    <Tab label="Fall">
      Pick apples.
    </Tab>
  </Tabs>
</Callout>

Water daily.
`;
const tabsInItem = `  <Tabs>
    <Tab label="Spring">
      Sow carrots
    </Tab>

    <Tab label="Fall">
      Pick apples.
    </Tab>
  </Tabs>
`;

function endOfSpring(editor: Editor): number {
  return editor.state.doc.resolve(textPosition(editor, 'Pick apples.')).before(-1) - 1;
}

test.each([
  { way: 'Up', becomes: ['Sow carrots!', 'Pick apples.', 'Water daily.', 'Eat well.'] },
  { way: 'Down', becomes: ['Water daily.', 'Eat well.', 'Sow carrots!', 'Pick apples.'] },
])(
  'a letter typed after Arrow$way has moved the tabs by a mark from the open one to the line below takes no word of the other',
  async ({ way, becomes }) => {
    const editor = await mountClipboardEditor(`Water daily.\n\n${tabsInItem}\nEat well.\n`);
    editor.view.focus();
    editor.commands.setTextSelection({
      from: textPosition(editor, 'Sow carrots') + 'Sow carrots'.length,
      to: textPosition(editor, 'Eat well.'),
    });

    await userEvent.keyboard(`{ControlOrMeta>}{Shift>}{Arrow${way}}{/Shift}{/ControlOrMeta}!`);

    const lines = markdown
      .serialize(editor.getJSON())
      .split('\n')
      .map((line) => line.trim());
    expect(lines.filter((line) => line !== '' && !line.startsWith('<'))).toEqual(becomes);
  },
);

test.each([
  { ends: 'in the tab before it', head: (_: number, group: number) => group + 4, left: 'Bake ' },
  {
    ends: 'between two tabs before it',
    head: (_: number, group: number) => group + 1,
    left: 'Bake ',
  },
  { ends: 'in the tab behind it', head: (end: number) => end, left: 'bread.' },
])(
  'a mark that the browser stretches from an open tab to a place $ends stays in that tab',
  async ({ head, left }) => {
    const tab = (label: string, line: string) =>
      `  <Tab label="${label}">\n    ${line}\n  </Tab>\n`;
    const tabs = [tab('Garden', 'Plant beans.'), tab('Kitchen', 'Bake bread.')];
    const editor = await mountClipboardEditor(
      `<Tabs>\n${[...tabs, tab('Garage', 'Mend shelves.')].join('\n')}</Tabs>\n\nFinish chores.\n`,
    );
    await userEvent.click(editor.view.dom.querySelectorAll('[role="tab"]')[1]);
    editor.view.focus();
    const { doc } = editor.state;
    const $anchor = doc.resolve(textPosition(editor, 'bread.'));
    const end = head(textPosition(editor, 'shelves.'), $anchor.before(-2));
    const [start, stretched] = [$anchor.pos, end].map((pos) => editor.view.domAtPos(pos));

    getSelection()?.setBaseAndExtent(start.node, start.offset, stretched.node, stretched.offset);

    await expect
      .poll(() => doc.textBetween(editor.state.selection.from, editor.state.selection.to, '|'))
      .toBe(left);
  },
);

test('steps put down between the steps of another list stay marked from word to word', async () => {
  const editor = await mountClipboardEditor('1. Pack\n2. Drive\n');
  const { tr, schema } = editor.state;
  const steps = schema.nodeFromJSON(markdown.parse('1. Swim\n2. Eat\n')).child(0).content;
  const behindFirstStep = tr.doc.resolve(textPosition(editor, 'Pack')).after(2);

  putDroppedPiece(editor.view, tr, behindFirstStep, new Slice(steps, 0, 0));

  const { $from, $to } = tr.selection;
  expect([$from, $to].map(({ parent }) => parent.textContent)).toEqual(['Swim', 'Eat']);
});

test.each(['{Backspace}', '{Delete}'])(
  '%s over a mark from the end of a line to the start of the only line of the tab below takes no letter',
  async (key) => {
    const editor = await mountClipboardEditor(`Water daily.\n\n${tabsInItem}`);
    editor.view.focus();
    editor.commands.setTextSelection({
      from: textPosition(editor, 'Water daily.') + 'Water daily.'.length,
      to: textPosition(editor, 'Sow'),
    });
    const written = markdown.serialize(editor.getJSON());

    await userEvent.keyboard(key);

    expect(markdown.serialize(editor.getJSON())).toBe(written);
  },
);

test('pasting blocks from the start of a tab heading keeps the other panel in the saved page', async () => {
  const editor = await mountClipboardEditor(page);
  editor.commands.setTextSelection({
    from: textPosition(editor, 'Sow'),
    to: textPosition(editor, 'daily.'),
  });
  const data = new DataTransfer();
  data.setData('text/plain', '## New crops\n\nPick peas');
  dispatchClipboardEvent(editor, 'paste', data);

  editor.view.dispatch(editor.state.tr.insertText('!'));
  expect(markdown.serialize(editor.getJSON())).toBe(
    page.replace('Sow carrots', 'New crops\n\n      Pick peas!').replace('Water daily.', 'daily.'),
  );
});

test('words typed after a divider pasted over a heading and a line stay in the open tab', async () => {
  const editor = await mountClipboardEditor(page.replace('carrots', 'carrots\n\n      Thin them.'));
  editor.view.focus();
  editor.commands.setTextSelection({
    from: textPosition(editor, 'Sow'),
    to: textPosition(editor, 'daily.'),
  });
  const data = new DataTransfer();
  data.setData('text/html', '<p>New crops</p><hr>');
  dispatchClipboardEvent(editor, 'paste', data);
  await userEvent.keyboard('Peas');

  expect(markdown.serialize(editor.getJSON())).toBe(
    page
      .replace('## Sow carrots', 'New crops\n\n      ---\n\n      Peas')
      .replace('Water daily.', 'daily.'),
  );
});

test.each([
  {
    where: 'above the tabs',
    source: page.replace('  <Tabs>', '  <Chart />\n\n  <Tabs>'),
    above: '',
    below: 'carrots',
    typed: page.replace('  <Tabs>', '  Peas\n\n  <Tabs>').replace('Sow carrots', 'carrots'),
  },
  {
    where: 'below an empty block of code, in callouts that go with it,',
    source: page.replace(
      '<Callout>',
      '```\n\n```\n\n<Callout>\n<Callout>\n<Chart />\n</Callout>\n</Callout>\n\n<Callout>\nRake leaves.\n',
    ),
    above: '',
    before: 4,
    below: 'carrots',
    typed: `\`\`\`\n\n\`\`\`\n\nPeas\n\n${page.replace('Sow carrots', 'carrots')}`,
  },
  {
    where: 'above a list item that holds the tabs',
    source: `<Chart />\n\n- Plan beds.\n\n${tabsInItem}`,
    above: '',
    before: 0,
    below: 'carrots',
    typed: `Peas\n\n- ${tabsInItem.trimStart().replace('Sow carrots', 'carrots')}`,
  },
  {
    where: 'above the tabs, after a line break,',
    source: page.replace('  <Tabs>', '  <Chart />\n\n  <Tabs>'),
    above: '',
    below: 'carrots',
    keys: '{Shift>}{Enter}{/Shift}Peas',
    typed: page.replace('  <Tabs>', '  \\\n  Peas\n\n  <Tabs>').replace('Sow carrots', 'carrots'),
  },
  {
    where: 'below a line in the open tab',
    source: page.replace('Sow carrots', 'Sow carrots\n\n      <Chart />'),
    above: 'Sow carrots',
    below: 'daily.',
    typed: page
      .replace('Sow carrots', 'Sow carrots\n\n      Peas')
      .replace('Water daily.', 'daily.'),
  },
])(
  'a word typed over a component $where and words behind it stands on a line where the component stood',
  async ({ source, above, before = 1, below, keys = 'Peas', typed }) => {
    const editor = await mountClipboardEditor(source);
    editor.view.focus();
    const { tr, doc } = editor.state;
    const start = above ? textPosition(editor, above) + above.length + 1 : before;
    editor.view.dispatch(
      tr.setSelection(TextSelection.create(doc, start, textPosition(editor, below))),
    );
    await userEvent.keyboard(keys);

    expect(markdown.serialize(editor.getJSON())).toBe(typed);
  },
);

test.each([
  {
    what: 'a part of the words',
    source: page,
    to: (editor: Editor) => textPosition(editor, 'carrots'),
    left: page.replace('Sow carrots', 'carrots'),
  },
  {
    what: 'all of the words',
    source: page,
    to: (editor: Editor) => textPosition(editor, 'carrots') + 'carrots'.length,
    left: page.replace('## Sow carrots', '##'),
  },
  {
    what: 'the only component',
    source: page.replace('## Sow carrots', '<Chart />'),
    to: endOfSpring,
    left: page.replace('      ## Sow carrots', ''),
  },
])('a word typed over bold words and $what in a tab is bold', async ({ source, to, left }) => {
  const editor = await mountClipboardEditor(`Pack **tools**.\n\n${source}`);
  editor.view.focus();
  editor.commands.setTextSelection({ from: textPosition(editor, 'tools'), to: to(editor) });
  await userEvent.keyboard('Peas');

  expect(markdown.serialize(editor.getJSON())).toBe(`Pack **Peas**\n\n${left}`);
});

test.each([
  { over: 'a heading', line: '## Plan beds', pasted: '## New crops\n\nPick peas' },
  { over: 'code', line: '```\nPlan beds\n```', pasted: 'Pick peas' },
])(
  'a tab whose only component goes with $over above it when one pastes takes the next words',
  async ({ line, pasted }) => {
    const editor = await mountClipboardEditor(
      `${line}\n\n${page.replace('## Sow carrots', '<Chart />')}`,
    );
    editor.commands.setTextSelection({
      from: textPosition(editor, 'Plan'),
      to: endOfSpring(editor),
    });
    const data = new DataTransfer();
    data.setData('text/plain', pasted);
    dispatchClipboardEvent(editor, 'paste', data);

    await userEvent.click(editor.view.dom.querySelectorAll('[role="tabpanel"]')[0]);
    await userEvent.keyboard('Later');
    expect(markdown.serialize(editor.getJSON())).toBe(
      `${line.replace('Plan beds', pasted.replace('## ', ''))}\n\n${page.replace('## Sow carrots', 'Later')}`,
    );
  },
);

test('cutting out of a tab copies the marked words without the surrounding callout', async () => {
  const editor = await mountClipboardEditor(page);
  editor.commands.setTextSelection({
    from: textPosition(editor, 'Sow'),
    to: textPosition(editor, ' daily.'),
  });
  const data = new DataTransfer();
  dispatchClipboardEvent(editor, 'cut', data);

  expect(data.getData('text/plain').trim()).toBe('## Sow carrots\n\nWater');
});

const isMac = navigator.platform.startsWith('Mac');

test.each(['{Shift>}{Enter}{/Shift}', '{ControlOrMeta>}{Enter}{/ControlOrMeta}'])(
  'a line break with %s in place of words across the edge of a tab stays in that tab',
  async (keys) => {
    const editor = await mountClipboardEditor(page.replace('## Sow', 'Sow'));
    editor.view.focus();
    editor.commands.setTextSelection({
      from: textPosition(editor, 'carrots'),
      to: textPosition(editor, 'daily.'),
    });
    await userEvent.keyboard(`${keys}with care`);

    expect(markdown.serialize(editor.getJSON())).toBe(
      page.replace('## Sow carrots', 'Sow \\\n      with care').replace('Water daily.', 'daily.'),
    );
  },
);

test.each([
  '{Alt>}{Enter}{/Alt}',
  '{Alt>}{Shift>}{Enter}{/Shift}{/Alt}',
  isMac ? '{Control>}{Shift>}{Enter}{/Shift}{/Control}' : '{Meta>}{Shift>}{Enter}{/Shift}{/Meta}',
])('%s, which breaks no line, leaves words across the edge of a tab alone', async (keys) => {
  const editor = await mountClipboardEditor(page);
  editor.view.focus();
  editor.commands.setTextSelection({
    from: textPosition(editor, 'carrots'),
    to: textPosition(editor, 'daily.'),
  });
  await userEvent.keyboard(keys);

  expect(markdown.serialize(editor.getJSON())).toBe(page);
});

test('one Undo takes back a word typed across the edge of a tab', async () => {
  const editor = await mountClipboardEditor(page, null, { shared: new Y.Doc() });
  await expect.poll(() => editor.view.dom.querySelector('[role="tab"]')).not.toBeNull();
  readUndoManager(editor)?.clear();
  joinQuickChangesIntoOneUndoStep(editor);
  editor.view.focus();
  editor.commands.setTextSelection({
    from: textPosition(editor, 'carrots'),
    to: textPosition(editor, 'daily.'),
  });

  await userEvent.keyboard('p');
  await expect.poll(() => editor.view.dom.querySelector('[data-ok-fresh-block]')).toBeNull();
  await userEvent.keyboard('eas');
  expect(markdown.serialize(editor.getJSON())).toBe(
    page.replace('carrots', 'peas').replace('Water daily.', 'daily.'),
  );

  editor.commands.undo();
  expect(markdown.serialize(editor.getJSON())).toBe(page);
});

test('typing a list marker across the edge of a tab keeps the hidden panel', async () => {
  const editor = await mountClipboardEditor(page.replace('## Sow carrots', '-draft'));
  editor.view.focus();
  editor.commands.setTextSelection({
    from: textPosition(editor, 'draft'),
    to: textPosition(editor, 'daily.'),
  });
  await userEvent.keyboard(' ');

  expect(markdown.serialize(editor.getJSON())).toBe(
    page.replace('## Sow carrots', '- ').replace('Water daily.', 'daily.'),
  );
});
