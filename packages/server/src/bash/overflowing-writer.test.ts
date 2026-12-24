import { expect, test } from 'vitest';
import { cpuTimeGrowth } from '../../../../test-support/work-growth.vitest.test-helper.ts';
import { overflowingWriter } from './overflowing-writer.ts';

test.each([
  ['a command', 'grep: output size limit exceeded (8388608 bytes)\n', 'grep'],
  ['a redirection', 'bash: redirection: total output size exceeded\n', 'redirection'],
  ['a name with dots and dashes', 'bash: ./my-tool.sh: output size limit exceeded\n', 'my-tool.sh'],
  ['the first of two', 'cat: total output size exceeded\nsed: output size limit exceeded\n', 'cat'],
  [
    'the first one named',
    '(): output size limit exceeded\nawk: output size limit exceeded\n',
    'awk',
  ],
  ['nothing without a limit message', 'grep: a.md: No such file or directory\n', undefined],
  ['nothing when the message names no writer', ': output size limit exceeded\n', undefined],
])('the writer that overflowed is %s', (_label, stderr, writer) => {
  expect(overflowingWriter(stderr)).toBe(writer);
});

test('finding the writer after unbroken text takes work in proportion to the text', () => {
  const stderr = (run: number) => `${'a'.repeat(run)}\nbash: cat: output size limit exceeded\n`;
  const small = stderr(1_000);
  const large = stderr(16_000);
  for (const text of [small, large]) expect(overflowingWriter(text)).toBe('cat');
  const step = large.length / small.length;
  const growth = cpuTimeGrowth(
    () => overflowingWriter(small),
    () => overflowingWriter(large),
    Math.round(step),
  );
  expect(growth).toBeLessThanOrEqual(step ** 1.5);
});
