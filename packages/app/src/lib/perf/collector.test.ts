import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  getCollector,
  getHistogramSnapshot,
  recordCounter,
  recordHistogram,
  recordMark,
  recordVital,
} from './collector';

function markNamed(name: string): void {
  recordMark({ name, startTime: 0, duration: 0, track: 'ok/test' });
}

beforeEach(() => {
  globalThis.__ok_perf = undefined;
});

afterEach(() => {
  vi.unstubAllGlobals();
  globalThis.__ok_perf = undefined;
});

test('what is recorded is kept on globalThis.__ok_perf, where the perf tools read it, until its reset', () => {
  markNamed('ok/test/one');
  recordVital({ name: 'INP', value: 180, rating: 'good', delta: 180, id: 'v1-1' });
  recordCounter('ok/test/count');
  recordHistogram('ok/test/duration', 25);

  const published = globalThis.__ok_perf;
  expect(published?.marks.toArray().map(({ name }) => name)).toEqual(['ok/test/one']);
  expect(published?.vitals.toArray().map(({ name }) => name)).toEqual(['INP']);
  expect(published?.counters).toEqual({ 'ok/test/count': { total: 1, byProp: {} } });
  expect(getHistogramSnapshot('ok/test/duration')?.count).toBe(1);

  published?.reset();

  expect(getCollector()).toBe(published);
  expect(published?.marks.length).toBe(0);
  expect(published?.vitals.length).toBe(0);
  expect(published?.counters).toEqual({});
  expect(published?.histograms).toEqual({});
});

test('MAX_RING_ENTRIES sets how many marks are kept, newest last', () => {
  vi.stubGlobal('window', { __okPerfOverrides: { MAX_RING_ENTRIES: 3 } });

  for (const name of ['a', 'b', 'c', 'd', 'e']) markNamed(name);

  expect(
    getCollector()
      ?.marks.toArray()
      .map(({ name }) => name),
  ).toEqual(['c', 'd', 'e']);
});
