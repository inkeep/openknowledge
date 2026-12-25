import { describe, expect, test, vi } from 'vitest';
import { createRetryingLoader } from './retrying-loader.ts';

describe('createRetryingLoader', () => {
  test('concurrent callers share one in-flight promise', async () => {
    const load = vi.fn(async () => ({ id: 'mod' }));
    const loader = createRetryingLoader(load);
    const [a, b] = await Promise.all([loader(), loader()]);
    expect(a).toBe(b);
    expect(load).toHaveBeenCalledTimes(1);
  });

  test('a failed load is tried again on the next call, and a loaded module is kept', async () => {
    const load = vi
      .fn<() => Promise<{ id: string }>>()
      .mockRejectedValueOnce(new Error('chunk load failed'))
      .mockResolvedValue({ id: 'mod' });
    const loader = createRetryingLoader(load);
    await expect(loader()).rejects.toThrow('chunk load failed');
    await expect(loader()).resolves.toEqual({ id: 'mod' });
    await loader();
    expect(load).toHaveBeenCalledTimes(2);
  });
});
