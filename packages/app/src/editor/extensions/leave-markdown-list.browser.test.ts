import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTreeAvailable } from '@codemirror/language';
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { expect, onTestFinished, test } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { markdownSourceCollab } from '@/components/text-source-collab';
import { sourceModeSetup } from '../source-mode-setup';
import { leaveMarkdownList } from './leave-markdown-list';
import { lightTheme } from './nested-cm-extensions';

async function openList(source: string, rest = '') {
  const ydoc = new Y.Doc();
  const text = ydoc.getText('source');
  text.insert(0, source + rest);
  const view = new EditorView({
    parent: document.body,
    doc: source + rest,
    selection: { anchor: source.length },
    extensions: [
      sourceModeSetup,
      markdownSourceCollab(
        text,
        new Y.UndoManager(text, { captureTimeout: Number.POSITIVE_INFINITY }),
      ),
      leaveMarkdownList,
      markdown({ base: markdownLanguage }),
      lightTheme,
    ],
  });
  onTestFinished(() => {
    view.destroy();
    ydoc.destroy();
  });
  view.focus();
  await expect.poll(() => syntaxTreeAvailable(view.state)).toBe(true);
  return { text, view };
}

test.each([
  ['1. Map', '2. Compass{Enter}3. Torch', '2. Compass\n3. Torch'],
  ['1. Map', '1. Compass', '1. Compass'],
  ['13. Map', '14. Compass', '14. Compass'],
  ['1. Meeting', '14. January', '2. 14. January'],
  ['- Map', '- Compass', '- Compass'],
  ['* Map', '* Compass', '* Compass'],
  ['+ Map', '+ Compass', '+ Compass'],
  ['- [x] Map', '- [[ ] Compass', '- [ ] Compass'],
  ['- [x] Map', '- [[x] Compass', '- [x] Compass'],
  ['-  [x] Map', '-  [[x] Compass', '-  [x] Compass'],
  ['1.  Map', '2.  Compass', '2.  Compass'],
  ['-  Map', '- Compass', '- Compass'],
  ['- Map', '  - Compass', '  - Compass'],
  ['- Bag\n  - Map', '- Compass', '  - Compass'],
  ['> - Map', '- Compass', '> - Compass'],
  ['- Bag\n  - Map\n  - Rope', '{Enter}- Compass', '- Compass'],
  ['- Map', '{ArrowLeft}{ArrowRight}- Compass', '- - Compass'],
  ['1. Map', '{ArrowLeft}{ArrowRight}2. Compass', '2. 2. Compass'],
])('typing %s followed by %s', async (source, keys, result) => {
  const { text, view } = await openList(source);
  for (const line of `{Enter}${keys}`.split(/(?=\{Enter\})/)) {
    await expect.poll(() => syntaxTreeAvailable(view.state)).toBe(true);
    await userEvent.keyboard(line);
  }
  expect(text.toString()).toBe(`${source}\n${result}`);
});

test.each<[source: string, insertions: string[], result: string]>([
  ['1. Map', ['2. Compass'], '2. Compass'],
  ['1. Map', ['2. Com', 'pass'], '2. Compass'],
  ['- [ ] Map', ['- [x] Compass'], '- [x] Compass'],
  ['- Map', ['  - Compass'], '  - Compass'],
])('a line after %s that arrives as %j keeps one marker', async (source, insertions, result) => {
  const { text } = await openList(source);
  await userEvent.keyboard('{Enter}');
  for (const insertion of insertions) await cdp().send('Input.insertText', { text: insertion });
  await expect.poll(() => text.toString()).toBe(`${source}\n${result}`);
});

test("someone else's edit elsewhere in the page does not bring the second marker back", async () => {
  const { text } = await openList('1. Map');
  await userEvent.keyboard('{Enter}2');
  text.insert(0, 'Packing\n\n');
  await userEvent.keyboard('. Compass');
  expect(text.toString()).toBe('Packing\n\n1. Map\n2. Compass');
});

test("someone else's words in place of the marker stay when it is typed again", async () => {
  const { text } = await openList('1. Map');
  await userEvent.keyboard('{Enter}');
  text.doc?.transact(() => {
    text.delete('1. Map\n'.length, '2. '.length);
    text.insert('1. Map\n'.length, 'Note ');
  });
  await userEvent.keyboard('2. Compass');
  expect(text.toString()).toContain('Note ');
});

