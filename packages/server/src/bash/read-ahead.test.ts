import type { DocumentTextResult } from '@inkeep/openknowledge-core/brain-reads';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { createReadAhead } from './read-ahead.ts';

const OK = { status: 'ok', text: 'text' } as DocumentTextResult;
const MISSING = { status: 'mirror-unavailable' } as DocumentTextResult;

async function readInOrder(options: {
  readonly pageTakesMs?: number;
  readonly answer?: (page: DocumentPath) => DocumentTextResult;
}) {
  const { pageTakesMs = 0, answer = () => OK } = options;
  const pages = Array.from({ length: 200 }, (_, index) =>
    storedDocumentPath(`notes/p${String(index).padStart(3, '0')}.md`),
  );
  let clock = 0;
  const ahead = createReadAhead(
    () => pages,
    () => clock,
  );
  const requests: number[] = [];
  for (const page of pages) {
    if ((await ahead.take(page)) === undefined) {
      const following = ahead.after(page);
      requests.push(1 + following.length);
      const holds = following.map((name) => ({ name, arrived: ahead.hold(name) }));
      const cut = holds.findIndex(({ name }) => answer(name).status !== 'ok');
      for (const [index, { name, arrived }] of holds.entries())
        arrived(cut < 0 || index <= cut ? answer(name) : undefined);
    }
    clock += pageTakesMs;
  }
  return { requests, pagesRead: requests.reduce((sum, count) => sum + count, 0) };
}

test('pages read in order are asked for in requests that grow while all of them are used', async () => {
  const { requests, pagesRead } = await readInOrder({});
  expect(requests).toEqual([1, 9, 17, 33, 64, 64, 12]);
  expect(pagesRead).toBe(200);
});

test('a command that takes longer for a page than a page stays fresh stops reading ahead', async () => {
  const { pagesRead } = await readInOrder({ pageTakesMs: 1_000 });
  expect(pagesRead).toBe(208);
});

test('a command that uses only some pages in time asks for about as many as it uses', async () => {
  const { pagesRead } = await readInOrder({ pageTakesMs: 90 });
  expect(pagesRead).toBeLessThan(300);
});

test('a page the copy lacks starts the growth again', async () => {
  const lacks = storedDocumentPath('notes/p100.md');
  const { requests } = await readInOrder({ answer: (page) => (page === lacks ? MISSING : OK) });
  expect(requests).toEqual([1, 9, 17, 33, 64, 9, 17, 33, 41]);
});
