import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { documentLink } from '@/lib/document-link';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { textPosition } from '../editor-rig.test-helper';
import { sharedExtensions } from '../extensions/shared';
import { linkToListedPage } from '../link-to-listed-page';
import { __resetPageListCacheForTests } from '../page-list-cache';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from './clipboard-editor.test-helper';
import type { LinkToOwnPage } from './handle-paste';

const REPORT = 'reports/May.md';

beforeEach(() =>
  publishListedDocuments(
    [
      REPORT,
      'Friday.md',
      'plans/Q1#2.md',
      'data/shot.png.md',
      '_drafts_.md',
      '%%draft%%.md',
      '==hi==.md',
      'A`B.md',
      'fuel.csv',
    ],
    { files: ['data/shot.png'] },
  ),
);
afterEach(() => __resetPageListCacheForTests());

async function pageWith(
  source: string,
  linkToOwnPage: LinkToOwnPage = linkToListedPage,
  shared?: Y.Doc,
) {
  const editor = await mountClipboardEditor(source, REPORT, { linkToOwnPage, shared });
  const paste = (text: string, html?: string) => {
    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', text);
    if (html) clipboard.setData('text/html', html);
    dispatchClipboardEvent(editor, 'paste', clipboard);
    return markdown.serialize(editor.getJSON()).trimEnd();
  };
  return { editor, paste };
}

const addressOf = (path: string, heading?: string) => documentLink(path, heading) ?? '';

function sharedPage() {
  const page = new Y.Doc();
  onTestFinished(() => page.destroy());
  return page;
}

const bringUpToDate = (page: Y.Doc, from: Y.Doc) =>
  Y.applyUpdate(page, Y.encodeStateAsUpdate(from));

function windowOfSomebodyElse(theirs: Y.Doc) {
  const element = document.body.appendChild(document.createElement('div'));
  const editor = new Editor({
    element,
    extensions: [...sharedExtensions, Collaboration.configure({ document: theirs })],
  });
  onTestFinished(() => {
    editor.destroy();
    element.remove();
  });
  const select = (words: string) => {
    const from = textPosition(editor, words);
    editor.commands.setTextSelection({ from, to: from + words.length });
  };
  const selected = () => {
    const { from, to } = editor.state.selection;
    return editor.state.doc.textBetween(from, to);
  };
  return { editor, select, selected };
}

test.each(['See [[Plan]]. ', 'Take $x^2$. '])(
  'pasting %s into a line leaves what somebody else has selected further along in it',
  async (words) => {
    const mine = sharedPage();
    const theirs = sharedPage();
    const { editor, paste } = await pageWith('Met Bo today.', linkToListedPage, mine);
    bringUpToDate(theirs, mine);
    const other = windowOfSomebodyElse(theirs);
    other.select('today');

    editor.commands.setTextSelection(1);
    paste(words);
    bringUpToDate(theirs, mine);

    expect(other.editor.getText()).not.toBe('Met Bo today.');
    expect(other.selected()).toBe('today');
  },
);

