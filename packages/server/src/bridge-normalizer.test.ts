import { MarkdownManager, normalizeBridge, sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { updateYFragment } from '@tiptap/y-tiptap';
import * as fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { trimEditCaches } from './bridge-edit-caches.ts';
import { createBridgeNormalizer } from './bridge-normalizer.ts';
import { setupServerObservers } from './server-observers.ts';

vi.mock('@inkeep/openknowledge-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-core')>();
  return { ...actual, normalizeBridge: vi.fn(actual.normalizeBridge) };
});

const normalize = vi.mocked(normalizeBridge);

afterEach(() => {
  normalize.mockClear();
});

test('every answer is the one a fresh reading gives, whatever was asked or forgotten before', () => {
  const text = fc
    .array(fc.constantFrom('- a', '* b', '', '***', '\\#c', '|--|', '```', 'words  ', '\r', '1) d'))
    .map((lines) => lines.join('\n'));
  fc.assert(
    fc.property(
      fc.array(text, { minLength: 1, maxLength: 4 }),
      fc.array(fc.record({ asks: fc.nat(3), forgets: fc.boolean() }), { maxLength: 20 }),
      (texts, steps) => {
        const { normalized, forgetAllBut } = createBridgeNormalizer();
        for (const { asks, forgets } of steps) {
          const asked = texts[asks % texts.length] ?? '';
          expect(normalized(asked)).toBe(normalizeBridge(asked));
          if (forgets) forgetAllBut([asked]);
        }
      },
    ),
  );
});

test('a text is normalized again only after it was forgotten', () => {
  const { normalized, forgetAllBut } = createBridgeNormalizer();
  normalized('kept');
  normalized('forgotten');
  forgetAllBut(['kept', 'never asked']);
  normalize.mockClear();

  normalized('kept');
  normalized('forgotten');

  expect(normalize.mock.calls).toEqual([['forgotten']]);
});

function openPage(source: string) {
  const mdManager = new MarkdownManager({ extensions: sharedExtensions });
  const schema = getSchema(sharedExtensions);
  const doc = new Y.Doc();
  const xmlFragment = doc.getXmlFragment('default');
  const ytext = doc.getText('source');
  const show = (markdown: string) =>
    updateYFragment(doc, xmlFragment, schema.nodeFromJSON(mdManager.parse(markdown)), {
      mapping: new Map(),
      isOMark: new Map(),
    });
  ytext.insert(0, source);
  show(source);
  setupServerObservers({ doc, xmlFragment, ytext, mdManager, schema });
  return { doc, show, text: () => ytext.toString() };
}

test.each([
  ['a page spelled as the editor prints it', 'First words.\n\nMore words.\n', 1],
  ['a page with its own spelling', '  - First words\n\nMore words.\n', 2],
])('one typed letter on %s has its text and its print normalized once each', (_, source, times) => {
  const page = openPage(source);
  page.show(source.replace('More words', 'More wordsa'));
  normalize.mockClear();

  page.show(source.replace('More words', 'More wordsab'));

  expect(page.text()).toBe(source.replace('More words', 'More wordsab'));
  expect(normalize).toHaveBeenCalledTimes(times);
});

test('a page whose edit caches are dropped forgets its normalized text too', () => {
  const page = openPage('First words.\n');
  page.show('First wordsa.\n');
  trimEditCaches([page.doc], () => 1, 0, 0);
  normalize.mockClear();

  page.show('First wordsab.\n');

  expect(normalize.mock.calls).toEqual([['First wordsa.\n'], ['First wordsab.\n']]);
});
