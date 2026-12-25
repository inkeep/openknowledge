import { expect, test } from 'vitest';
import { renderTerminalText } from './terminal-text';

test.for([
  ['a color code', '\x1b[32mPASS\x1b[0m suite', 'PASS suite'],
  ['an erase and a cursor move', 'progress\x1b[2K\x1b[1G100%', 'progress100%'],
  ['a window title', '\x1b]0;window title\x07visible', 'visible'],
  ['a link address', '\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\', 'link'],
  ['the earlier frames of a progress line', '10%\r\x1b[33m50%\x1b[0m\r100%', '100%'],
  ['a carriage return that ends a line', '10%\r100%\r\ndone', '100%\ndone'],
])('terminal text leaves out %s', ([, printed, shown]) => {
  expect(renderTerminalText(printed ?? '')).toBe(shown);
});

test('a very long run of carriage returns does not hold up the text after it', () => {
  expect(renderTerminalText(`${'\r'.repeat(600_000)}done\r\r\nnext`)).toBe('done\nnext');
});
