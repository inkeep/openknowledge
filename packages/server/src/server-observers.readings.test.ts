import { updateYFragment } from '@tiptap/y-tiptap';
import { expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { mdManager, schema } from './md-manager.ts';
import { setupServerObservers } from './server-observers.ts';

const RESPELLED_PAGE = `Start here.

See [**the docs**](docs.md) first.

| Name | Use |
| - | - |
| one | two |
`;

function typeInto(doc: Y.Doc, form: 'page' | 'markdown'): void {
  if (form === 'markdown') {
    doc.getText('source').insert('Start'.length, 'X');
    return;
  }
  const paragraph = doc.getXmlFragment('default').get(0);
  const text = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
  if (!(text instanceof Y.XmlText)) throw new Error('The page has no paragraph to type into');
  text.insert('Start'.length, 'X');
}

test.for(['page', 'markdown'] as const)(
  'each letter typed into the %s form of a page that prints differently reads its two texts once',
  (form) => {
    const doc = new Y.Doc();
    const xmlFragment = doc.getXmlFragment('default');
    const ytext = doc.getText('source');
    const page = schema.nodeFromJSON(mdManager.parseWithFallback(RESPELLED_PAGE));
    updateYFragment(doc, xmlFragment, page, { mapping: new Map(), isOMark: new Map() });
    ytext.insert(0, RESPELLED_PAGE);
    const stop = setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });
    const type = () => doc.transact(() => typeInto(doc, form), { source: 'connection' });
    type();
    const respelled = vi.spyOn(mdManager, 'readRespelledMarkup');
    // biome-ignore lint/complexity/useLiteralKeys: the parser is private and every reading goes through it
    const reading = vi.spyOn(mdManager['parseProcessor'], 'parse');

    type();

    const wholePages = reading.mock.calls
      .map(([file]) => String(file))
      .filter((file) => file.includes('| one | two |'));
    const asked = respelled.mock.calls.length;
    reading.mockRestore();
    respelled.mockRestore();
    stop();
    const typed = RESPELLED_PAGE.replace('Start', 'StartXX');
    expect(ytext.toString()).toBe(typed);
    expect(asked).toBe(2);
    expect(wholePages.sort()).toEqual(
      [typed, typed.replace('[**the docs**](docs.md)', '**[the docs](docs.md)**')].sort(),
    );
  },
);

test('a page is read with its respelled markup when a quote has more blank lines than a call takes', () => {
  const blankLines = 150_000;
  const page = `${'>\n'.repeat(blankLines)}> end\n`;
  const [read, markup] = mdManager.keepingRespelledMarkup(
    () => [mdManager.parse(page), mdManager.readRespelledMarkup(page)] as const,
  );
  expect(read).toEqual(mdManager.parse(page));
  expect(markup?.blankQuoteLines).toHaveLength(blankLines);
});
