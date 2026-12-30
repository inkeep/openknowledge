import { afterEach, beforeEach, expect, type Mock, test, vi } from 'vitest';
import { __resetCardinalityWarnings, getCollector, getHistogramSnapshot } from './collector';
import { MEASURES_KEPT_PER_NAME, mark, validatePerfMarkName } from './mark';
import type { PerfMarkDetail } from './types';

let warn: Mock<typeof console.warn>;
let info: Mock<typeof console.info>;

beforeEach(() => {
  performance.clearMeasures();
  getCollector()?.reset();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  info = vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  info.mockRestore();
  performance.clearMeasures();
  getCollector()?.reset();
});

function measures(name: string): PerformanceEntryList {
  return performance.getEntriesByName(name, 'measure');
}

function devtoolsOf(entry: PerformanceEntry | undefined) {
  if (!(entry instanceof PerformanceMeasure)) throw new Error('no measure was kept');
  const { devtools }: PerfMarkDetail = entry.detail;
  return { ...devtools, properties: Object.fromEntries(devtools.properties ?? []) };
}

test('a mark name is ok/<subsystem>/<event> in lowercase words and dashes', () => {
  const names = [
    'ok/sync/resolve',
    'ok/nav/hash-change',
    'sync/resolve',
    'ok/sync',
    'ok/Sync/resolve',
    'ok/sync/snake_case',
  ];
  expect(names.filter(validatePerfMarkName)).toEqual(['ok/sync/resolve', 'ok/nav/hash-change']);
});

test.for<[string, (name: string) => void]>([
  ['mark', (name) => mark(name)],
  ['mark.count', (name) => mark.count(name)],
  ['mark.histogram', (name) => mark.histogram(name, {}, 1)],
])('%s warns a developer about a name of another shape', ([, emit]) => {
  emit('ok/test/fine');
  expect(warn).not.toHaveBeenCalled();

  emit('Bad/Name');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('"Bad/Name"'));
});

test('a mark is a DevTools measure on its subsystem’s track, and is kept for the perf tools', () => {
  const props = { documentPath: 'README', elapsedMs: 42, open: true, info: { n: 3 }, none: null };

  mark('ok/sync/resolve', props);

  const [entry] = measures('ok/sync/resolve');
  expect(entry?.duration).toBe(0);
  expect(devtoolsOf(entry)).toEqual({
    dataType: 'track-entry',
    track: 'ok/sync',
    properties: {
      documentPath: 'README',
      elapsedMs: '42',
      open: 'true',
      info: '{"n":3}',
      none: 'null',
    },
  });
  expect(getCollector()?.marks.toArray()).toEqual([
    expect.objectContaining({ name: 'ok/sync/resolve', track: 'ok/sync', properties: props }),
  ]);
});

test('mark.count counts each name by itself, and each value of a property', () => {
  for (const hit of [true, true, false]) mark.count('ok/pool/open', { hit });
  mark.count('ok/pool/close');

  expect(getCollector()?.counters).toEqual({
    'ok/pool/open': { total: 3, byProp: { hit: { true: 2, false: 1 } } },
    'ok/pool/close': { total: 1, byProp: {} },
  });
});

test('mark.count warns a developer once about a property with more than 100 values', () => {
  __resetCardinalityWarnings();
  for (let value = 0; value < 100; value += 1) mark.count('ok/test/card', { docId: value });
  expect(warn).not.toHaveBeenCalled();

  for (let value = 100; value < 103; value += 1) mark.count('ok/test/card', { docId: value });

  expect(warn.mock.calls).toEqual([[expect.stringMatching(/ok\/test\/card key docId/)]]);
});

