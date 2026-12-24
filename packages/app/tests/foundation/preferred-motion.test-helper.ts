import { expect, onTestFinished } from 'vitest';
import { cdp } from 'vitest/browser';

export const MOTIONS = ['no-preference', 'reduce'] as const;

export async function preferMotion(value: (typeof MOTIONS)[number]) {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
  expect(matchMedia(`(prefers-reduced-motion: ${value})`).matches).toBe(true);
}
