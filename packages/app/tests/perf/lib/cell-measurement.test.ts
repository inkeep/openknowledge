import { describe, expect, test } from 'vitest';
import { computeLeakRateMbPerCycle, forceGc, readHeapMb } from './cell-measurement.ts';

interface CdpSendCall {
  readonly method: string;
  readonly params?: unknown;
}

class MockCdp {
  readonly calls: CdpSendCall[] = [];
  async send(method: string, params?: unknown): Promise<unknown> {
    this.calls.push({ method, params });
    return undefined;
  }
}

class MockPage {
  private heapBytes = 0;
  private memoryAbsent = false;

  setHeapMb(mb: number): void {
    this.heapBytes = mb * 1024 * 1024;
    this.memoryAbsent = false;
  }

  setPerformanceMemoryAbsent(): void {
    this.memoryAbsent = true;
  }

  // biome-ignore lint/suspicious/noExplicitAny: page.evaluate has overloaded signatures we mirror
  async evaluate<T, A>(fn: (...args: any[]) => T, arg?: A): Promise<T> {
    const origPerf = (globalThis as unknown as { performance?: unknown }).performance;
    (globalThis as unknown as { performance?: unknown }).performance = this.memoryAbsent
      ? {}
      : { memory: { usedJSHeapSize: this.heapBytes } };
    try {
      return await Promise.resolve(arg === undefined ? fn() : fn(arg));
    } finally {
      (globalThis as unknown as { performance?: unknown }).performance = origPerf;
    }
  }
}

describe('forceGc', () => {
  test('sends HeapProfiler.collectGarbage to CDP', async () => {
    const cdp = new MockCdp();
    await forceGc(cdp as unknown as Parameters<typeof forceGc>[0]);
    expect(cdp.calls).toEqual([{ method: 'HeapProfiler.collectGarbage', params: undefined }]);
  });

  test('settles for ≥50ms after GC so post-GC microtasks can drain', async () => {
    const cdp = new MockCdp();
    const start = Date.now();
    await forceGc(cdp as unknown as Parameters<typeof forceGc>[0]);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(45);
  });
});

describe('readHeapMb', () => {
  test('converts bytes → MB using the 1024² divisor (binary MB, mirrors memory-per-editor.ts)', async () => {
    const page = new MockPage();
    page.setHeapMb(42.5);
    const mb = await readHeapMb(page as unknown as Parameters<typeof readHeapMb>[0]);
    expect(mb).toBeCloseTo(42.5, 5);
  });

  test('returns 0 when usedJSHeapSize is 0', async () => {
    const page = new MockPage();
    page.setHeapMb(0);
    const mb = await readHeapMb(page as unknown as Parameters<typeof readHeapMb>[0]);
    expect(mb).toBe(0);
  });

  test('returns 0 without throwing when performance.memory is absent (non-Chromium)', async () => {
    const page = new MockPage();
    page.setPerformanceMemoryAbsent();
    const mb = await readHeapMb(page as unknown as Parameters<typeof readHeapMb>[0]);
    expect(mb).toBe(0);
  });
});

describe('computeLeakRateMbPerCycle', () => {
  test('returns mean per-cycle delta (matches memory-per-editor.ts:320-323 formula)', () => {
    const samples = [100, 120, 140, 160, 175, 200, 220, 235, 255, 270];
    const leakRate = computeLeakRateMbPerCycle(samples);
    expect(leakRate).toBeCloseTo(170 / 9, 5);
  });

  test('returns 0 for fewer than 2 samples (no slope is computable)', () => {
    expect(computeLeakRateMbPerCycle([])).toBe(0);
    expect(computeLeakRateMbPerCycle([42])).toBe(0);
  });

  test('handles negative drift (post-GC reclaim) without flipping sign convention', () => {
    const samples = [200, 150];
    expect(computeLeakRateMbPerCycle(samples)).toBe(-50);
  });
});