describe('the address of a page of this brain, pasted into another page', () => {
  test.each([
    { path: 'Friday.md', heading: undefined, link: '[Friday](../Friday.md)' },
    { path: 'Friday.md', heading: 'costs', link: '[Friday#costs](../Friday.md#costs)' },
    {
      path: 'Friday.md',
      heading: 'Phase%20One',
      link: '[Friday#Phase%20One](../Friday.md#Phase%2520One)',
    },
    {
      path: 'Friday.md',
      heading: 'Costs|Budget',
      link: '[Friday#Costs|Budget](../Friday.md#Costs%7CBudget)',
    },
    {
      path: 'Friday.md',
      heading: 'Phase One',
      link: '[Friday#Phase One](../Friday.md#Phase%20One)',
    },
    { path: 'Friday.md', heading: '費用', link: '[Friday#費用](../Friday.md#費用)' },
    {
      path: 'data/shot.png.md',
      heading: 'costs',
      link: '[shot.png#costs](../data/shot.png.md#costs)',
    },
    { path: '_drafts_.md', heading: undefined, link: '[\\_drafts\\_](../_drafts_.md)' },
    { path: 'plans/Q1#2.md', heading: 'costs', link: '[Q1#2#costs](../plans/Q1%232.md#costs)' },
  ])('stands there as $link', async ({ path, heading, link }) => {
    const { editor, paste } = await pageWith('See  for more.');
    editor.commands.setTextSelection(textPosition(editor, 'See') + 4);

    expect(paste(addressOf(path, heading))).toBe(`See ${link} for more.`);
  });

  test.each([
    { path: 'Friday.md', heading: 'costs', href: '../Friday.md#costs' },
    {
      path: 'Friday.md',
      heading: 'source:A&amp;B\u00a0C ',
      href: '../Friday.md#source%3AA%26amp%3BB%C2%A0C%20',
    },
    { path: '==hi==.md', heading: undefined, href: '../%3D%3Dhi%3D%3D.md' },
  ])('links the marked words to $href', async ({ path, heading, href }) => {
    const { editor, paste } = await pageWith('The fuel allocation is in Friday.');
    const from = textPosition(editor, 'fuel');
    editor.commands.setTextSelection({ from, to: from + 'fuel allocation'.length });

    expect(paste(addressOf(path, heading))).toBe(`The [fuel allocation](${href}) is in Friday.`);
  });

  test.each([
    { how: 'as text', copied: undefined },
    { how: 'as a link', copied: (address: string) => `<a href="${address}">${address}</a>` },
  ])('copied $how, takes the place of a whole marked line', async ({ copied }) => {
    const { editor, paste } = await pageWith('Old\n\n## Inside');
    editor.commands.setTextSelection({ from: 1, to: textPosition(editor, 'Inside') });
    const address = addressOf('Friday.md');

    expect(paste(address, copied?.(address))).toBe('[Friday](../Friday.md)\n\n## Inside');
  });

  test('links a word in a table without a sign that ends its cell', async () => {
    const { editor, paste } = await pageWith('| fuel | due |\n| - | - |\n| 40 | May |');
    const from = textPosition(editor, 'fuel');
    editor.commands.setTextSelection({ from, to: from + 'fuel'.length });

    expect(paste(addressOf('Friday.md', 'Costs|Budget'))).toContain(
      '| [fuel](../Friday.md#Costs%7CBudget) | due |',
    );
  });

  test('stands in an empty cell of a table as one link, also when the page is opened again', async () => {
    const { editor, paste } = await pageWith('| fuel | due |\n| - | - |\n| 40 |  |');
    editor.chain().setTextSelection(textPosition(editor, '40')).goToNextCell().run();
    const saved = paste(addressOf('Friday.md', 'Costs|Budget'));

    const { editor: reopened } = await pageWith(saved);
    const cells: { text: string; hrefs: Set<unknown> }[] = [];
    reopened.state.doc.descendants(({ type, textContent, marks }) => {
      if (['tableHeader', 'tableCell'].includes(type.name))
        cells.push({ text: textContent, hrefs: new Set() });
      const link = marks.find((mark) => mark.type.name === 'link');
      if (link) cells.at(-1)?.hrefs.add(link.attrs.href);
    });
    expect(cells).toEqual([
      { text: 'fuel', hrefs: new Set() },
      { text: 'due', hrefs: new Set() },
      { text: '40', hrefs: new Set() },
      { text: 'Friday#Costs|Budget', hrefs: new Set(['../Friday.md#Costs%7CBudget']) },
    ]);
  });

  test('leaves the words that somebody else has selected or deleted behind it alone', async () => {
    const mine = sharedPage();
    const theirs = sharedPage();
    const { editor, paste } = await pageWith('See  for the old fuel plan.', linkToListedPage, mine);
    bringUpToDate(theirs, mine);
    const other = windowOfSomebodyElse(theirs);
    other.select('old ');
    other.editor.commands.deleteSelection();
    other.select('fuel');

    editor.commands.setTextSelection(textPosition(editor, 'See') + 4);
    paste(addressOf('Friday.md', 'costs'));
    bringUpToDate(theirs, mine);
    bringUpToDate(mine, theirs);

    const text = 'See Friday#costs for the fuel plan.';
    expect({
      selected: other.selected(),
      mine: editor.getText(),
      theirs: other.editor.getText(),
    }).toEqual({ selected: 'fuel', mine: text, theirs: text });
    other.select('Friday#costs');
    expect(other.editor.getAttributes('link').href).toBe('../Friday.md#costs');
  });

  test('stays an address when it is pasted as plain text', async () => {
    const { editor, paste } = await pageWith('');
    editor.view.focus();
    await userEvent.keyboard('{Shift>}');
    paste(addressOf('Friday.md', 'costs'));
    await userEvent.keyboard('{/Shift}');

    expect(editor.getText()).toBe(addressOf('Friday.md', 'costs'));
  });

  test('stays an address inside inline code', async () => {
    const { editor, paste } = await pageWith('Open `the page` first.');
    editor.commands.setTextSelection(textPosition(editor, 'the page') + 3);

    expect(paste(addressOf('Friday.md'))).toContain('#/Friday.md');
  });

  test.each([
    { what: 'of a page that is not in this brain', text: addressOf('Saturday.md') },
    { what: 'of a file', text: addressOf('fuel.csv') },
    { what: 'of a page whose name reads as a comment', text: addressOf('%%draft%%.md') },
    { what: 'of a page whose name reads as a highlight', text: addressOf('==hi==.md') },
    { what: 'of a page whose name could pair with later code', text: addressOf('A`B.md') },
    {
      what: 'with a sentence on the next line',
      text: `${addressOf('Friday.md', 'costs')}\nBy noon.`,
    },
    { what: 'with words behind it', text: `${addressOf('Friday.md', 'costs')} and more` },
    { what: 'with a full stop behind it', text: `${addressOf('Friday.md', 'costs')}.` },
  ])('an address $what is pasted like any other text', async ({ text }) => {
    const pasted = [];
    for (const linkToOwnPage of [linkToListedPage, () => null]) {
      const { editor, paste } = await pageWith('See  for more.', linkToOwnPage);
      editor.commands.setTextSelection(textPosition(editor, 'See') + 4);
      pasted.push(paste(text));
    }

    const [here, elsewhere] = pasted;
    expect(here).toContain('/#/');
    expect(here).toBe(elsewhere);
  });
});
