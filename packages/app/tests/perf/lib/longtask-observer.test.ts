import type { Page } from '@playwright/test';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  installLongtaskObserver,
  type LongTaskRecord,
  readLongtasks,
} from './longtask-observer.ts';

const addInitScript = vi.fn<(install: () => void) => Promise<void>>();
const evaluate = vi.fn(async <T>(read: () => T) => read());
const page = { addInitScript, evaluate } as unknown as Page;

beforeEach(() => {
  addInitScript.mockClear();
  evaluate.mockClear();
  vi.stubGlobal('__okScenLongTasks', undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function openPage() {
  await installLongtaskObserver(page);
  expect(evaluate).not.toHaveBeenCalled();
  expect(addInitScript).toHaveBeenCalledOnce();
  const [install] = addInitScript.mock.calls[0];
  install();
}

test('reads buffered long tasks in arrival order after navigation', async () => {
  const entries = [
    { startTime: 100, duration: 200, name: 'self' },
    { startTime: 500, duration: 50, name: 'other' },
  ];
  const observe = vi.fn();
  class Observer {
    private readonly report: (list: { getEntries(): LongTaskRecord[] }) => void;
    constructor(report: (list: { getEntries(): LongTaskRecord[] }) => void) {
      this.report = report;
    }

    observe(options: PerformanceObserverInit) {
      observe(options);
      this.report({ getEntries: () => entries });
    }
  }
  vi.stubGlobal('PerformanceObserver', Observer);

  await openPage();
  expect(observe).toHaveBeenCalledExactlyOnceWith({ type: 'longtask', buffered: true });
  expect(await readLongtasks(page)).toEqual(entries);
});

test('returns no tasks before installation', async () => {
  expect(await readLongtasks(page)).toEqual([]);
});

test('installation succeeds without PerformanceObserver', async () => {
  vi.stubGlobal('PerformanceObserver', undefined);
  await openPage();
  expect(await readLongtasks(page)).toEqual([]);
});