test('undoing the text after a repeated marker keeps the list item, and undoing once more never doubles the marker', async () => {
  const { text } = await openList('1. Map');
  await userEvent.keyboard('{Enter}2. Compass{ControlOrMeta>}z{/ControlOrMeta}');
  expect(text.toString()).toBe('1. Map\n2. ');
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(text.toString()).toBe('1. Map');
});

test.each<[source: string, rest: string, result: string]>([
  ['- [x] ', 'Call Ana', '- [ ]\n- [x] '],
  ['- [X] ', 'Call Ana', '- [ ]\n- [X] '],
  ['1. [x] ', 'Call Ana', '1. [ ]\n2. [x] '],
  ['1. [ ] ', 'Call Ana', '1. [ ]\n2. [ ] '],
  ['> - [x] ', 'Call Ana', '> - [ ]\n> - [x] '],
  ['- - [x] ', 'Call Ana', '- - [ ]\n  - [x] '],
  ['- [ ] Bag\n  - [x] ', 'Call Ana\n- [ ] Map', '- [ ] Bag\n  - [ ]\n  - [x] '],
  ['- [ ] ', 'Call Ana', '- [ ]\n- [ ] '],
  ['- [x] Call ', 'Ana', '- [x] Call\n- [ ] '],
  ['1. [x] ', '', '1. [x]\n2. '],
  ['- [x]', 'word', '- [x]\n- '],
  ['-     [x] ', 'echo', '-     [x]\n- '],
])(
  'Enter between %s and %s opens an item and leaves the words what they are',
  async (source, rest, result) => {
    const { text } = await openList(source, rest);
    await userEvent.keyboard('{Enter}');
    expect.soft(text.toString()).toBe(result + rest);
    await userEvent.keyboard('New ');
    expect.soft(text.toString()).toBe(`${result}New ${rest}`);
    await userEvent.keyboard('{ControlOrMeta>}zz{/ControlOrMeta}');
    expect(text.toString()).toBe(source + rest);
  },
);

test('Enter in front of two done to-dos at once leaves both done', async () => {
  const { text, view } = await openList('- [x] ', 'Call Ana\n\nThen\n\n1. [x] Pack');
  const second = text.toString().indexOf('Pack');
  view.dispatch({
    selection: EditorSelection.create([EditorSelection.cursor(6), EditorSelection.cursor(second)]),
  });
  await userEvent.keyboard('{Enter}');
  expect(text.toString()).toBe('- [ ]\n- [x] Call Ana\n\nThen\n\n1. [ ]\n2. [x] Pack');
});

test.each<[source: string, marker: string, exit: string, rest?: string]>([
  ['- one\n- two', '- ', '\n\n'],
  ['3. one\n4. two', '5. ', '\n\n'],
  ['> - one\n> - two', '> - ', '\n>\n> '],
  ['- [x] one\n- [ ] two', '- [ ] ', '\n\n'],
  ['- one\n\n- two', '\n- ', '\n\n'],
  ['- one\n  - a\n  - b', '  - ', '\n- '],
  ['- one', '- ', '\n\n'],
  ['1. one', '2. ', '\n\n'],
  ['- [x] one', '- [ ] ', '\n\n'],
  ['> - one', '> - ', '\n>\n> '],
  ['- one', '- ', '\n\n- ', '\n- three'],
  ['- one', '- ', '\n\n- ', '\n  - child'],
])('leaving a list with Enter after %s', async (source, marker, exit, rest = '') => {
  const { text, view } = await openList(source, rest);
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => syntaxTreeAvailable(view.state)).toBe(true);
  await userEvent.keyboard('{Enter}');
  expect.soft(text.toString()).toBe(source + exit + rest);
  if (exit.endsWith('- ')) return;
  await userEvent.keyboard('Next.');
  expect.soft(text.toString()).toBe(`${source}${exit}Next.`);
  await userEvent.keyboard('{ControlOrMeta>}zz{/ControlOrMeta}');
  expect(text.toString()).toBe(`${source}\n${marker}`);
});
