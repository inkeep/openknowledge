import type { Terminal } from '@xterm/xterm';
import { expect, onTestFinished, test } from 'vitest';

test('a program with the whole screen keeps only the rows shown after the terminal behind it was made shorter', async () => {
  const entryTheAppBundles = '@xterm/xterm/lib/xterm.mjs';
  const { Terminal } = (await import(entryTheAppBundles)) as typeof import('@xterm/xterm');
  const terminal: Terminal = new Terminal({ cols: 80, rows: 24 });
  onTestFinished(() => terminal.dispose());
  terminal.resize(80, 14);
  await new Promise<void>((resolve) =>
    terminal.write(`\x1b[?1049h${'output\r\n'.repeat(30)}`, resolve),
  );
  expect(terminal.buffer.active.type).toBe('alternate');
  expect(terminal.buffer.alternate.length).toBeLessThanOrEqual(terminal.rows);
});
