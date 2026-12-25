import { test } from '@playwright/test';

test('fails its first try, then passes', () => {
  if (test.info().retry === 0)
    throw new Error('the first try \u001b[31mfails\u001b[39m\n\nand says more');
});

test('fails two tries, then passes', () => {
  if (test.info().retry < 2) throw new Error(`try ${test.info().retry + 1} fails`);
});
