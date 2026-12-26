import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  durationCosts,
  partitionByDuration,
  readRecordedTimes,
  readShareTimes,
  sharesByDuration,
  timesDigest,
  timesFileName,
} from './unit-test-durations.mjs';

const dirs = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});

function directoryWith(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ok-unit-test-durations-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function suite(seed, count) {
  const random = seededRandom(seed);
  const paths = Array.from(
    { length: count },
    (_, index) => `src/case-${String(index).padStart(3, '0')}.test.ts`,
  );
  const seconds = new Map();
  for (const path of paths) {
    const roll = random();
    if (roll < 0.15) continue;
    seconds.set(path, Math.round((roll < 0.25 ? 120 + random() * 200 : random() * 25) * 10) / 10);
  }
  seconds.set('src/deleted-since.test.ts', 40);
  return { paths, seconds };
}

const sum = (values) => values.reduce((total, value) => total + value, 0);

describe('partitionByDuration places every file in exactly one cell', () => {
  test.each([1, 2, 3, 6, 8])(
    'over %i cell(s), with recorded, unrecorded and stale entries',
    (cells) => {
      const { paths, seconds } = suite(cells, 120);
      const { costOf } = durationCosts(seconds);
      const split = partitionByDuration(paths, costOf, cells);
      expect(split.cells).toHaveLength(cells);
      expect(split.cells.flat().toSorted()).toEqual(paths.toSorted());
      expect(new Set(split.cells.flat()).size).toBe(paths.length);
    },
  );

  test('a file listed twice still lands in one cell', () => {
    const { costOf } = durationCosts(new Map([['src/a.test.ts', 5]]));
    const split = partitionByDuration(
      ['src/a.test.ts', 'src/b.test.ts', 'src/a.test.ts'],
      costOf,
      2,
    );
    expect(split.cells.flat().toSorted()).toEqual(['src/a.test.ts', 'src/b.test.ts']);
  });

  test('a file with no recorded time is placed, costed like a long one of its suite', () => {
    const seconds = new Map([
      ['src/fast.test.ts', 1],
      ['src/middle.test.ts', 4],
      ['src/slow.test.ts', 30],
    ]);
    const { costOf, fallback } = durationCosts(seconds);
    expect(fallback).toBe(300);
    expect(costOf('src/new.test.ts')).toBe(300);
    const split = partitionByDuration(
      ['src/fast.test.ts', 'src/middle.test.ts', 'src/slow.test.ts', 'src/new.test.ts'],
      costOf,
      2,
    );
    expect(split.cells.flat()).toContain('src/new.test.ts');
    expect(split.cells.map((cell) => cell.toSorted())).toEqual([
      ['src/middle.test.ts', 'src/new.test.ts'],
      ['src/fast.test.ts', 'src/slow.test.ts'],
    ]);
  });

  test('one very long file does not make every new file cost as much', () => {
    const seconds = new Map([
      ['src/longest.test.ts', 300],
      ...Array.from({ length: 19 }, (_, index) => [`src/s${index}.test.ts`, 5]),
    ]);
    expect(durationCosts(seconds).fallback).toBe(50);
  });

  test('with no record at all, files spread by count', () => {
    const { costOf } = durationCosts(new Map());
    const paths = Array.from({ length: 13 }, (_, index) => `src/f${index}.test.ts`);
    const split = partitionByDuration(paths, costOf, 4);
    expect(split.cells.map((cell) => cell.length).toSorted()).toEqual([3, 3, 3, 4]);
  });
});

describe('partitionByDuration balances cells by recorded time', () => {
  test.each([1, 7, 19, 42])(
    'no single file can move from the heaviest cell to the lightest and lower it (seed %i)',
    (seed) => {
      const { paths, seconds } = suite(seed, 257);
      const { costOf } = durationCosts(seconds);
      const split = partitionByDuration(paths, costOf, 6);
      const loads = split.cells.map((cell) => sum(cell.map(costOf)));
      expect(split.loads).toEqual(loads);
      const heaviest = loads.indexOf(Math.max(...loads));
      const lightest = loads.indexOf(Math.min(...loads));
      for (const path of split.cells[heaviest])
        expect(loads[lightest] + costOf(path), path).toBeGreaterThanOrEqual(loads[heaviest]);
    },
  );

  test('files that record no measurable time spread across the cells by count', () => {
    const seconds = new Map([
      ['src/heavy-a.test.ts', 0.3],
      ['src/heavy-b.test.ts', 0.3],
      ['src/heavy-c.test.ts', 0.2],
      ...Array.from({ length: 12 }, (_, index) => [
        `src/instant-${String(index).padStart(2, '0')}.test.ts`,
        0,
      ]),
    ]);
    const { costOf } = durationCosts(seconds);
    const split = partitionByDuration([...seconds.keys()], costOf, 3);
    expect(split.cells.map((cell) => cell.length)).toEqual([5, 5, 5]);
  });

  test('a file costlier than all the rest together gets a cell of its own', () => {
    const seconds = new Map([
      ['src/huge.test.ts', 300],
      ...Array.from({ length: 10 }, (_, index) => [`src/s${index}.test.ts`, 5]),
    ]);
    const { costOf } = durationCosts(seconds);
    const split = partitionByDuration([...seconds.keys()], costOf, 2);
    expect(split.cells.find((cell) => cell.includes('src/huge.test.ts'))).toEqual([
      'src/huge.test.ts',
    ]);
  });
});

describe('partitionByDuration is the same in every process', () => {
  test('the order the files arrive in does not change the partition', () => {
    const { paths, seconds } = suite(5, 90);
    const { costOf } = durationCosts(seconds);
    const forward = partitionByDuration(paths, costOf, 6);
    const reversed = partitionByDuration(paths.toReversed(), costOf, 6);
    const shuffled = partitionByDuration(
      paths.toSorted((a, b) => (a.slice(-9) < b.slice(-9) ? -1 : 1)),
      costOf,
      6,
    );
    expect(reversed).toEqual(forward);
    expect(shuffled).toEqual(forward);
  });

  test('each time costs its nearest whole tenth of a second, so every process adds the same numbers', () => {
    const { costOf } = durationCosts(
      new Map([
        ['src/a.test.ts', 0.24],
        ['src/b.test.ts', 0.37],
        ['src/c.test.ts', 0.58],
      ]),
    );
    const split = partitionByDuration(
      ['src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts', 'src/unrecorded.test.ts'],
      costOf,
      1,
    );
    expect(split.loads).toEqual([18]);
  });
});

describe('sharesByDuration gives every file one share, whatever else is there', () => {
  const { paths, seconds } = suite(11, 200);
  const files = [...paths, ...Array.from({ length: 40 }, (_, index) => `src/new-${index}.test.ts`)];

  test.each([1, 2, 3, 7])('each file has the same one of %i share(s) in every process', (count) => {
    const homes = files.map(sharesByDuration(seconds, count).shareOf);
    expect(new Set(homes)).toEqual(new Set(Array.from({ length: count }, (_, at) => at + 1)));
    expect(files.toReversed().map(sharesByDuration(seconds, count).shareOf)).toEqual(
      homes.toReversed(),
    );
  });

  test('the files with a time are divided by it, and the others over all shares', () => {
    const { shareOf, loads } = sharesByDuration(seconds, 4);
    const { costOf } = durationCosts(seconds);
    const known = [...seconds.keys()];
    for (const [index, load] of loads.entries())
      expect(sum(known.filter((path) => shareOf(path) === index + 1).map(costOf))).toBe(load);
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThan(durationCosts(seconds).fallback);
    const unknown = files.filter((path) => !seconds.has(path));
    expect(new Set(unknown.map(shareOf)).size).toBe(4);
  });

  test('without any times, every file still has one share, and no share is empty', () => {
    const homes = files.map(sharesByDuration(new Map(), 6).shareOf);
    expect(new Set(homes)).toEqual(new Set([1, 2, 3, 4, 5, 6]));
  });

  test('the first share takes less when other tests run beside it', () => {
    const [alone] = sharesByDuration(seconds, 3).loads;
    const [first, ...others] = sharesByDuration(seconds, 3, 0.1).loads;
    expect(first).toBeLessThan(alone);
    for (const other of others) expect(first).toBeLessThan(other);
  });
});

describe('the times a share divides its suite by', () => {
  const text = JSON.stringify({ 'src/a.test.ts': 1.5, 'src/b.test.ts': 2 });
  const share = (name, body = text) => ({
    OK_TEST_SHARE: '2/3',
    OK_TEST_TIMES: join(directoryWith({ [name]: body }), name),
  });

  test('are read from the file that carries their digest as its name', () => {
    const digest = timesDigest(text);
    expect(readShareTimes(share(timesFileName(digest)))).toEqual({
      digest,
      seconds: new Map([
        ['src/a.test.ts', 1.5],
        ['src/b.test.ts', 2],
      ]),
    });
  });

  test('are refused when the file holds others than its name says', () => {
    const other = JSON.stringify({ 'src/a.test.ts': 9 });
    expect(() => readShareTimes(share(timesFileName(timesDigest(text)), other))).toThrow(
      /^share 2\/3 was given other test times than its plan was made with: .*\.json holds /,
    );
  });

  test.each([undefined, ''])('are refused when the share was given none (%o)', (path) => {
    expect(() => readShareTimes({ OK_TEST_SHARE: '2/3', OK_TEST_TIMES: path })).toThrow(
      /^share 2\/3 has no test times/,
    );
  });

  test('are none where the run is no share of a plan, even if a file is named', () => {
    const none = { digest: null, seconds: new Map() };
    expect(readShareTimes({})).toEqual(none);
    expect(readShareTimes({ OK_TEST_TIMES: '/nowhere.json' })).toEqual(none);
  });
});

describe('the recorded times a plan reads', () => {
  test('come by the config of each suite', () => {
    const suites = { 'packages/a/vitest.config.ts': { 'src/a.test.ts': 1.5 } };
    const ranNothing = ['packages/b/src/macos-only.test.ts'];
    const dir = directoryWith({ 'times.json': JSON.stringify({ suites, ranNothing }) });
    expect(readRecordedTimes({ OK_RECORDED_TIMES: join(dir, 'times.json') })).toEqual({
      problem: null,
      suites: new Map([['packages/a/vitest.config.ts', new Map([['src/a.test.ts', 1.5]])]]),
      ranNothing: new Set(ranNothing),
    });
  });

  test('are none, with the reason, when the run found none', () => {
    const dir = directoryWith({ 'times.json': JSON.stringify({ problem: 'no table' }) });
    expect(readRecordedTimes({ OK_RECORDED_TIMES: join(dir, 'times.json') })).toEqual({
      problem: 'no table',
      suites: new Map(),
      ranNothing: new Set(),
    });
    expect(readRecordedTimes({})).toEqual({
      problem: 'this run fetched none',
      suites: new Map(),
      ranNothing: new Set(),
    });
  });
});
