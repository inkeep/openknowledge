import { expect, test } from 'vitest';
import { compareLabels, type SearchHit } from './label-ranking';

function hit(id: number, score: number, type: string, content: string): SearchHit {
  return [id, score, { type, content }];
}

test('exact headings and page titles outrank body text and compete on score', () => {
  const compare = compareLabels('  EDITOR ');
  const heading = hit(3, 2, 'heading', 'Editor');
  const title = hit(1, 1, 'page', 'Editor');
  const text = hit(2, 10, 'text', 'Editor');
  const strongerTitle = hit(4, 3, 'page', 'Editor');
  expect([text, title, heading, strongerTitle].sort(compare)).toEqual([
    strongerTitle,
    heading,
    title,
    text,
  ]);
});

test('only leading how do I and how to prefixes are ignored for label matching', () => {
  const title = hit(1, 1, 'page', 'Share a page');
  const text = hit(2, 5, 'text', 'Share a page');
  expect(compareLabels('How do I share a page')(title, text)).toBeLessThan(0);
  expect(compareLabels('how to share a page')(title, text)).toBeLessThan(0);
  expect(compareLabels('can I share a page')(title, text)).toBeGreaterThan(0);
  expect(compareLabels('learn how to share a page')(title, text)).toBeGreaterThan(0);
});

test('a trailing question mark does not stop a page title from matching', () => {
  const title = hit(1, 1, 'page', 'Share a page');
  const text = hit(2, 5, 'text', 'Share a page');
  expect(compareLabels('How do I share a page?')(title, text)).toBeLessThan(0);
  expect(compareLabels('share a page?')(title, text)).toBeLessThan(0);
});

test('headings match the query as typed, not what is left after a question prefix', () => {
  const text = hit(3, 5, 'text', 'Install');
  expect(compareLabels('how do I install')(hit(1, 1, 'heading', 'Install'), text)).toBeGreaterThan(
    0,
  );
  expect(
    compareLabels('How to read this page')(hit(2, 1, 'heading', 'How to read this page'), text),
  ).toBeLessThan(0);
});

test('only whole title words longer than two characters rank between exact matches and body text', () => {
  const compare = compareLabels('sync');
  const title = hit(4, 5, 'page', 'Folder sync');
  const text = hit(3, 10, 'text', 'sync');
  expect(compare(title, text)).toBeLessThan(0);
  expect(compare(hit(5, 1, 'heading', 'Sync'), title)).toBeLessThan(0);
  expect(compare(hit(1, 1, 'page', 'Syncing'), text)).toBeGreaterThan(0);
  expect(compare(hit(2, 1, 'heading', 'Folder sync'), text)).toBeGreaterThan(0);
  expect(
    compareLabels('app')(hit(1, 1, 'page', 'Desktop app'), hit(2, 5, 'text', 'app')),
  ).toBeLessThan(0);
  expect(
    compareLabels('pi')(hit(1, 1, 'page', 'Using Pi'), hit(2, 5, 'text', 'Pi')),
  ).toBeGreaterThan(0);
});

test('missing and blank terms keep score order', () => {
  const title = hit(1, 1, 'page', 'Editor');
  const text = hit(2, 5, 'text', 'Editor');
  for (const query of [undefined, '', '  ']) {
    expect(compareLabels(query)(title, text)).toBeGreaterThan(0);
  }
});
