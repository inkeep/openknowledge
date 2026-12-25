import { expect, test } from 'vitest';

test('is not blamed for what the file before it left in the page', () => {
  expect(document.cookie).toBe('left-cookie=1');
});
