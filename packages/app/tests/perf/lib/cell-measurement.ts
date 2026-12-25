import type { CDPSession, Page } from '@playwright/test';

export async function forceGc(cdp: CDPSession): Promise<void> {
  await cdp.send('HeapProfiler.collectGarbage');
  await new Promise((resolve) => setTimeout(resolve, 50));
}

export async function readHeapMb(page: Page): Promise<number> {
  const bytes = await page.evaluate(() => {
    const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    return m?.usedJSHeapSize ?? 0;
  });
  return bytes / (1024 * 1024);
}

export function computeLeakRateMbPerCycle(heapMbSamples: ReadonlyArray<number>): number {
  if (heapMbSamples.length < 2) return 0;
  const first = heapMbSamples[0] as number;
  const last = heapMbSamples[heapMbSamples.length - 1] as number;
  return (last - first) / (heapMbSamples.length - 1);
}
