import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { FILE_WATCHER_ORIGIN } from './external-change.ts';
import { xmlTextContaining } from './fragment-text.test-helper.ts';
import { OBSERVER_SYNC_ORIGIN, setupServerObservers } from './server-observers.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function openPage(page: string) {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  const source = doc.getText('source');
  doc.transact(() => composeAndWriteRawBody(doc, page, 'file-watcher'), FILE_WATCHER_ORIGIN);
  cleanups.push(
    setupServerObservers({
      doc,
      xmlFragment: fragment,
      ytext: source,
      mdManager,
      schema,
      documentPath: 'empty-quote-line.md',
    }),
  );
  return { doc, fragment, source };
}

type Page = ReturnType<typeof openPage>;

function pressEnter({ doc, fragment }: Page, side: 'before' | 'after', words: string) {
  const line = xmlTextContaining(fragment, words).parent as Y.XmlElement;
  const quote = line.parent as Y.XmlElement;
  const added = new Y.XmlElement('paragraph');
  const at = quote.toArray().indexOf(line) + (side === 'after' ? 1 : 0);
  doc.transact(() => quote.insert(at, [added]));
  return added;
}

function quotedLines({ fragment }: Page): string[] {
  const lines: string[] = [];
  yXmlFragmentToProseMirrorRootNode(fragment, schema).descendants((node, _pos, parent) => {
    if (parent?.type.name === 'blockquote') lines.push(node.textContent);
  });
  return lines;
}

function shownPage({ fragment }: Page): string {
  return mdManager.serialize(yXmlFragmentToProseMirrorRootNode(fragment, schema).toJSON());
}

describe('an empty line a person makes in a quote', () => {
  test.each([
    {
      place: 'at the end of a quote',
      side: 'after' as const,
      page: '> One.\n\nThree.\n',
      held: ['One.', ''],
      finished: '> One.\n>\n> Two\n\nThree.\n',
    },
    {
      place: 'above the first line of a quote',
      side: 'before' as const,
      page: '> One.\n\nThree.\n',
      held: ['', 'One.'],
      finished: '> Two\n>\n> One.\n\nThree.\n',
    },
    {
      place: 'between two lines of a quote',
      side: 'after' as const,
      page: '> One.\n>\n> Four.\n\nThree.\n',
      held: ['One.', '', 'Four.'],
      finished: '> One.\n>\n> Two\n>\n> Four.\n\nThree.\n',
    },
    {
      place: 'in a quote that ends the page',
      side: 'after' as const,
      page: 'Three.\n\n> One.\n',
      held: ['One.', ''],
      finished: 'Three.\n\n> One.\n>\n> Two\n',
    },
    {
      place: 'in a quote inside a list item',
      side: 'after' as const,
      page: '- outer\n\n  > One.\n\nThree.\n',
      held: ['One.', ''],
      finished: '- outer\n\n  > One.\n  >\n  > Two\n\nThree.\n',
    },
  ])('$place stays, and takes the next words', ({ page, side, held, finished }) => {
    const opened = openPage(page);

    const line = pressEnter(opened, side, 'One.');

    expect(quotedLines(opened)).toEqual(held);
    expect(opened.source.toString()).toBe(page);

    opened.doc.transact(() => line.insert(0, [new Y.XmlText('Two')]));

    expect(opened.source.toString()).toBe(finished);
  });

  const PAGE = '> One.\n>\n> Four.\n>\n> pear green\n\nLine three.\n\n```js\nlet a;\nlet b;\n```\n';

  function pageThatLost(cut: string): Page {
    const opened = openPage(PAGE);
    opened.doc.transact(
      () => opened.source.delete(PAGE.indexOf(cut), cut.length),
      OBSERVER_SYNC_ORIGIN,
    );
    return opened;
  }

  test('does not bring back a quoted line that somebody else removes at the same time', () => {
    const cut = '\n>\n> Four.';
    const opened = pageThatLost(cut);

    pressEnter(opened, 'after', 'One.');

    expect(opened.source.toString()).toBe(PAGE.replace(cut, ''));
    expect(quotedLines(opened).filter((line) => line !== '')).toEqual(['One.', 'pear green']);
  });

  test.each([
    { what: 'a word of the quote', lost: 'green', cut: ' green' },
    { what: 'a word elsewhere', lost: 'three', cut: ' three' },
    { what: 'a line of code', lost: 'let b;', cut: 'let b;\n' },
  ])('control: does not hide that the page text lost $what', ({ lost, cut }) => {
    const opened = pageThatLost(cut);
    expect(shownPage(opened)).toContain(lost);

    pressEnter(opened, 'after', 'One.');

    expect(opened.source.toString()).not.toContain(lost);
    expect(shownPage(opened)).not.toContain(lost);
  });
});
