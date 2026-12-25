import type { HocuspocusProvider } from '@hocuspocus/provider';
import { bindFrontmatterDoc } from '@inkeep/openknowledge-core';
import { act, cleanup, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { useBooleanFrontmatterField } from './use-boolean-frontmatter-field';

const documents: Y.Doc[] = [];

afterEach(() => {
  cleanup();
  for (const document of documents.splice(0)) document.destroy();
});

function providerWith(source: string) {
  const document = new Y.Doc();
  documents.push(document);
  document.getText('source').insert(0, source);
  const syncedListeners = new Set<() => void>();
  const provider = {
    document,
    on(_event: 'synced', listener: () => void) {
      syncedListeners.add(listener);
    },
    off(_event: 'synced', listener: () => void) {
      syncedListeners.delete(listener);
    },
  } as unknown as HocuspocusProvider;
  return { provider, syncedListeners };
}

function frontmatterParses(provider: HocuspocusProvider): boolean {
  const binding = bindFrontmatterDoc(provider);
  const parses = binding.current().parseError === undefined;
  binding.dispose();
  return parses;
}

function Reader({
  provider,
  label,
  committed,
  active = true,
}: {
  provider: HocuspocusProvider;
  label: string;
  committed?: boolean[];
  active?: boolean;
}) {
  const deck = useBooleanFrontmatterField(provider, 'slides', active);
  useLayoutEffect(() => {
    committed?.push(deck);
  });
  return <output aria-label={label}>{String(deck)}</output>;
}

function answerOf(label: string) {
  return screen.getByRole('status', { name: label }).textContent;
}

const deckSource = '---\nslides: true\n---\nbody\n';
const pageSource = '---\ntitle: Notes\n---\nbody\n';

test('a reader that returns to a deck whose frontmatter does not parse gets the same answer as the reader that stayed on it', () => {
  const { provider: deck } = providerWith(deckSource);
  const { provider: page } = providerWith(pageSource);
  const readers = (paneProvider: HocuspocusProvider) => (
    <>
      <Reader provider={deck} label="entry" />
      <Reader provider={paneProvider} label="pane" />
    </>
  );
  const { rerender } = render(readers(deck));
  expect(answerOf('pane')).toBe('true');

  rerender(readers(page));
  expect(answerOf('pane')).toBe('false');

  const source = deck.document.getText('source');
  act(() => {
    source.insert(source.toString().indexOf('slides: true') + 'slides: true'.length, '\nl');
  });
  expect(frontmatterParses(deck)).toBe(false);
  expect(answerOf('entry')).toBe('true');

  rerender(readers(deck));
  expect({
    entry: answerOf('entry'),
    pane: answerOf('pane'),
  }).toEqual({ entry: 'true', pane: 'true' });
});

test('a reader moved from a deck to a page never commits the deck answer for the page', () => {
  const { provider: deck } = providerWith(deckSource);
  const { provider: page } = providerWith(pageSource);
  const committed: boolean[] = [];
  const { rerender } = render(<Reader provider={deck} label="pane" committed={committed} />);
  expect(committed).toEqual([true]);

  committed.length = 0;
  rerender(<Reader provider={page} label="pane" committed={committed} />);

  expect(committed.length).toBeGreaterThan(0);
  expect(committed).not.toContain(true);
});

function patchSlides(provider: HocuspocusProvider, value: boolean | null) {
  const writer = bindFrontmatterDoc(provider);
  try {
    expect(writer.patch({ slides: value }).ok).toBe(true);
  } finally {
    writer.dispose();
  }
}

test('only the YAML boolean true turns a page into a deck', () => {
  const sources = {
    'boolean true': deckSource,
    'text true': '---\nslides: "true"\n---\nbody\n',
    'number 1': '---\nslides: 1\n---\nbody\n',
    'no such key': pageSource,
    'no frontmatter': 'just body text\n',
  };
  render(
    Object.entries(sources).map(([label, source]) => (
      <Reader key={label} provider={providerWith(source).provider} label={label} />
    )),
  );

  expect(Object.keys(sources).filter((label) => answerOf(label) === 'true')).toEqual([
    'boolean true',
  ]);
});

test('an edit to the frontmatter reaches a reader on the page', () => {
  const { provider } = providerWith(pageSource);
  render(<Reader provider={provider} label="flag" />);
  expect(answerOf('flag')).toBe('false');

  act(() => patchSlides(provider, true));
  expect(answerOf('flag')).toBe('true');

  act(() => patchSlides(provider, null));
  expect(answerOf('flag')).toBe('false');
});

test('a reader listens to the document only while it is active and on the page', () => {
  const { provider, syncedListeners } = providerWith(deckSource);
  const { rerender, unmount } = render(<Reader provider={provider} label="flag" active={false} />);
  expect([answerOf('flag'), syncedListeners.size]).toEqual(['false', 0]);

  rerender(<Reader provider={provider} label="flag" />);
  expect([answerOf('flag'), syncedListeners.size]).toEqual(['true', 1]);

  rerender(<Reader provider={provider} label="flag" active={false} />);
  expect([answerOf('flag'), syncedListeners.size]).toEqual(['false', 0]);

  rerender(<Reader provider={provider} label="flag" />);
  unmount();
  expect(syncedListeners.size).toBe(0);
});

test('a reader that comes back sees an edit made while it was away', () => {
  const { provider } = providerWith(deckSource);
  const { unmount } = render(<Reader provider={provider} label="flag" />);
  expect(answerOf('flag')).toBe('true');

  unmount();
  act(() => patchSlides(provider, false));

  render(<Reader provider={provider} label="flag" />);
  expect(answerOf('flag')).toBe('false');
});
