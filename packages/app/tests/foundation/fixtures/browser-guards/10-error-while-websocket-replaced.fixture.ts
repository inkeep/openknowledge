import { expect, onTestFinished, test, vi } from 'vitest';

test('an error nothing catches is thrown while the test replaces WebSocket', async () => {
  const replacement = class {};
  vi.stubGlobal('WebSocket', replacement);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  setTimeout(() => {
    throw new Error('thrown while WebSocket is replaced');
  });
  await new Promise((resolve) => setTimeout(resolve));

  expect(globalThis.WebSocket).toBe(replacement);
});
