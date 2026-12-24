import { expect, test } from 'vitest';
import { renderTerminalText } from './terminal-text';

test('a very long run of carriage returns does not hold up the text after it', () => {
  expect(renderTerminalText(`${'\r'.repeat(600_000)}done\r\r\nnext`)).toBe('done\nnext');
});
