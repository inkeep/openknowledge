import { assert, beforeEach, onTestFinished } from 'vitest';
import { cdp } from 'vitest/browser';

export const MOTIONS = ['no-preference', 'reduce'] as const;

export async function preferMotion(value: (typeof MOTIONS)[number]) {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
  assert(matchMedia(`(prefers-reduced-motion: ${value})`).matches, `the page prefers ${value}`);
}

export function reduceMotionInThisFile() {
  beforeEach(() => preferMotion('reduce'));
}
