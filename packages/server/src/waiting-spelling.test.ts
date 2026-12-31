import { expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  awaitsSpelling,
  letSpellingWait,
  readSource,
  withWaitingSpelling,
} from './waiting-spelling.ts';

const SOURCE = 'one\ntwo\n';
const MENDED = '**one**\ntwo\n';
const TOO_LONG = `${SOURCE}${'three\n'.repeat(3_001)}`;

function waitingPage() {
  const doc = new Y.Doc();
  letSpellingWait(doc, 'page.md', SOURCE, [{ from: 0, to: 1, now: ['**one**\n'] }]);
  const readWith = (text: string): string => {
    const source = doc.getText('source');
    source.delete(0, source.length);
    source.insert(0, text);
    return readSource(doc);
  };
  return { doc, readWith };
}

test('a page waits only while one of its lines does', () => {
  const { doc, readWith } = waitingPage();

  for (const [text, waits] of [
    [`${SOURCE}three\n`, true],
    ['once\ntwo\n', false],
    [`${SOURCE}three\n`, true],
  ] as const) {
    readWith(text);
    expect(awaitsSpelling(doc)).toBe(waits);
  }
});

test('a page no longer waits once more of its lines changed than can be compared', () => {
  const { doc, readWith } = waitingPage();

  expect(readWith(TOO_LONG)).toBe(TOO_LONG);
  expect(awaitsSpelling(doc)).toBe(false);
  expect(readWith(SOURCE)).toBe(SOURCE);
});

test.each([
  ['replaces its line', 'zero\nonce\ntwo\n'],
  ['changes too many lines', TOO_LONG],
])('a page waits as before after a write that %s and does not happen', (_what, refused) => {
  const { doc, readWith } = waitingPage();
  readWith(`zero\n${SOURCE}`);

  expect(withWaitingSpelling(doc, refused)).toBe(refused);

  expect(readSource(doc)).toBe(`zero\n${MENDED}`);
});

test('a late formatting change on a page with 150,000 short lines does not overflow the call stack', () => {
  const prefix = 'a\n'.repeat(150_000);
  const source = `${prefix}tail\n`;
  const doc = new Y.Doc();
  doc.getText('source').insert(0, source);
  letSpellingWait(doc, 'large.md', source, [{ from: 150_000, to: 150_001, now: ['**tail**\n'] }]);

  expect(readSource(doc)).toBe(`${prefix}**tail**\n`);
});
