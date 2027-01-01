import { GapCursor } from '@tiptap/pm/gapcursor';
import { expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { insertLocal, textPosition } from '../editor-rig.test-helper';
import { buildPageEditor, savedMarkdown, showOnPage } from '../page-editor.test-helper';
import { applyRemoteChange } from '../pattern-d-provider.test-helper';

function lineWith(page: Y.Doc, words: string): Y.XmlText {
  const lines = page
    .getXmlFragment('default')
    .createTreeWalker((node) => node instanceof Y.XmlText);
  for (const line of lines)
    if (line instanceof Y.XmlText && line.toString().includes(words)) return line;
  throw new Error(`nobody wrote "${words}"`);
}

async function openPageAt(markdown: string, words: string) {
  const { editor, shared } = buildPageEditor(markdown);
  await showOnPage(editor);
  const putCaretBehind = (text: string) =>
    editor.commands.setTextSelection(textPosition(editor, text) + text.length);
  putCaretBehind(words);
  const colleagueAdds = (added: string, behind = words) =>
    applyRemoteChange(shared, (theirs) => {
      const line = lineWith(theirs, behind);
      line.insert(line.toString().indexOf(behind) + behind.length, added);
    });
  return { editor, shared, putCaretBehind, colleagueAdds };
}

test.each([
  ['a line', 'Pack the tent\n\nDrive\n', 'Pack the tent and the stove\n\nMine\n\nDrive\n'],
  ['a point', '- Pack the tent\n- Drive\n', '- Pack the tent and the stove\n- Mine\n- Drive\n'],
  ['a to-do', '- [ ] Pack the tent\n', '- [ ] Pack the tent and the stove\n- [ ] Mine\n'],
  ['a heading', '## Pack the tent\n\nDrive\n', '## Pack the tent and the stove\n\nMine\n\nDrive\n'],
  ['a quote', '> Pack the tent\n', '> Pack the tent and the stove\n>\n> Mine\n'],
  [
    'a line that ends in a break',
    'Pack the tent\\\nDrive\n',
    'Pack the tent and the stove\n\nMine\\\nDrive\n',
  ],
  [
    'a line wrapped by hand',
    'Pack the tent\nDrive\n',
    'Pack the tent and the stove\n\nMine\nDrive\n',
  ],
  [
    'a line wrapped by hand on Windows',
    'Pack the tent\r\nDrive\r\n',
    'Pack the tent and the stove\n\nMine\r\nDrive\n',
  ],
])(
  'Enter at the end of %s goes below the words that a colleague adds there meanwhile',
  async (_what, markdown, expected) => {
    const { editor, colleagueAdds } = await openPageAt(markdown, 'Pack the tent');
    colleagueAdds(' and');
    colleagueAdds(' the stove', 'Pack the tent and');

    await userEvent.keyboard('{Enter}Mine');

    expect(savedMarkdown(editor)).toBe(expected);
  },
);

test.each([
  ['to that line', ' // twice', 'pack() // twice\nmine()\ndrive()'],
  ['in lines below it', '\nstow()', 'pack()\nmine()\nstow()\ndrive()'],
])(
  'Enter at the end of a line of code stays with that line when a colleague adds %s',
  async (...row) => {
    const [_where, added, expected] = row;
    const { editor, colleagueAdds } = await openPageAt('```js\npack()\ndrive()\n```\n', 'pack()');
    colleagueAdds(added);

    await userEvent.keyboard('{Enter}');
    insertLocal(editor, 'mine()', editor.state.selection.from);

    expect(savedMarkdown(editor)).toBe(`\`\`\`js\n${expected}\n\`\`\`\n`);
  },
);

test.each([
  ['https://example.org/map', 'https://example.org/map'],
  ['www.example.org', 'http://www.example.org'],
  ['info@example.org', 'mailto:info@example.org'],
])(
  'Enter links %s above the new line when a colleague adds words after it',
  async (address, href) => {
    const { editor, colleagueAdds } = await openPageAt('Visit\n', 'Visit');
    await userEvent.keyboard(` ${address}`);
    colleagueAdds(' on Friday', address);

    await userEvent.keyboard('{Enter}Next');

    const link = editor.view.dom.querySelector('[role="link"]');
    expect.soft(link?.getAttribute('href')).toBe(href);
    expect.soft(link?.textContent).toBe(address);
    expect(savedMarkdown(editor)).toBe(`Visit ${address} on Friday\n\nNext\n`);
  },
);

test('Enter leaves an address written entirely after the cursor as its author left it', async () => {
  const { editor, colleagueAdds } = await openPageAt('Visit\n', 'Visit');
  await userEvent.keyboard(' ');
  colleagueAdds('https://example.org/map on Friday', 'Visit ');

  await userEvent.keyboard('{Enter}Next');

  expect(savedMarkdown(editor)).toBe('Visit https\\://example.org/map on Friday\n\nNext\n');
});

test('Enter behind a word one has just typed goes below what a colleague adds to it', async () => {
  const { editor, colleagueAdds } = await openPageAt('Pack\n', 'Pack');
  await userEvent.keyboard(' the tent');
  colleagueAdds(' and the stove', 'Pack the tent');

  await userEvent.keyboard('{Enter}Mine');

  expect(savedMarkdown(editor)).toBe('Pack the tent and the stove\n\nMine\n');
});

test.each([
  [
    'that close a note one has begun',
    ' %%the tent',
    ' and the stove%% today',
    'Pack %%the tent and the stove%% today\n\nMine\n',
  ],
  [
    'in an upper line of a note one has just typed',
    ' %%the tent{Shift>}{Enter}{/Shift}today%%',
    ' and the stove',
    'Pack %%the tent and the stove\\\nMine\\\ntoday%%\n',
  ],
])('Enter goes below words of a colleague %s', async (_where, keys, added, expected) => {
  const { editor, putCaretBehind, colleagueAdds } = await openPageAt('Pack\n', 'Pack');
  await userEvent.keyboard(keys);
  putCaretBehind('the tent');
  colleagueAdds(added, 'the tent');

  await userEvent.keyboard('{Enter}Mine');

  expect(savedMarkdown(editor)).toBe(expected);
});

test('Enter goes below also when both have typed on in the meantime', async () => {
  const { editor, colleagueAdds } = await openPageAt('Pack\n', 'Pack');
  colleagueAdds(' the');
  await userEvent.keyboard(' me');
  colleagueAdds(' tent', 'Pack me the');
  await userEvent.keyboard('n{Backspace}');

  await userEvent.keyboard('{Enter}Mine');

  expect(savedMarkdown(editor)).toBe('Pack me the tent\n\nMine\n');
});

test.each([
  ['bold behind bold words', 'Pack **the tent**\n', '{End}', 's', '**Mine**'],
  ['plain behind plain words', 'Pack the tent\n', '{End}', '**s**', 'Mine'],
  [
    'bold once switched on',
    'Pack the tent\n',
    '{ControlOrMeta>}b{/ControlOrMeta}',
    's',
    '**Mine**',
  ],
])('the new line begins %s, whatever format the colleague writes in', async (...row) => {
  const [_format, markdown, keys, theirWords, mine] = row;
  const { editor, shared } = await openPageAt(markdown, 'the tent');
  await userEvent.keyboard(keys);
  applyRemoteChange(shared, (theirs) => {
    const line = lineWith(theirs, 'the tent');
    line.insert(line.length, 's', { strong: theirWords === 's' ? null : {} });
  });

  await userEvent.keyboard('{Enter}Mine');

  expect(savedMarkdown(editor)).toBe(`${markdown.trimEnd()}${theirWords}\n\n${mine}\n`);
});

test('Enter goes below also when the colleague corrects a word in front of the cursor', async () => {
  const { editor, shared, colleagueAdds } = await openPageAt('Pack the tent\n', 'Pack the tent');
  colleagueAdds(' and');
  applyRemoteChange(shared, (theirs) => {
    const line = lineWith(theirs, 'Pack');
    line.delete(0, 'Pack'.length);
    line.insert(0, 'Fold');
  });
  colleagueAdds(' the stove', 'Fold the tent and');

  await userEvent.keyboard('{Enter}Mine');

  expect(savedMarkdown(editor)).toBe('Fold the tent and the stove\n\nMine\n');
});

test.each([
  {
    line: 'a line',
    markdown: 'Pack\n\nDrive\n',
    removeIt: (page: Y.Doc) => page.getXmlFragment('default').delete(0),
    left: '|Drive',
  },
  {
    line: 'a line between two breaks',
    markdown: 'Fold\\\nPack\\\nDrive\n',
    removeIt: (page: Y.Doc) => {
      const paragraph = page.getXmlFragment('default').get(0) as Y.XmlElement;
      paragraph.delete(2, 2);
    },
    left: 'Fold\n|Drive',
  },
  {
    line: 'a line of code',
    markdown: '```js\nFold\nPack\nDrive\n```\n',
    removeIt: (page: Y.Doc) => lineWith(page, 'Pack').delete('Fold\n'.length, 'Pack\n'.length),
    left: 'Fold\n\nDrive',
  },
])(
  'Enter opens a line where the cursor went when a colleague has removed $line',
  async ({ markdown, removeIt, left }) => {
    const { editor, shared } = await openPageAt(markdown, 'Pack');
    applyRemoteChange(shared, removeIt);

    await userEvent.keyboard('{Enter}');

    expect(editor.getText({ blockSeparator: '|' })).toBe(left);
  },
);

test('Enter opens a line where the cursor went when a colleague has removed an empty line', async () => {
  const { editor, shared } = await openPageAt('Pack\n\nDrive\n', 'Pack');
  await userEvent.keyboard('{Enter}');
  applyRemoteChange(shared, (theirs) => theirs.getXmlFragment('default').delete(1));

  await userEvent.keyboard('{Enter}');

  expect(editor.getText({ blockSeparator: '|' })).toBe('Pack||Drive');
});

test('Enter makes a line between two dividers when a colleague has removed the one there', async () => {
  const { editor, shared } = await openPageAt('---\n\nPack\n\n---\n', 'Pack');
  applyRemoteChange(shared, (theirs) => theirs.getXmlFragment('default').delete(1, 1));
  expect(editor.state.selection).toBeInstanceOf(GapCursor);

  await userEvent.keyboard('{Enter}Mine');

  expect(savedMarkdown(editor)).toBe('---\n\nMine\n\n---\n');
});

test.each(['Shift', 'ControlOrMeta'])(
  '%s+Enter there breaks the line behind the words of the colleague',
  async (modifier) => {
    const { editor, colleagueAdds } = await openPageAt('Pack the tent\n', 'Pack the tent');
    colleagueAdds(' and the stove');

    await userEvent.keyboard(`{${modifier}>}{Enter}{/${modifier}}Mine`);

    expect(savedMarkdown(editor)).toBe('Pack the tent and the stove\\\nMine\n');
  },
);

test('Enter splits a line where one has put the cursor inside it, also when a colleague adds to its end', async () => {
  const { editor, putCaretBehind, colleagueAdds } = await openPageAt('Pack the tent\n', 'Pack the');
  colleagueAdds(' and the stove', 'Pack the tent');
  await userEvent.keyboard('{Enter}');
  expect(savedMarkdown(editor)).toBe('Pack the\n\n&#x20;tent and the stove\n');

  putCaretBehind(' tent');
  await userEvent.keyboard('{Enter}');
  expect(savedMarkdown(editor)).toBe('Pack the\n\n&#x20;tent\n\n&#x20;and the stove\n');
});

test.each([
  ['further inside the line', ', the', 'Pack the tent, the\n\n&#x20;stove\n'],
  ['where it stands already', '', 'Pack the tent\n\n, the stove\n'],
])('Enter splits a line that a colleague has added to where one clicks: %s', async (...row) => {
  const [_place, wordsBefore, expected] = row;
  const { editor, colleagueAdds } = await openPageAt('Pack the tent\n', 'Pack the tent');
  colleagueAdds(', the stove');
  const { view } = editor;
  const at = textPosition(editor, 'Pack the tent') + `Pack the tent${wordsBefore}`.length;
  const { left, top } = view.coordsAtPos(at);
  const page = view.dom.getBoundingClientRect();
  await userEvent.click(view.dom, { position: { x: left - page.left, y: top - page.top + 5 } });
  expect(editor.state.selection.from).toBe(at);

  await userEvent.keyboard('{Enter}');

  expect(savedMarkdown(editor)).toBe(expected);
});

test('Enter replaces the words that one has marked again by an Undo', async () => {
  const { editor, putCaretBehind } = await openPageAt('Pack the tent\n\nDrive\n', 'Drive');
  const to = editor.state.selection.from;
  putCaretBehind('Pack the tent');
  editor.commands.setTextSelection({ from: editor.state.selection.from, to });
  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');
  putCaretBehind('Drive');
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(editor.state.selection.empty).toBe(false);

  await userEvent.keyboard('{Enter}Mine');

  expect(savedMarkdown(editor)).toBe('Pack the tent\n\nMine\n');
});
