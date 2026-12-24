import { beforeEach, onTestFinished, vi } from 'vitest';

export function showEachTestOnPage(address: string): void {
  beforeEach(() => {
    const location = new URL(address);
    vi.stubGlobal('window', { location });
    vi.stubGlobal('location', location);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
  });
}