test('mark.histogram keeps a histogram per name and leaves a mark as long as the duration', () => {
  mark.histogram('ok/test/dur', { mode: 'WYSIWYG' }, 25);
  mark.histogram('ok/test/dur', {}, 75);
  mark.histogram('ok/test/other', {}, 50);

  expect(getHistogramSnapshot('ok/test/dur')).toMatchObject({ count: 2, min: 25, max: 75 });
  expect(getHistogramSnapshot('ok/test/other')).toMatchObject({ count: 1, min: 50, max: 50 });
  const [entry] = measures('ok/test/dur');
  expect(entry?.duration).toBeCloseTo(25);
  expect(devtoolsOf(entry).properties).toEqual({ mode: 'WYSIWYG', durationMs: '25' });
});

test('caret-reveal and scroll-restore marks also reach the log that bug reports carry, and no others do', () => {
  mark('ok/scroll-restore/abandoned', { documentPath: 'notes/tall', target: 4200 });
  mark('ok/caret-reveal/coords-failed');
  mark('ok/sync/resolve', { documentPath: 'notes/a' });
  mark('ok/scroll/restore-ish');

  expect(info.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
    { event: 'ok/scroll-restore/abandoned', documentPath: 'notes/tall', target: 4200 },
    { event: 'ok/caret-reveal/coords-failed' },
  ]);
  expect(getCollector()?.marks.length).toBe(4);
});

test('a long session under one name keeps a bounded number of measures, the newest among them, and every other name', () => {
  mark('ok/test/emitted-once');
  const lengths: number[] = [];
  const last = 2 * MEASURES_KEPT_PER_NAME;
  for (let seq = 0; seq <= last; seq += 1) {
    mark('ok/test/busy', { seq });
    if (seq % 1_000 === 0 || seq % MEASURES_KEPT_PER_NAME === MEASURES_KEPT_PER_NAME - 1)
      lengths.push(measures('ok/test/busy').length);
  }

  expect(Math.max(...lengths)).toBeLessThanOrEqual(5_000);
  expect(devtoolsOf(measures('ok/test/busy').at(-1)).properties).toEqual({ seq: String(last) });
  expect(measures('ok/test/emitted-once')).toHaveLength(1);
});

test('production keeps a short history without dropping live events or clearing other names', () => {
  vi.stubEnv('PROD', true);
  const name = 'ok/test/production';
  const measure = vi.spyOn(performance, 'measure');
  try {
    performance.measure('another-tool');
    mark('ok/test/rare');
    for (let seq = 0; seq < 300; seq += 1) {
      mark(name, { seq });
      if (seq === 128) expect(measures(name)).toHaveLength(1);
    }
    expect(measure).toHaveBeenCalledTimes(302);
    expect(measures(name).length).toBeLessThanOrEqual(128);
    expect(devtoolsOf(measures(name).at(-1)).properties).toEqual({ seq: '299' });
    expect(measures('another-tool')).toHaveLength(1);
    expect(measures('ok/test/rare')).toHaveLength(1);
  } finally {
    measure.mockRestore();
    vi.unstubAllEnvs();
  }
});

test('an instrumented production build keeps the full heavy-page sample', () => {
  vi.stubEnv('PROD', true);
  vi.stubEnv('VITE_OK_PERF_INSTRUMENT', '1');
  try {
    for (let i = 0; i < 1_224; i += 1) mark('ok/cold/instrumented');
    expect(measures('ok/cold/instrumented')).toHaveLength(1_224);
  } finally {
    vi.unstubAllEnvs();
  }
});

test('a perf tool that clears a name and then loads a heavy page reads every measure of it', () => {
  const recordedOnAHeavyPage = 1_224;
  for (let seq = 0; seq < 4_000; seq += 1) mark('ok/cold/nodeview-factory-list-item');
  performance.clearMeasures('ok/cold/nodeview-factory-list-item');

  for (let seq = 0; seq < recordedOnAHeavyPage; seq += 1)
    mark('ok/cold/nodeview-factory-list-item');

  expect(measures('ok/cold/nodeview-factory-list-item')).toHaveLength(recordedOnAHeavyPage);
});
