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

describe('words from someone else in a page that had none', () => {
  const arriveIn = (shared: Y.Doc) =>
    applyRemoteChange(shared, (page) => {
      insertParagraphAt(page.getXmlFragment('default'), 0, 'from a colleague');
      insertParagraphAt(page.getXmlFragment('default'), 1, 'and more');
    });
  const takeKeyboard = async (editor: Editor) => {
    editor.commands.focus();
    await expect.poll(() => editor.view.hasFocus()).toBe(true);
  };
  const press = (key: string) => userEvent.keyboard(`{ControlOrMeta>}${key}{/ControlOrMeta}`);

  test.each([
    ['the app put the cursor there', takeKeyboard],
    [
      'everything was selected',
      async (editor: Editor) => {
        await takeKeyboard(editor);
        await press('a');
      },
    ],
    ['it was clicked', async ({ view }: Editor) => userEvent.click(view.dom)],
  ])('stay there when one types after %s', async (_how, goInto) => {
    const { editor, shared } = await openPage([]);
    await goInto(editor);

    arriveIn(shared);
    await userEvent.keyboard('mine');

    expect(sharedParagraphs(shared)).toEqual(['mine', 'from a colleague', 'and more']);
  });

  const nested = ([outer, ...inner]: readonly string[]): Y.XmlElement => {
    const block = new Y.XmlElement(outer);
    if (inner.length > 0) block.insert(0, [nested(inner)]);
    return block;
  };
  const innermost = (block: unknown): Y.XmlElement => {
    if (!(block instanceof Y.XmlElement)) throw new Error('No block to write in');
    return block.get(0) instanceof Y.XmlElement ? innermost(block.get(0)) : block;
  };

  describe.each([
    { what: 'paragraph', blocks: ['paragraph'] },
    { what: 'heading', blocks: ['heading'] },
    { what: 'list item', blocks: ['list', 'listItem', 'paragraph'] },
    { what: 'quote', blocks: ['blockquote', 'paragraph'] },
  ])('and begins with an empty $what', ({ blocks }) => {
    const openEmptyBlock = async () => {
      const { editor, shared } = await openPage([]);
      applyRemoteChange(shared, (page) =>
        page.getXmlFragment('default').insert(0, [nested(blocks)]),
      );
      await takeKeyboard(editor);
      return { editor, shared };
    };

    test('stay there when one types after everything was selected', async () => {
      const { editor, shared } = await openEmptyBlock();
      await press('a');
      expect(editor.state.selection.toJSON()).toEqual({ type: 'all' });
      const [left] = sharedParagraphs(shared);

      arriveIn(shared);
      await userEvent.keyboard('mine');

      expect(sharedParagraphs(shared)).toEqual(['mine', 'from a colleague', 'and more', left]);
    });

    test('stay whole when both write in its one line', async () => {
      const { editor, shared } = await openEmptyBlock();
      editor.commands.focus('end');
      expect(editor.state.selection).toMatchObject({
        empty: true,
        $from: { depth: blocks.length },
      });

      for (const [theirs, mine] of ['Km', 'oi', 'ln', 'ae']) {
        applyRemoteChange(shared, (page) => {
          const line = innermost(page.getXmlFragment('default').toArray().at(-1));
          line.insert(line.length, [new Y.XmlText(theirs)]);
        });
        await userEvent.keyboard(mine);
      }

      expect(
        editor.state.doc.children.map(({ type, textContent }) => [type.name, textContent]),
      ).toEqual([
        ['paragraph', 'mine'],
        [blocks[0], 'Kola'],
      ]);
    });
  });

  test.each([
    ['letter by letter', ['Km', 'oi', 'ln', 'ae']],
    ['after their first word', ['K', 'o', 'l', 'a', ' m', 'ci', 'an', 'le']],
  ])('stay whole when both write in the one blank line, %s', async (_when, strokes) => {
    const { editor, shared } = await openPage(['']);
    await userEvent.click(editor.view.dom);

    for (const [theirs, mine] of strokes) {
      applyRemoteChange(shared, (page) => {
        const blocks = page.getXmlFragment('default');
        appendToParagraph(blocks, blocks.length - 1, theirs);
      });
      if (mine) await userEvent.keyboard(mine);
    }

    const theirs = strokes.map(([letter]) => letter).join('');
    expect(sharedParagraphs(shared)).toEqual(['mine', theirs]);
  });

  test('stay there when they come into a blank line that was selected as a block', async () => {
    const { editor, shared } = await openPage(['']);
    await takeKeyboard(editor);
    editor.commands.setNodeSelection(0);

    applyRemoteChange(shared, (page) =>
      appendToParagraph(page.getXmlFragment('default'), 0, 'from a colleague'),
    );
    await userEvent.keyboard('mine');

    expect(sharedParagraphs(shared)).toEqual(['mine', 'from a colleague']);
  });

  test('stay there when a tag that has its name comes into the blank line first', async () => {
    const { editor, shared } = await openPage(['']);
    await userEvent.click(editor.view.dom);

    applyRemoteChange(shared, (page) => {
      const tag = new Y.XmlElement('tag');
      tag.setAttribute('value', 'release');
      innermost(page.getXmlFragment('default').get(0)).insert(0, [tag]);
    });
    await userEvent.keyboard('mine');

    expect(editor.getJSON().content).toMatchObject([
      { type: 'paragraph', content: [{ type: 'text', text: 'mine' }] },
      { type: 'paragraph', content: [{ type: 'tag', attrs: { value: 'release' } }] },
    ]);
  });

  test('leave the cursor in its blank line when they come above it', async () => {
    const { editor, shared } = await openPage(['']);
    await userEvent.click(editor.view.dom);

    arriveIn(shared);
    await userEvent.keyboard('mine');

    expect(sharedParagraphs(shared)).toEqual(['from a colleague', 'and more', 'mine']);
  });

  const addPicture = (shared: Y.Doc) =>
    applyRemoteChange(shared, (page) => {
      const picture = new Y.XmlElement('jsxComponent');
      picture.setAttribute('componentName', 'img');
      picture.setAttribute('props', { src: 'map.png', alt: 'Map' } as never);
      page.getXmlFragment('default').insert(0, [picture]);
    });
  const blocksOf = ({ state }: Editor) => state.doc.children.map(({ type }) => type.name);

  test('stay there when they are a picture alone and one types', async () => {
    const { editor, shared } = await openPage([]);
    await takeKeyboard(editor);

    addPicture(shared);
    await expect.poll(() => blocksOf(editor)).toEqual(['jsxComponent']);
    await userEvent.keyboard('mine');

    expect(blocksOf(editor)).toEqual(['paragraph', 'jsxComponent']);
    expect(shownParagraphs(editor)).toEqual(['mine']);
  });

  test('join a selection of the whole page that held a picture alone', async () => {
    const { editor, shared } = await openPage([]);
    addPicture(shared);
    await expect.poll(() => blocksOf(editor)).toEqual(['jsxComponent']);
    await takeKeyboard(editor);
    editor.commands.selectAll();

    arriveIn(shared);

    expect(editor.state.doc.childCount).toBe(3);
    expect(editor.state.selection.toJSON()).toEqual({ type: 'all' });
  });

  test('join a selection of the whole page that held words', async () => {
    const { editor, shared } = await openPage(['hello world']);
    await takeKeyboard(editor);
    await press('a');

    arriveIn(shared);

    expect(shownParagraphs(editor)).toEqual(['from a colleague', 'and more', 'hello world']);
    expect(editor.state.selection.toJSON()).toEqual({ type: 'all' });
  });

  test('come back selected when one undoes emptying the page oneself', async () => {
    const { editor } = await openPage(['hello world']);
    await takeKeyboard(editor);
    await press('a');
    await userEvent.keyboard('{Backspace}');
    expect(shownParagraphs(editor)).toEqual(['']);

    await press('z');

    expect(shownParagraphs(editor)).toEqual(['hello world']);
    expect(editor.state.selection.toJSON()).toEqual({ type: 'all' });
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
