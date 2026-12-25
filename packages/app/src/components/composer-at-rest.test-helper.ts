import { afterAll, beforeAll, expect } from 'vitest';
import { cdp } from 'vitest/browser';

async function preferReducedMotion(value: 'reduce' | ''): Promise<void> {
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
}

export function composerArrivesAtRest(): void {
  beforeAll(async () => {
    await preferReducedMotion('reduce');
    expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
  });
  afterAll(() => preferReducedMotion(''));
}
