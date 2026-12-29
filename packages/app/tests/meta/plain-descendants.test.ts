import { expect, test } from 'vitest';
import { plainDescendantSelector } from '../../postcss.config.ts';

test.each([
  [':is(.item *)', '.item *'],
  [':is(& *)', '& *'],
  [':is(.item > *)', '.item > *'],
  [':is(.item>*)', '.item>*'],
  [
    ':is(:is(.a:where([data-off]), .b)[data-highlighted] *)',
    ':is(.a:where([data-off]), .b)[data-highlighted] *',
  ],
  [String.raw`:is(.text-\[mix\(in_srgb\,red\)\] *)`, String.raw`.text-\[mix\(in_srgb\,red\)\] *`],
])('%s becomes %s, which means the same', (wrapped, plain) => {
  expect(plainDescendantSelector(wrapped)).toBe(plain);
});

test.each([
  ':is(.a *, .b.c *)',
  ':is(.a) :is(.b *)',
  ':is(.a *):hover',
  '.a:is(.dark *)',
  ':is(.a, .b)',
])('%s stays as it is, because the wrapper is not all of it', (selector) => {
  expect(plainDescendantSelector(selector)).toBe(selector);
});
