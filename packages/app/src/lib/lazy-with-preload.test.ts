import type { ComponentType } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { lazyModule, lazyWithPreload } from './lazy-with-preload';

const FakeComponent: ComponentType<{ label: string }> = () => null;

describe('lazyWithPreload', () => {
  test('fetches its chunk once, for callers before and after it arrives', async () => {
    const factory = vi.fn(() => Promise.resolve({ default: FakeComponent }));
    const Lazy = lazyWithPreload(factory);
    expect(factory).not.toHaveBeenCalled();

    const first = Lazy.preload();
    expect(Lazy.preload()).toBe(first);
    expect((await first).default).toBe(FakeComponent);

    expect(Lazy.preload()).toBe(first);
    expect(factory).toHaveBeenCalledOnce();
  });

  test('a failed preload raises no unhandled rejection, still fails for a caller that waits on it, and is fetched again next time', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', unhandled);
    });
    const factory = vi
      .fn(() => Promise.resolve({ default: FakeComponent }))
      .mockImplementationOnce(() => Promise.reject(new Error('chunk missing')))
      .mockImplementationOnce(() => Promise.reject(new Error('chunk still missing')));
    const Lazy = lazyWithPreload(factory);

    Lazy.preload();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(unhandled).not.toHaveBeenCalled();

    await expect(Lazy.preload()).rejects.toThrow('chunk still missing');
    await expect(Lazy.preload()).resolves.toEqual({ default: FakeComponent });
  });
});

describe('lazyModule', () => {
  test('loads once for every caller and hands out the value once it settles', async () => {
    let calls = 0;
    const view = lazyModule(() => {
      calls += 1;
      return Promise.resolve(FakeComponent);
    });

    const first = view.load();
    const second = view.load();
    expect(view.loaded()).toBeUndefined();
    await expect(first).resolves.toBe(FakeComponent);

    expect(second).toBe(first);
    expect(view.loaded()).toBe(FakeComponent);
    expect(calls).toBe(1);
  });

  test('a load that fails leaves nothing loaded, and the next load tries again', async () => {
    const answers = [Promise.reject(new Error('chunk missing')), Promise.resolve(FakeComponent)];
    const view = lazyModule(() => answers.shift() ?? Promise.reject(new Error('no answer left')));

    await expect(view.load()).rejects.toThrow('chunk missing');
    expect(view.loaded()).toBeUndefined();

    await expect(view.load()).resolves.toBe(FakeComponent);
    expect(view.loaded()).toBe(FakeComponent);
  });
});
