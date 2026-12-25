import { expect, test } from 'vitest';
import { structuredConsoleLines } from './structured-console.test-helper';

test('fails a structured line that carries another argument beside it', () => {
  const calls = [['{"event":"shell-read-failed"}', new Error('raw')]];
  expect(() => structuredConsoleLines({ mock: { calls } })).toThrow(
    "A structured console line must be the call's only argument",
  );
});
