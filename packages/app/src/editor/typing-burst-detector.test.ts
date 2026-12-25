import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getCollector, getHistogramSnapshot } from '../lib/perf/collector';
import { resetPerfOverrideWarnings } from '../lib/perf/env-override';
import { attachTypingBurstDetector } from './typing-burst-detector';

const hadWindow = typeof (globalThis as { window?: unknown }).window !== 'undefined';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  if (!hadWindow) (globalThis as unknown as { window: unknown }).window = globalThis;
  window.__okPerfOverrides = { BURST_DEBOUNCE_MS: 50 };
  resetPerfOverrideWarnings();
  getCollector()?.reset();
});

afterEach(() => {
  vi.useRealTimers();
  delete window.__okPerfOverrides;
  if (!hadWindow) delete (globalThis as { window?: unknown }).window;
});

const PLACE = { mode: 'Source', documentPath: 'page', mountId: 'mount' } as const;

function reported() {
  return (getCollector()?.marks.toArray() ?? [])
    .filter(({ name }) => name === 'ok/typing/burst-settled')
    .map(({ properties }) => properties);
}

test('each run of typing is reported once, when the person pauses', () => {
  const sampler = attachTypingBurstDetector(PLACE);
  sampler.recordUserInput(1, 5);
  vi.advanceTimersByTime(30);
  sampler.recordUserInput(1, -3);
  vi.advanceTimersByTime(30);
  expect(reported()).toEqual([]);
  vi.advanceTimersByTime(20);
  sampler.recordUserInput(1, 1);
  vi.advanceTimersByTime(50);

  expect(reported()).toMatchObject([
    { ...PLACE, charsTyped: 8, transactions: 2 },
    { ...PLACE, charsTyped: 1, transactions: 1 },
  ]);
  expect(getHistogramSnapshot('ok/typing/burst-total-ms')?.count).toBe(2);
  sampler.detach();
  expect(reported()).toHaveLength(2);
});

test('leaving the editor reports the run it cuts short, and nothing when nobody typed', () => {
  const [typedIn, leftAlone] = [attachTypingBurstDetector(PLACE), attachTypingBurstDetector(PLACE)];
  typedIn.recordUserInput(1, 1);
  leftAlone.recordUserInput(1, 0);
  typedIn.detach();
  leftAlone.detach();

  expect(reported()).toMatchObject([{ charsTyped: 1 }]);
});
