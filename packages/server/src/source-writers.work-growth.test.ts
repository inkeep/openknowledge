import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { cpuTimeGrowth } from '../../../test-support/work-growth.vitest.test-helper.ts';
import { noteSourceWriters, spacesBeingTyped } from './source-writers.ts';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

test.each([
  ['a line that begins with spaces', (spaces: string) => `${spaces}Water`],
  ['a line with spaces between its words', (spaces: string) => `Water${spaces}the plants`],
  ['short lines', (spaces: string) => spaces.replaceAll(' ', 'a\n')],
])('the work of keeping a typed space beside %s grows with their length', (_what, lineOf) => {
  const keep = (length: number) => {
    const doc = new Y.Doc();
    const source = doc.getText('source');
    source.insert(0, `${lineOf(' '.repeat(length))}\n`);
    doc.on('afterTransaction', noteSourceWriters);
    source.insert(source.length, 'Feed ');
    const written = source.toString();
    const printed = `${written.trimEnd()}\n!`;
    return () => spacesBeingTyped(source, 0, written, printed);
  };
  const counts = { small: 1_024, large: 32_768 };
  const [small, large] = [keep(counts.small), keep(counts.large)];
  for (const read of [small, large]) expect(read()).toHaveLength(1);

  const step = counts.large / counts.small;

  expect(cpuTimeGrowth(small, large, step)).toBeLessThanOrEqual(step ** 1.5);
});
