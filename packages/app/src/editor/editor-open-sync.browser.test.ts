import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { __resetCacheForTests } from './editor-cache';
import { __resetMountPromiseCache, mountTiptapEditorPromise } from './mount-promise';
import {
  appendToParagraph,
  applyRemoteChange,
  buildSeededPatternDProvider,
  fakeClipboard,
} from './pattern-d-provider.test-helper';
import { buildPatternDConstructorOptions } from './TiptapEditor';
import { getEditorView } from './utils/get-editor-view';
import { insertParagraphAt, seedFragmentParagraph } from './y-fragment-seed.test-helper';

async function openPage(
  paragraphs: readonly string[],
  whileOpening: (editor: Editor, shared: Y.Doc) => void = () => {},
): Promise<{ readonly editor: Editor; readonly shared: Y.Doc }> {
  const { documentPath, ydoc, provider, cleanup } = buildSeededPatternDProvider(
    'opening',
    (doc) => {
      for (const text of paragraphs.toReversed()) seedFragmentParagraph(doc, text);
    },
  );
  onTestFinished(cleanup);
  const { editor } = await mountTiptapEditorPromise({
    documentPath,
    mountId: crypto.randomUUID(),
    provider,
    construct: () => {
      const opening = new Editor(
        buildPatternDConstructorOptions({ provider, clipboard: fakeClipboard, ctorStart: 0 }),
      );
      queueMicrotask(() => whileOpening(opening, ydoc));
      return { editor: opening, ydoc, ytext: ydoc.getText('source'), provider };
    },
  });
  const host = document.createElement('div');
  host.append(editor.view.dom);
  document.body.append(host);
  onTestFinished(() => host.remove());
  return { editor, shared: ydoc };
}

function sharedParagraphs(shared: Y.Doc): string[] {
  return shared
    .getXmlFragment('default')
    .toArray()
    .map((block) => {
      const text = block instanceof Y.XmlElement ? block.get(0) : undefined;
      return text instanceof Y.XmlText ? text.toString() : `<${block.toString()}>`;
    });
}

function shownParagraphs(editor: Editor): string[] {
  return [...editor.view.dom.querySelectorAll(':scope > p')].map(({ textContent }) => textContent);
}

async function clickAndTypeAtEndOf(editor: Editor, paragraph: string, typed: string) {
  const target = [...editor.view.dom.querySelectorAll(':scope > p')].find(
    ({ textContent }) => textContent === paragraph,
  );
  if (!target) throw new Error(`"${paragraph}" is not on the page`);
  await userEvent.click(target);
  await userEvent.keyboard(`{End}${typed}`);
}

afterEach(() => {
  __resetMountPromiseCache();
  __resetCacheForTests();
});

describe('a change that arrives while the page is opening', () => {
  test.each([
    {
      change: 'words added to a paragraph',
      arrive: (page: Y.Doc) => appendToParagraph(page.getXmlFragment('default'), 0, ', edited'),
      expected: ['hello world, edited'],
    },
    {
      change: 'a new paragraph',
      arrive: (page: Y.Doc) => insertParagraphAt(page.getXmlFragment('default'), 1, 'added'),
      expected: ['hello world', 'added'],
    },
  ])('$change is shown and survives the first click and typing', async ({ arrive, expected }) => {
    const [first, ...rest] = expected;
    let shownBeforeArrival: boolean | null = null;
    const { editor, shared } = await openPage(['hello world'], (opening, page) => {
      shownBeforeArrival = Boolean(getEditorView(opening));
      applyRemoteChange(page, arrive);
    });

    expect(shownBeforeArrival).toBe(false);
    expect(shownParagraphs(editor)).toEqual(expected);

    await clickAndTypeAtEndOf(editor, first, '!');

    expect(sharedParagraphs(shared)).toEqual([`${first}!`, ...rest]);
    expect(shownParagraphs(editor)).toEqual([`${first}!`, ...rest]);
  });
});

describe('a change from someone else after the page has opened', () => {
  test.each([
    {
      change: 'a paragraph added below',
      arrive: (page: Y.Doc) => insertParagraphAt(page.getXmlFragment('default'), 2, 'added'),
      expected: ['hello world', 'closing notes', 'added'],
    },
    {
      change: 'a paragraph added above',
      arrive: (page: Y.Doc) => insertParagraphAt(page.getXmlFragment('default'), 0, 'added'),
      expected: ['added', 'hello world', 'closing notes'],
    },
    {
      change: 'an edit in another paragraph',
      arrive: (page: Y.Doc) => appendToParagraph(page.getXmlFragment('default'), 1, ', edited'),
      expected: ['hello world', 'closing notes, edited'],
    },
  ])('$change keeps the paragraphs nobody touched', async ({ arrive, expected }) => {
    const { editor, shared } = await openPage(['hello world', 'closing notes']);

    applyRemoteChange(shared, arrive);

    expect(shownParagraphs(editor)).toEqual(expected);

    await clickAndTypeAtEndOf(editor, 'hello world', '!');

    const typed = expected.map((text) => (text === 'hello world' ? 'hello world!' : text));
    expect(sharedParagraphs(shared)).toEqual(typed);
    expect(shownParagraphs(editor)).toEqual(typed);
  });
});

test('a page nobody else is editing has its text before it is shown and is drawn once', async () => {
  let textBeforeShown: string | null = null;
  let changes = 0;
  const { editor } = await openPage(['hello world'], (opening) => {
    if (!getEditorView(opening)) textBeforeShown = opening.state.doc.textContent;
    opening.on('transaction', ({ transaction }) => {
      if (transaction.docChanged) changes += 1;
    });
  });

  expect(textBeforeShown).toBe('hello world');
  expect(shownParagraphs(editor)).toEqual(['hello world']);
  expect(changes).toBe(0);

  await clickAndTypeAtEndOf(editor, 'hello world', '!');
  expect(changes).toBe(1);
});
