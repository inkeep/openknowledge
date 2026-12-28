import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { textPosition } from './editor-rig.test-helper';
import { sharedExtensions } from './extensions/shared';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

function openPage(source: string): Editor {
  const host = document.body.appendChild(document.createElement('div'));
  const editor = new Editor({
    element: host,
    extensions: sharedExtensions,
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
    keys: '4. north{Enter}5. east{Enter}7. west{Enter}{Enter}- sun{Enter}* sky{Enter}+ sea{Enter}- sand',
    becomes: '4. north\n5. east\n6. 7\\. west\n\n- sun\n- sky\n- sea\n- sand\n',
  },
  {
    name: 'Backspace and Delete at the ends of an item',
    page: '- top\n  - child\n- next\n- last',
    caretBefore: 'next',
    keys: '{Backspace}{End}{Delete}',
    becomes: '- top\n  - childnextlast\n',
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
