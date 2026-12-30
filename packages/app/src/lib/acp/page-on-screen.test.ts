import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { switchBrainScope } from '@/lib/brain-scope';
import { shownPageAt, showPageOnScreen } from './page-on-screen';

function openPage(
  text: string,
  provider: { readonly isSynced?: boolean; readonly unsyncedChanges?: number } = {},
) {
  const document = new Y.Doc();
  const source = document.getText('source');
  source.insert(0, text);
  const page = {
    path: 'price.md',
    provider: { document, isSynced: true, unsyncedChanges: 0, ...provider },
  };
  const hide = showPageOnScreen(page);
  onTestFinished(hide);
  return { source, page, hide };
}

test('an edit that was taken back still gives the page another version', () => {
  const { source } = openPage('by 14 January');
  const before = shownPageAt('price.md');
  expect(before).toEqual({
    path: 'price.md',
    version: expect.any(String),
    text: 'by 14 January',
  });
  expect(shownPageAt('price.md')).toEqual(before);
  source.delete(3, 2);
  source.insert(3, '21');
  const between = shownPageAt('price.md');
  source.delete(3, 2);
  source.insert(3, '14');
  expect(source.toString()).toBe('by 14 January');
  const after = shownPageAt('price.md');
  expect(new Set([before, between, after].map((page) => page?.version)).size).toBe(3);
});

test('a page longer than 50,000 characters has a version and no text', () => {
  const { source } = openPage('x'.repeat(50_000));
  expect(shownPageAt('price.md')?.text).toHaveLength(50_000);
  source.insert(0, 'x');
  expect(shownPageAt('price.md')).toEqual({ path: 'price.md', version: expect.any(String) });
});

test('a deletion alone gives the page another version', () => {
  const { source } = openPage('by 14 January');
  const before = shownPageAt('price.md');
  source.delete(0, 3);
  expect(shownPageAt('price.md')?.version).not.toBe(before?.version);
});

test.each([
  ['another page', 'plan.md', {}],
  ['no page', undefined, {}],
  ['a page that is still loading', 'price.md', { isSynced: false }],
  ['a page with an edit the server has not confirmed', 'price.md', { unsyncedChanges: 1 }],
])('there is no version for %s', (_name, path, provider) => {
  openPage('text', provider);
  expect(shownPageAt(path)).toBeUndefined();
});

test('a page that left the screen has no version, and does not take the next one with it', () => {
  const first = openPage('first');
  openPage('second');
  const second = shownPageAt('price.md');
  first.hide();
  expect(shownPageAt('price.md')).toEqual(second);
  switchBrainScope({ brainPath: null });
  expect(shownPageAt('price.md')).toBeUndefined();
});

test('a page that is only shown has the version its viewer gives, beside a page being edited', () => {
  openPage('text');
  onTestFinished(showPageOnScreen({ path: 'export.md', version: '2026-12-29:700000' }));
  expect(shownPageAt('export.md')).toEqual({ path: 'export.md', version: '2026-12-29:700000' });
  expect(shownPageAt('price.md')).toBeDefined();
});
