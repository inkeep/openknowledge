import { expect, test } from 'vitest';
import { cpuTimeGrowth } from '../../../../test-support/work-growth.vitest.test-helper.ts';
import { tokenizePropertyInlineLinks } from './property-inline-link-tokens';

test.each([
  ['wiki links that never close', (count: number) => '[[a#'.repeat(count)],
  ['punctuation inside an address', (count: number) => `http://${'.'.repeat(count)}x`],
])('a property value with %s keeps the time to read it subquadratic', (_, written) => {
  const read = (count: number) => {
    const value = written(count);
    return () => tokenizePropertyInlineLinks(value);
  };
  expect(cpuTimeGrowth(read(4_000), read(16_000), 4)).toBeLessThanOrEqual(8);
});
