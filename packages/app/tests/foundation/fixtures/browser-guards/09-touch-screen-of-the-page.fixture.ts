import { expect, test } from 'vitest';
import { cdp } from 'vitest/browser';

test('switches the touch screen that its page has from the start', async () => {
  expect(navigator.maxTouchPoints).toBe(1);
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
  expect(navigator.maxTouchPoints).toBe(2);
});
